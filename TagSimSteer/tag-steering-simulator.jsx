import React, { useState, useEffect, useRef, useMemo } from "react";
import busDimensionsPhoto from "./bcc-tag-bus-5054.png";
import rigidBusPhoto from "./rigid-bus-t2939.webp";
import { createEnv, observe, DEFAULT_COURSE_OPTIONS, CRUISE_SPEED_KMH } from "./src/env.js";
import { createPolicy, makePolicyFn } from "./src/policy.js";
import trainedPolicyData from "./src/trained-policy.json";
import { loadWheelConfigs, readWheelInput, describeWheelInput } from "./src/wheelInput.js";

// ---------- constants ----------
// VB is the height of the SVG's abstract coordinate space, always 1000 units — it's the reference
// every tuned scale constant below (VB/3, VB/2-MARGIN) was chosen against. The width side of that
// space (vb.w below) is not fixed: it's recomputed every render from the map wrapper's actual pixel
// aspect ratio, so the viewBox always matches the wrapper's on-screen rectangle exactly and the
// square content never letterboxes or stretches — see `vbSize` in the component body.
const VB = 1000;
const MARGIN = 60;
const BUS_VIEW_LENGTHS = 3; // "Bus" view mode: vehicle-lengths of world space shown across the map's shorter side
const CLOSE_RADIUS_M = 15; // 'B' key: close-up view radius around the bus, see computeView's "close" mode
const CLOSE_FORWARD_BIAS = 1 / 3; // how far back from the front bumper (as a fraction of overall length) the close-up centres on
const MIN_ZOOM = 0.02; // low enough to zoom out to roughly the full 1km² trail-recording area (S/M presets — see TRAIL_SIZE_PRESETS)
const MAX_ZOOM = 6;
// Fence Autopilot (boundary auto-steer + speed governor) is parked: switched off and its UI hidden
// while the sim is polished as a training tool. Flip to true to bring it all back (state, keys, markers).
const FENCE_AUTOPILOT_FEATURE = false;
const SLOW_FRAME_MS = 50; // sustained average frame time (~20 fps) that triggers the "trail is slowing things down" prompt
const DEFAULT_ZOOM = 1.8; // resting zoom on load, Reset, and when Leave Trail turns off
// Imported site plans (see loadSitePlan) are plain raster images (PNG/JPEG/WebP). A raster
// has no units of its own, so its scale comes from, in order of precedence:
//   1. Two hand-placed magenta marker pixels (see SITE_MARKERS) on features a known distance
//      apart. That distance comes from a "=50m" filename tag (MARKER_DISTANCE_TAG_RE), else the
//      user is prompted for it.
//   2. A tag in the filename — "depot-exit@25mm.png" = 25mm of real ground per image pixel (mm, cm
//      or m; "px" suffix optional).
//   3. A one-off prompt for the image's real width in metres.
const MAP_SCALE_TAG_RE = /@(\d+(?:\.\d+)?)\s*(mm|cm|m)(?:\s*\/?\s*px)?(?=[^a-z]|$)/i;
const MAP_SCALE_UNIT_TO_M = { mm: 0.001, cm: 0.01, m: 1 };
// "sherwood-depot=50m.png": the two magenta markers are 50 m apart (mm, cm or m). A different sigil
// from "@" on purpose — "@50m" already means 50 m *per pixel*, and reusing it would scale the plan
// wrong by orders of magnitude without any error.
const MARKER_DISTANCE_TAG_RE = /=(\d+(?:\.\d+)?)\s*(mm|cm|m)(?=[^a-z]|$)/i;

// Metres between the magenta markers from a filename's "=50m"-style tag, or null if it has none.
function parseMarkerDistanceTag(fileName) {
  const m = MARKER_DISTANCE_TAG_RE.exec(fileName);
  if (!m) return null;
  const metres = parseFloat(m[1]) * MAP_SCALE_UNIT_TO_M[m[2].toLowerCase()];
  return metres > 0 ? metres : null;
}

// Metres per image pixel from a filename's "@25mm"-style tag, or null if it has none.
function parseMapScaleTag(fileName) {
  const m = MAP_SCALE_TAG_RE.exec(fileName);
  if (!m) return null;
  const metresPerPx = parseFloat(m[1]) * MAP_SCALE_UNIT_TO_M[m[2].toLowerCase()];
  return metresPerPx > 0 ? metresPerPx : null;
}

// Marker pixels a user paints into a site plan by hand (pencil tool, saved as PNG — JPEG's lossy
// compression shifts the colours so they won't be found). Each marker may be a single pixel or any
// small mark — dot, cross, ring, fiducial. Marker-coloured pixels close together (including a ring
// and the dot inside it) count as one marker, located at the centre of its bounding box — not the
// pixel average, which a lopsided mark like a half-filled fiducial would pull off-centre.
//   scale   (magenta) — exactly 2: two points a known real distance apart (prompted on import).
//   start   (cyan)    — optional, 1: where the bus starts. Becomes world (0,0).
//   heading (yellow)  — optional, 1, needed with start: the bus starts facing from cyan toward it.
// Pure primaries were picked because they essentially never occur in real drawings or photos.
const SITE_MARKERS = {
  scale: [255, 0, 255],
  start: [0, 255, 255],
  heading: [255, 255, 0],
};
// Per-channel tolerance: a hand-placed pixel is normally exact, but some editors embed a colour
// profile/gamma that nudges values slightly on decode. Kept tight so antialiased fringes and real
// image content don't match.
const SITE_MARKER_TOLERANCE = 8;
// Marker pixels within this many pixels of an existing cluster's bounding box join it — so a dot,
// cross or small ring reads as one marker.
const SITE_MARKER_JOIN_PX = 3;
const SITE_SCALE_DISTANCE_KEY = "tagsim.sitePlan.lastScaleDistanceM";

// The last imported site plan is remembered in IndexedDB (the image is often several MB — too big
// for localStorage) and re-opened on the next page load. One record: { blob, name, placement },
// placement being the { widthM, heightM, centerX, centerY, startTheta } handleLoadMapImage worked
// out, so the restore doesn't re-prompt for scale. Every call swallows errors — private windows
// and blocked storage just mean no restore.
const SITE_PLAN_DB = "tagsim";
const SITE_PLAN_STORE = "sitePlan";
const SITE_PLAN_KEY = "last";
function openSitePlanDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SITE_PLAN_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(SITE_PLAN_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function sitePlanDbOp(mode, fn) {
  try {
    const db = await openSitePlanDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(SITE_PLAN_STORE, mode);
      const req = fn(tx.objectStore(SITE_PLAN_STORE));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  } catch {
    return undefined;
  }
}
const saveLastSitePlan = (record) => sitePlanDbOp("readwrite", (s) => s.put(record, SITE_PLAN_KEY));
const loadLastSitePlan = () => sitePlanDbOp("readonly", (s) => s.get(SITE_PLAN_KEY));
const clearLastSitePlan = () => sitePlanDbOp("readwrite", (s) => s.delete(SITE_PLAN_KEY));

// Scans decoded image pixels for SITE_MARKERS. Returns { scale: [{u,v}], start: [...], heading:
// [...] } — marker centres in image pixel coordinates (u right, v down; a lone pixel at column x
// has its centre at u = x + 0.5).
function findSiteMarkers(imageData) {
  const { data, width } = imageData;
  const T = SITE_MARKER_TOLERANCE;
  const roles = Object.keys(SITE_MARKERS);
  const clusters = Object.fromEntries(roles.map((r) => [r, []]));
  const near = (c, x, y, pad) => x >= c.minX - pad && x <= c.maxX + pad && y >= c.minY - pad && y <= c.maxY + pad;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    // Fast reject: every marker colour is made only of fully-on/fully-off channels.
    if (data[i + 3] < 250 || (r > T && r < 255 - T) || (g > T && g < 255 - T) || (b > T && b < 255 - T)) continue;
    const role = roles.find((k) => {
      const [mr, mg, mb] = SITE_MARKERS[k];
      return Math.abs(r - mr) <= T && Math.abs(g - mg) <= T && Math.abs(b - mb) <= T;
    });
    if (!role) continue;
    const p = i / 4, x = p % width, y = (p - x) / width;
    const list = clusters[role];
    let c = list.find((cl) => near(cl, x, y, SITE_MARKER_JOIN_PX));
    if (!c) { c = { minX: x, maxX: x, minY: y, maxY: y }; list.push(c); }
    c.minX = Math.min(c.minX, x); c.maxX = Math.max(c.maxX, x);
    c.minY = Math.min(c.minY, y); c.maxY = Math.max(c.maxY, y);
  }
  // Row-by-row scanning can start two clusters for one shape (e.g. the two arms of a "V", or a
  // ring and its centre dot) — merge any whose padded bounding boxes overlap or nest.
  const result = {};
  for (const role of roles) {
    const list = clusters[role];
    for (let merged = true; merged; ) {
      merged = false;
      outer: for (let a = 0; a < list.length; a++) {
        for (let b = a + 1; b < list.length; b++) {
          const A = list[a], B = list[b], pad = SITE_MARKER_JOIN_PX;
          if (A.minX - pad <= B.maxX && B.minX - pad <= A.maxX && A.minY - pad <= B.maxY && B.minY - pad <= A.maxY) {
            A.minX = Math.min(A.minX, B.minX); A.maxX = Math.max(A.maxX, B.maxX);
            A.minY = Math.min(A.minY, B.minY); A.maxY = Math.max(A.maxY, B.maxY);
            list.splice(b, 1);
            merged = true;
            break outer;
          }
        }
      }
    }
    result[role] = list.map((c) => ({ u: (c.minX + c.maxX + 1) / 2, v: (c.minY + c.maxY + 1) / 2 }));
  }
  return result;
}

// Decodes an image file without colour-space conversion (so hand-placed marker pixels keep their
// exact values) and returns { width, height, markers }.
async function readSitePlanFile(file) {
  const bmp = await createImageBitmap(file, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    const markers = findSiteMarkers(ctx.getImageData(0, 0, bmp.width, bmp.height));
    return { width: bmp.width, height: bmp.height, markers };
  } finally {
    bmp.close();
  }
}

// Site plan library: every image committed under TagSimSteer/site-plans/ is bundled at build time
// and offered in the header's "Site plan library" dropdown — drop a file in that folder, commit and
// push, and the next GitHub Pages deploy lists it (a dev server picks it up on reload). Static
// hosting can't list a directory at runtime, so the build does it: import.meta.glob resolves each
// file to its (hashed) built URL. Keyed by the original filename, which is what the "@25mm" scale
// tag is read from — the hashed URL would lose it.
const SITE_PLAN_LIBRARY = Object.entries(
  import.meta.glob("./site-plans/*.{png,PNG,jpg,JPG,jpeg,JPEG,webp,WEBP}", { eager: true, query: "?url", import: "default" })
)
  .map(([path, url]) => ({ name: path.slice(path.lastIndexOf("/") + 1), url }))
  .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));

// Trail-recording/boundary square half-extent presets (metres) — S/M/L, selectable in Advanced
// settings. "half" is the same quantity the rest of the file already calls TRAIL_BOUND_HALF; M (500)
// reproduces the original fixed size (1000x1000m, 1km²) this was generalized from, S and L are half
// and double that side length (0.25km² / 4km²). Defaults to S — small enough to reach a wall (and so
// exercise the boundary governor/auto-steer) from a short test drive, rather than requiring several
// hundred metres of straight-line driving first.
const TRAIL_SIZE_PRESETS = [
  { key: "s", label: "S", half: 250 },
  { key: "m", label: "M", half: 500 },
  { key: "l", label: "L", half: 1000 },
];
const TRAIL_BOUND_HALF_DEFAULT = 250;
// "0.25km²" / "1km²" / "4km²" — a boundary half-extent's full-square area, for the legend/paused
// labels. Trims a trailing ".00" so whole-number areas (the M/L presets) don't print "1.00km²".
function boundaryAreaLabel(half) {
  const km2 = ((2 * half) / 1000) ** 2;
  return `${km2.toFixed(2).replace(/\.?0+$/, "")}km²`;
}

// ---------- math helpers ----------
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;
// Signed angle difference, wrapped to (-π, π] — used to measure heading error the short way round
// regardless of which side of the ±180° seam the two angles fall on.
const wrapAngle = (r) => Math.atan2(Math.sin(r), Math.cos(r));
// pose.theta accumulates continuously without ever wrapping (see the drive loop's own comment on
// why — dead-reckoning integration, not modulo'd), so a raw heading readout would show numbers like
// "935.6°" after a few turns. This is display-only normalization to a conventional 0-360° compass
// range; nothing that actually drives the sim reads it back.
const headingDegDisplay = (r) => ((toDeg(r) % 360) + 360) % 360;

function rotatePt(p, ang) {
  const c = Math.cos(ang), s = Math.sin(ang);
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
}

// ---------- vehicle presets ----------
// Picked from the header's "Vehicle" dropdown. A preset is the whole physical vehicle: the axle layout
// ("tag" = steer + drive + counter-steering tag; "rigid" = steer + drive only, Ldt forced to 0) and the
// geometry sliders' values. `photo` is the side-panel reference image (null = show a dimensions
// caption instead). Moving any geometry slider flips the selector to "Custom" (vehicleId "custom").
const VEHICLE_PRESETS = [
  {
    id: "bcc-tag",
    label: "Tag: Volvo/Scania 6x2 (14.5 m)", // labels follow one pattern: "<Layout>: <make/model> <axles> (<length>)"
    axleConfig: "tag",
    dims: { Lfd: 7.0, Ldt: 1.4, Fo: 2.75, Ro: 3.35, Wb: 2.48, Tw: 2.1 },
    photo: busDimensionsPhoto,
    photoAlt: "BCC Volvo/Scania tag-axle bus (fleet 5054) with confirmed axle dimensions",
  },
  {
    // From Volvo's B8R Low Entry 4x2 data sheet (approved wheelbase 4500–6800, rear overhang 3193,
    // front track 2068); Lfd/Fo chosen to make a ~12 m bus. Wb and the max steer angle are assumed.
    id: "volvo-b7rle-rigid",
    label: "Rigid: Volvo B7RLE 4x2 (12 m)", // the reference image is a B7RLE; the numbers come from the B8RLE sheets
    axleConfig: "rigid",
    dims: { Lfd: 6.3, Ldt: 0, Fo: 2.5, Ro: 3.19, Wb: 2.48, Tw: 2.07 },
    photo: rigidBusPhoto, // generated dimension diagram (T2939), not a photo of a measured vehicle
    photoAlt: "Volvo B7RLE 4x2 rigid bus (T2939) with axle dimensions",
  },
];
const VEHICLE_STORAGE_KEY = "tagsim.vehicle";
function readStoredPreset() {
  try {
    const id = localStorage.getItem(VEHICLE_STORAGE_KEY);
    return VEHICLE_PRESETS.find((p) => p.id === id) || VEHICLE_PRESETS[0];
  } catch (e) { return VEHICLE_PRESETS[0]; }
}
const INITIAL_PRESET = readStoredPreset();

// ---------- geometry model ----------
function computeGeometry(params) {
  const { Lfd, Fo, Ro, Wb, Tw, deltaFdeg, tagRatio, lockoutOn, lockoutSpeed, speed } = params;
  // Rigid (2-axle) bus: no tag axle, so the rear axle IS the drive axle (Ldt = 0) and the rear body
  // corners' tail swing is measured against the drive axle's outer dual wheels (3 / 6) instead of 7 / 8.
  const isRigid = params.axleConfig === "rigid";
  const Ldt = isRigid ? 0 : params.Ldt;
  const isStraight = deltaFdeg === 0;
  const deltaF = toRad(deltaFdeg);

  let R = null;
  let idealDeltaT = 0;
  if (!isStraight) {
    R = Lfd / Math.tan(deltaF);
    idealDeltaT = -Math.atan(Ldt / R);
  }
  const tagLocked = lockoutOn && speed >= lockoutSpeed;
  const appliedDeltaT = isStraight ? 0 : tagLocked ? 0 : idealDeltaT * tagRatio;
  const scrubDeg = isStraight ? 0 : toDeg(idealDeltaT - appliedDeltaT);

  const halfW = Wb / 2, halfT = Tw / 2;
  const bodyCorners = {
    FL: { x: Lfd + Fo, y: halfW }, FR: { x: Lfd + Fo, y: -halfW },
    RL: { x: -(Ldt + Ro), y: halfW }, RR: { x: -(Ldt + Ro), y: -halfW },
  };
  const wheelCenters = {
    frontL: { x: Lfd, y: halfT }, frontR: { x: Lfd, y: -halfT },
    driveL: { x: 0, y: halfT }, driveR: { x: 0, y: -halfT },
    tagL: { x: -Ldt, y: halfT }, tagR: { x: -Ldt, y: -halfT },
  };

  let C = null, outerRadius = 0, radii = {}, offTracking = null, turningDiameter = null, frontOuterWheelRadius = 0;
  let frontOverhang1 = 0, frontOverhang2 = 0, tailSwing7 = 0, tailSwing8 = 0;
  const w3Center = { x: 0, y: halfT + DUAL_GAP / 2 }; // leftmost (nearside outer)
  const w4Center = { x: 0, y: halfT - DUAL_GAP / 2 }; // nearside inner
  const w6Center = { x: 0, y: -halfT - DUAL_GAP / 2 }; // rightmost (offside outer)
  if (!isStraight) {
    C = { x: 0, y: R };
    const allPts = { ...bodyCorners, ...wheelCenters, w3: w3Center, w4: w4Center, w6: w6Center };
    // Front and tag wheels steer, so their corners can swing outside their own centre's radius at
    // high lock — fold the actual rotated footprint in, not just the centre point, so wheels like
    // #2 are fully covered by the outer envelope.
    const steeredWheels = [
      { key: "frontL", center: wheelCenters.frontL, angle: deltaF },
      { key: "frontR", center: wheelCenters.frontR, angle: deltaF },
      { key: "tagL", center: wheelCenters.tagL, angle: appliedDeltaT },
      { key: "tagR", center: wheelCenters.tagR, angle: appliedDeltaT },
    ];
    steeredWheels.forEach((sw) => {
      wheelStaticCorners(sw.center, sw.angle).forEach((corner, i) => {
        allPts[sw.key + "_corner" + i] = corner;
      });
    });
    for (const k in allPts) {
      const p = allPts[k];
      radii[k] = Math.hypot(p.x - C.x, p.y - C.y);
    }
    outerRadius = Math.max(...Object.values(radii));
    const innerDriveRadius = R > 0 ? radii.w3 : radii.w6; // #3 is the inner drive wheel on a left turn, #6 on a right turn
    offTracking = Math.abs(radii.w3 - radii.w6); // drive axle's own swept width, 3-to-6
    turningDiameter = 2 * outerRadius;
    frontOuterWheelRadius = Math.max(
      ...Object.keys(radii).filter((k) => k.startsWith("frontL_corner") || k.startsWith("frontR_corner")).map((k) => radii[k])
    );
    // "Front overhang" (formerly "mowing the grass"): how far the front overhang corner (FL/FR) swings past its own wheel's
    // path (1 or 2) — positive means the nose cuts in beyond where that wheel tracks.
    frontOverhang1 = radii.frontL - radii.FL;
    frontOverhang2 = radii.frontR - radii.FR;
    // Tail swing distance: how far each rear corner sits from its own same-side tag wheel's path
    // (RL vs #7 nearside, RR vs #8 offside) — whichever side is currently outside the curve reads
    // as the meaningful "swing" figure; the other reads the inside corner's tuck-in instead.
    tailSwing7 = radii.RL - (isRigid ? radii.w3 : radii.tagL);
    tailSwing8 = radii.RR - (isRigid ? radii.w6 : radii.tagR);
  }

  const straightHalfExtent = ((Lfd + Fo + Ldt + Ro) / 2) * 1.35;

  return {
    isStraight, deltaFdeg, deltaF, R, idealDeltaT, appliedDeltaT, tagLocked, scrubDeg,
    bodyCorners, wheelCenters, C, radii, outerRadius, offTracking, turningDiameter, frontOuterWheelRadius,
    frontOverhang1, frontOverhang2, tailSwing7, tailSwing8,
    straightHalfExtent, Lfd, Ldt, Fo, Ro, Wb, Tw, isRigid,
  };
}

function poseTransform(p, pose) {
  const c = Math.cos(pose.theta), s = Math.sin(pose.theta);
  return { x: pose.x + p.x * c - p.y * s, y: pose.y + p.x * s + p.y * c };
}

function computeView(geom, pose, viewMode, vb) {
  if (viewMode === "bus") {
    // Fixed scale: the map's shorter side always shows BUS_VIEW_LENGTHS vehicle-lengths' worth of
    // world space, regardless of steering — camera just follows the bus.
    const vehicleLength = geom.Lfd + geom.Fo + geom.Ldt + geom.Ro;
    const scale = vb.min / (BUS_VIEW_LENGTHS * vehicleLength);
    // Track the body's geometric midpoint, not the drive-axle pose origin: front/rear overhang
    // are rarely equal (default spec is +9.75m front, -4.75m rear off the drive axle), so
    // centring on the pose itself leaves the bus visibly off-centre in the viewport.
    const bodyMidX = (geom.Lfd + geom.Fo - geom.Ldt - geom.Ro) / 2;
    const center = poseTransform({ x: bodyMidX, y: 0 }, pose);
    return { scale, originX: vb.w / 2 + center.y * scale, originY: vb.h / 2 + center.x * scale };
  }
  if (viewMode === "close") {
    // 'B' key: a tight, continuously-tracking close-up — CLOSE_RADIUS_M around a reference point
    // biased CLOSE_FORWARD_BIAS of the way back from the front bumper (not the drive-axle pose
    // origin the way "bus" mode is, and not the vehicle's geometric midpoint either), so more of the
    // fixed radius extends ahead of the bus than behind it — forward real estate is what matters
    // when driving, not what's already passed.
    const front = geom.Lfd + geom.Fo; // chassis-local x of the front bumper
    const vehicleLength = geom.Lfd + geom.Fo + geom.Ldt + geom.Ro;
    const refChassisX = front - vehicleLength * CLOSE_FORWARD_BIAS;
    const refWorld = poseTransform({ x: refChassisX, y: 0 }, pose);
    const scale = (vb.min / 2 - MARGIN) / CLOSE_RADIUS_M;
    return { scale, originX: vb.w / 2 + refWorld.y * scale, originY: vb.h / 2 + refWorld.x * scale };
  }
  let center, fitExtent;
  if (geom.isStraight) {
    center = { x: pose.x, y: pose.y };
    fitExtent = geom.straightHalfExtent;
  } else {
    center = poseTransform(geom.C, pose); // turn centre stays centred, in current world position
    fitExtent = geom.outerRadius * 1.05; // fit the whole swept circle, no clipping
  }
  const scale = (vb.min / 2 - MARGIN) / fitExtent;
  return { scale, originX: vb.w / 2 + center.y * scale, originY: vb.h / 2 + center.x * scale };
}

// Fits an arbitrary world-space rectangle into the viewport — unlike computeView's own fitting
// (which always assumes a roughly-circular extent about a live pose/turn-centre), this is for the
// 'A'/'M' keys' one-shot "frame this fixed region" snapshots: trail bounds or the boundary square,
// neither of which is generally square-ish around a centred point the way a turning circle is.
// World x spans the *screen's* vertical axis and world y its horizontal one (see toScreen), so the
// two are fitted independently and the tighter of the two constraints wins. Each span is floored at
// FIT_MIN_SPAN_M so a near-stationary trail (or a single sample) doesn't zoom in absurdly tight.
const FIT_MIN_SPAN_M = 20;
function fitBoundsView(bounds, vb, margin) {
  const worldYSpan = Math.max(FIT_MIN_SPAN_M, bounds.yMax - bounds.yMin);
  const worldXSpan = Math.max(FIT_MIN_SPAN_M, bounds.xMax - bounds.xMin);
  const scale = Math.min((vb.w - 2 * margin) / worldYSpan, (vb.h - 2 * margin) / worldXSpan);
  const cx = (bounds.xMin + bounds.xMax) / 2, cy = (bounds.yMin + bounds.yMax) / 2;
  return { scale, originX: vb.w / 2 + cy * scale, originY: vb.h / 2 + cx * scale };
}

function toScreen(view, p) {
  return { x: view.originX - p.y * view.scale, y: view.originY - p.x * view.scale };
}

function longLineScreen(yOffset, pose, view) {
  const p1 = toScreen(view, poseTransform({ x: 1000, y: yOffset }, pose));
  const p2 = toScreen(view, poseTransform({ x: -1000, y: yOffset }, pose));
  return { p1, p2 };
}

// An SVG arc path for a circle of radius r about (cx, cy), starting at world-frame angle a0 and
// sweeping by worldDelta radians (i.e. ending at world angle a0 + worldDelta). toScreen's world→
// screen map is linear and orientation-reversing (a reflection, not a pure rotation — see
// `toScreen`), which flips the sign of any angular delta but preserves its magnitude exactly, so
// the screen-space sweep is simply -worldDelta with no wrap-around ambiguity to resolve. Used to
// draw the swept-path reference circles as a "next 50m" arc instead of a full circle in trail mode
// (see LOOKAHEAD_BEYOND_FRONT_M) — capped just under a full turn since a single SVG arc command can't
// represent more than that (relevant at very tight lock, where 50m of travel can exceed 360°).
function arcPathFromWorldSweep(cx, cy, r, a0, worldDelta) {
  const MAX_SWEEP = 2 * Math.PI * 0.999;
  const screenDelta = Math.max(-MAX_SWEEP, Math.min(MAX_SWEEP, -worldDelta));
  const a1 = a0 + screenDelta;
  const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
  const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
  const largeArc = Math.abs(screenDelta) > Math.PI ? 1 : 0;
  const sweep = screenDelta > 0 ? 1 : 0;
  return `M ${x0} ${y0} A ${r} ${r} 0 ${largeArc} ${sweep} ${x1} ${y1}`;
}

const HERO_TYRE_OUTLINE = "#ff2a2a"; // outline of the #3 and #6 (outer drive) tyres, so they stand out
const FRONT_HATCH_COL = "#26913f"; // front-overhang crosshatch (static teaching view), darker green
const TAIL_HATCH_COL ="#ff4d5e"; // tail-swing crosshatch (static teaching view)
function longBandPoints(yLo, yHi, pose, view) {
  const corners = [
    { x: 1000, y: yHi }, { x: 1000, y: yLo }, { x: -1000, y: yLo }, { x: -1000, y: yHi },
  ].map((p) => toScreen(view, poseTransform(p, pose)));
  return ptsToPath(corners);
}

// One continuous SVG path per lane edge (left/right) of a course built by buildCornerCourse (see
// src/course.js) — straight -> arc -> straight, world-anchored like the trail-recording boundary,
// not chassis-relative. `offset` is the chassis-local-y-style distance from the centerline (+left);
// courseLanePaths itself calls this with ±laneHalfWidth for the two edges.
//
// The arc portion reuses the same "concentric circles share one screen-space start angle" trick as
// sweptRing()'s ringStartAngle/ringWorldSweep: toScreen is a similarity transform (uniform scale,
// orientation-reversing, no shear — see toScreen's own comment), so every radius about the same
// centre maps through the identical angle, and offsetting a point along the segment's local-left
// axis at the entry/exit tangent points is exactly radial motion toward/away from that same centre
// — the straight and arc pieces of one edge meet with no gap or kink to paper over.
function courseEdgePath(course, view, offset) {
  const [entry, arc, exit] = course.segments;
  const edgePt = (seg, s) => toScreen(view, poseTransform({ x: s, y: offset }, { x: seg.start.x, y: seg.start.y, theta: seg.theta }));
  const p0 = edgePt(entry, 0), p1 = edgePt(entry, entry.length);
  const p3 = edgePt(exit, exit.length);

  const edgeRadius = (arc.radius - arc.dir * offset) * view.scale;
  const Cscreen = toScreen(view, arc.center);
  const startWorld = { x: arc.center.x + arc.radius * Math.cos(arc.startAngle), y: arc.center.y + arc.radius * Math.sin(arc.startAngle) };
  const a0 = Math.atan2(toScreen(view, startWorld).y - Cscreen.y, toScreen(view, startWorld).x - Cscreen.x);
  const worldSweep = arc.dir * (arc.arcLength / arc.radius);
  const MAX_SWEEP = 2 * Math.PI * 0.999; // same cap as arcPathFromWorldSweep — one SVG arc command can't exceed a full turn
  const screenDelta = Math.max(-MAX_SWEEP, Math.min(MAX_SWEEP, -worldSweep));
  const a1 = a0 + screenDelta;
  const largeArc = Math.abs(screenDelta) > Math.PI ? 1 : 0;
  const sweepFlag = screenDelta > 0 ? 1 : 0;
  const a1x = Cscreen.x + edgeRadius * Math.cos(a1), a1y = Cscreen.y + edgeRadius * Math.sin(a1);

  return `M ${p0.x} ${p0.y} L ${p1.x} ${p1.y} A ${edgeRadius} ${edgeRadius} 0 ${largeArc} ${sweepFlag} ${a1x} ${a1y} L ${p3.x} ${p3.y}`;
}

function courseLanePaths(course, view) {
  return {
    left: courseEdgePath(course, view, course.laneHalfWidth),
    right: courseEdgePath(course, view, -course.laneHalfWidth),
  };
}

// Radial dimension line: from a fixed chassis point (e.g. a body corner) inward/outward along the
// line to the turn centre, out to a target radius (e.g. that corner's own wheel's path radius) —
// this is "perpendicular to the arc" since a circle's radius is perpendicular to its tangent.
function radialDimWorldPoints(cornerChassisPoint, targetRadius, geom, pose) {
  const cornerWorld = poseTransform(cornerChassisPoint, pose);
  const Cworld = poseTransform(geom.C, pose);
  const dx = cornerWorld.x - Cworld.x, dy = cornerWorld.y - Cworld.y;
  const dist = Math.hypot(dx, dy) || 1;
  const targetWorld = { x: Cworld.x + (dx / dist) * targetRadius, y: Cworld.y + (dy / dist) * targetRadius };
  return { corner: cornerWorld, target: targetWorld };
}

function DimLine({ p1, p2, color, label }) {
  const dx = p2.x - p1.x, dy = p2.y - p1.y;
  const len = Math.hypot(dx, dy) || 1;
  const px = (-dy / len) * 5, py = (dx / len) * 5;
  const midX = (p1.x + p2.x) / 2, midY = (p1.y + p2.y) / 2;
  return (
    <g>
      <line x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke={color} strokeWidth="1.6" opacity="0.95" />
      <line x1={p1.x - px} y1={p1.y - py} x2={p1.x + px} y2={p1.y + py} stroke={color} strokeWidth="1.2" opacity="0.95" />
      <line x1={p2.x - px} y1={p2.y - py} x2={p2.x + px} y2={p2.y + py} stroke={color} strokeWidth="1.2" opacity="0.95" />
      {label && (
        <text x={midX + 8} y={midY - 6} fontFamily="'Space Mono',monospace" fontSize="17" fontWeight="700" fill={color} style={{ paintOrder: "stroke", stroke: COL.panelAlt, strokeWidth: 5, strokeLinejoin: "round" }}>
          {label}
        </text>
      )}
    </g>
  );
}

// ---------- wheel polygon ----------
const WHEEL_HALF_LEN = 0.42, WHEEL_HALF_W = 0.16;
const DUAL_HALF_LEN = 0.42, DUAL_HALF_W = 0.085; // narrower single tyre within a dual pair
const DUAL_GAP = 0.28; // centre-to-centre spacing of a dual (twin) tyre pair

// ---------- trail display mode ----------
// Front axle local half-width (outer tyre edge) — neither the front nor the tag axle is a dual
// pair. Used for the dotted front-wheel look-ahead preview lines.
function singleAxleBandHalfWidth(Tw) {
  return Tw / 2 + WHEEL_HALF_W;
}
// Adaptive trail sampling: a new sample is recorded once the heading — or the front wheels'
// direction of travel (heading + front steer angle) — has turned TRAIL_MAX_HEADING_STEP since the
// last one, or the bus has travelled TRAIL_MAX_SPACING, whichever comes first. The front-wheel
// rule matters when winding from lock to lock through straight-ahead: the heading barely moves
// there (huge radius), so heading alone left samples 5m apart while the front wheel tracks bent
// through tens of degrees, and their straight chords cut visibly across the bend. Between two samples every trail layer is drawn straight (wheel lines) or as the
// convex hull of the two body rectangles, both exact on a straight — so straights need only sparse
// samples, and curves get them as densely as their curvature needs: at full lock (R ≈ 5.9m) 2° is
// every ~0.2m, with ~2mm chord error at the outer body corner. Worst case is a gentle curve that
// turns just under 2° over the full 5m: ~2cm.
const TRAIL_MAX_SPACING = 5; // metres
const TRAIL_MAX_SPACING_SQ = TRAIL_MAX_SPACING * TRAIL_MAX_SPACING;
const TRAIL_MAX_HEADING_STEP = (2 * Math.PI) / 180; // radians
// The drive loop's pose integration splits each frame into sub-steps turning at most this much
// (see its own comment) — half the trail's heading step, so trail samples land within ~1° of it.
const POSE_SUBSTEP_MAX_HEADING = (1 * Math.PI) / 180; // radians
// Trail geometry is cached in chunks of roughly this much travel (see syncTrailCache). Only the
// last chunk changes as samples arrive; finished chunks keep the same React elements forever, so
// React skips them and the browser never re-parses them, and short chunks let the browser skip
// painting whatever's off screen in the close-in driving view.
const TRAIL_CHUNK_LENGTH = 25; // metres

// Screen-space outline of the trail-recording bound — unlike longLineScreen/longBandPoints (which
// are chassis-relative and follow the bus via poseTransform), this square is anchored at the world
// origin and never moves with the vehicle, so it's just four world corners run straight through
// toScreen with no pose transform. `trailBoundHalf` is the live, user-selectable half-extent (see
// TRAIL_SIZE_PRESETS) — passed in explicitly like the rest of this file's geometry helpers rather
// than read off a module constant, since it can now change at runtime.
function mapBoundaryPoints(view, trailBoundHalf) {
  const corners = [
    { x: trailBoundHalf, y: trailBoundHalf }, { x: trailBoundHalf, y: -trailBoundHalf },
    { x: -trailBoundHalf, y: -trailBoundHalf }, { x: -trailBoundHalf, y: trailBoundHalf },
  ].map((p) => toScreen(view, p));
  return ptsToPath(corners);
}
// Trail-mode look-aheads (centreline, front wheel tracks, wheel/corner rings) all end on one shared
// line: where the front-centre of the bus would be after travelling this many metres, i.e. the
// look-ahead reaches this far beyond the nose.
const LOOKAHEAD_BEYOND_FRONT_M = 10;
const LOOKAHEAD_STEPS = 30; // polyline segments per look-ahead path — smooth even at full-lock radii

// Closed-form projection of pose forward by arc length `s`, holding the current curvature (or
// straight heading) constant — derived by solving the same unicycle model the drive loop
// integrates each frame (theta' = v/R, x' = v cos(theta), y' = v sin(theta)) in closed form for
// constant R instead of stepping it. Used only for the forward trail *preview*, recomputed fresh
// every render from the live pose/geom — never for the driven pose itself. Re-deriving the actual
// driven position this way (rotation about the turn centre) was tried and reverted (see main
// CLAUDE.md): the turn centre moves with every steering input, which broke continuity. That
// problem doesn't apply here since the preview is a disposable, from-scratch projection of "if you
// held this" rather than a persisted position.
function projectPosesForward(pose, geom, arcLength, steps) {
  const poses = [];
  for (let i = 0; i <= steps; i++) {
    const s = (arcLength * i) / steps;
    if (geom.isStraight) {
      poses.push({ x: pose.x + s * Math.cos(pose.theta), y: pose.y + s * Math.sin(pose.theta), theta: pose.theta });
    } else {
      const theta = pose.theta + s / geom.R;
      poses.push({
        x: pose.x + geom.R * (Math.sin(theta) - Math.sin(pose.theta)),
        y: pose.y - geom.R * (Math.cos(theta) - Math.cos(pose.theta)),
        theta,
      });
    }
  }
  return poses;
}

// ---------- driver marker icon (supplied artwork: "driver icon.svg") ----------
// The source file was an unoptimized per-pixel raster trace (thousands of tiny <path> elements,
// 400KB+) rather than real vector art -- same situation as the steering wheel icon below, same
// fix: rasterized once to a PNG data URI here instead of inlined as SVG markup, for the same
// visual result without bloating this file with pixel paths.
const DRIVER_ICON_PX_W = 230, DRIVER_ICON_PX_H = 253;
const DRIVER_ICON_IMG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAOYAAAD9CAMAAACfpfvRAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAACZUExURf/Zaf/WW//Zav/YY//eff/WXv/bcv/ee//WXf/XYv/efP/ZZv/bcf/cdf/ZZ//XYf/YZP/bbv/ff//WXP/YZv/XXv/cdP/dev/bb//XYP/def/XX//fgP/abv/deP/YZf/aa//fgv/ZaP/abf/cc//efv/dd//ddv/cdv/fgf/YYv/ffv/bcP/abP/ccv/cd//aav/dewAAAIR2YFEAAAAzdFJOU///////////////////////////////////////////////////////////////////AHGevY4AAAAJcEhZcwAADsIAAA7CARUoSoAAAAAZdEVYdFNvZnR3YXJlAFBhaW50Lk5FVCA1LjEuMTITAUd0AAAAuGVYSWZJSSoACAAAAAUAGgEFAAEAAABKAAAAGwEFAAEAAABSAAAAKAEDAAEAAAACAAAAMQECABEAAABaAAAAaYcEAAEAAABsAAAAAAAAAPJ2AQDoAwAA8nYBAOgDAABQYWludC5ORVQgNS4xLjEyAAADAACQBwAEAAAAMDIzMAGgAwABAAAAAQAAAAWgBAABAAAAlgAAAAAAAAACAAEAAgAEAAAAUjk4AAIABwAEAAAAMDEwMAAAAACDfy8cctDT3wAACzpJREFUeF7tndmC2zQUQDu0hemwtGWg7LRAWyhQlvz/x2FbJ4kka7mSriIn5DxF0vVyYjuxtfnB7n/BVfOSuGpeElfNS+KqeUl00nxwc8OnbdBH82biAz5vgh6aD2fLbR1Ofc1HRvLCNR8jedGaH6I48xF5W0BXE0HDLZlbQFPzA/z2kL0FFDWRO0L+FlDTfIKbBSVbQEnzDjOHjyncADqat4h5ULoBNDQ/wWoF5RtAQROnNZ8SsAGaNT/DaQ0Bm6BVE6U1nxGwDdo0n+K0hoCt0KL5EUprnhGxGRo0I/8iEwTMTKlHfBxJteZzYxTgKRET/NWQGkitptn/EJ8TMXFP1s09GcOo0/yC3V/zJRETL8iaeULeKKo02fcAXxExYV+6X5M3jArNb9j3NdaD9LdkLZA3kGJNZ/9dPiRk4juyZl6QN5JSzcOvyhoiJr4nZ2YbVSVlmj+w7wGsy8++N/qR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";
// ---------- steering wheel icon (supplied artwork: "steering wheel-2.svg") ----------
// The source file was an unoptimized per-pixel raster trace (7000+ tiny <path> elements,
// 1MB+) rather than real vector art, so it's rasterized once to a PNG data URI here instead
// of inlined as SVG markup -- same visual result, without bloating this file with pixel paths.
const STEERING_WHEEL_VB_W = 454, STEERING_WHEEL_VB_H = 470;
const STEERING_WHEEL_IMG = "data:image/png;base64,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UvPNYhTmmbiGA4YDvhy47LLLarfssqW97ba9RNOmzUSDBg2FEL7RfQOCZBpy9WefQzhkCDi6Tar4aa0RcyrppfwTM2fOFJ999pn49NNPSVoRVLLA+LFkMpu7gBYqez65HRV0GzRoIDhavd9++wq5H2BMqPnsHJO34UAVcuCGG25INmzYUJpUG4vVq3+MxQHkGvLTLzHA5hfm5+/UGnUctMYvvvhCYOHTfuXu1ivFBowfPz5V06yZBSCyMuHwTb7qycAJWlm5y6U+NTUtxOLFi8XChQttOYCNCdXNJPNuOGA4kDUH9tlnL3vnnXdWp1SRgV6glKmQINkWRmt05+/UGrU5Fa2xRYsWYq+99rLuuOOOijiEk29gdPM11PuHH34o+ESD01WsekIlihkpav716tUXPXv2FIceepjYYostjbYYk+8mmeGA4UAwB6666qrarbbayt5+++0Fv9bjNm0Gp14XinxDjq572/hvkNYICHqVqQG6Xr16gvR80/jNN98ItEbuUd24lPLzKUlg/OqrrzjQknduRtUWGRBbbrml+jxDrpLs664zn2fkvZNMAYYDVcyBG2+8MdmkSRP14T8gBxhFZQfpgsAxKD/A0R2On95rJIz8saCx1wjhV+5UcsA4+o7Rqbbt2lo/YldPCLUiKQUmMxA226wxh20kaC+1b755RPUduCmFjjB1MByoMg707t3b7t69e6zr4jSrAC8UAf2u3TDm1ExaI3mtWLFCYE7dc889K+ImnJIDxg+nfii++WaOWLVypfj5p5/ged6IwRI2c1ZJmDSOP/540a/frsaEGpZxJp7hgOFAVhz405/+VNuqVStbkrr9q379+rHy89tvBNQwifpliuxzh+HHGRDS4pL3vHnzlDkVk6o7frm9lxwwYkb98YfV6l7Un39ekzd+snqiM8MUUK9efbHVVt3U7ffLl6+w//znG8yBmzCMM3FKmQOmbmXEgV//+tf2HnvsIZo1a6bAkW2dqNVHEUDueaX7OeKnG+TB4RtciMNB3333ndIa99tvP2vChAllfQinpIBR2tNTHTt2tOT+nex874tu6YRcEIMkTD50fosWNepHOletWmmPHj3KmFDDMM7EMRwwHMgZB0466aTa9u3b2z169BB8UM8dzXEy91MGVq1aFbhthYboLq9hw4bqvAUuYRzC4dAkGmO5H8IpKWDkNCrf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";
function wheelLocalPts(halfLen, halfW) {
  return [
    { x: halfLen, y: halfW }, { x: halfLen, y: -halfW },
    { x: -halfLen, y: -halfW }, { x: -halfLen, y: halfW },
  ];
}

function wheelStaticCorners(center, angleRad, halfLen = WHEEL_HALF_LEN, halfW = WHEEL_HALF_W) {
  const local = wheelLocalPts(halfLen, halfW);
  return local.map((lp) => {
    const r = rotatePt(lp, angleRad);
    return { x: center.x + r.x, y: center.y + r.y };
  });
}

function ptsToPath(pts) {
  return pts.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(" ");
}

// Convex hull via Andrew's monotone chain — used to fill the true swept quadrilateral (or hexagon,
// depending on rotation) of the body's 4 corners between two nearby poses, rather than just the
// corridor traced by a single reference point. Returns hull vertices in one consistent winding
// order (whichever the algorithm naturally produces), which is what matters here — every caller
// needs the SAME order every time so that overlapping hulls add under the SVG nonzero fill rule
// instead of cancelling (see trailHullPathD).
function convexHull(points) {
  const pts = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

// ---------- trail geometry cache ----------
// World-space point string (metres) — trail layers are drawn in world coordinates under one SVG
// transform (see trailWorldTransform in the component), so these never depend on the view.
function worldPt(p) {
  return `${p.x.toFixed(3)},${p.y.toFixed(3)}`;
}
function samplePose(s) {
  return { x: s.poseX, y: s.poseY, theta: s.theta };
}
// The four wheels the trail traces (1, 2, 3, 6 — front pair plus the outer drive duals, the same
// "hero" wheels the live view highlights), as chassis-local points.
function trailWheels(g) {
  const { frontL, frontR, driveL, driveR } = g.wheelCenters;
  return [
    { key: "w1", color: COL.wheelTrailFront, local: frontL },
    { key: "w2", color: COL.wheelTrailFront, local: frontR },
    { key: "w3", color: COL.wheelTrailRear, local: { x: driveL.x, y: driveL.y + DUAL_GAP / 2 } },
    { key: "w6", color: COL.wheelTrailRear, local: { x: driveR.x, y: driveR.y - DUAL_GAP / 2 } },
  ];
}
function trailBodyCorners(g) {
  return [g.bodyCorners.FL, g.bodyCorners.FR, g.bodyCorners.RL, g.bodyCorners.RR];
}
// One "M...Z" subpath: the convex hull of the body rectangle at two poses — the ground the body
// swept between them. Small convex hulls rather than one big outline polygon: a trail driven over
// itself would make one big self-crossing polygon, which no fill rule paints correctly where laps
// overlap.
function trailHullPathD(corners, poseA, poseB) {
  return `M${convexHull([
    ...corners.map((c) => poseTransform(c, poseA)),
    ...corners.map((c) => poseTransform(c, poseB)),
  ]).map(worldPt).join("L")}Z`;
}
// Wheel-pair "brush strokes" for the swept wheel-trail style: the segment between wheels 1 and 2,
// and between 3 and 6, swept along the trail and filled — so the four wheel lines become the
// edges of filled bands instead. Indices into trailWheels().
const TRAIL_WHEEL_PAIRS = [[0, 1], [2, 3]];
// Same idea as trailHullPathD, once per pair: the convex hull of the pair's segment at two poses.
function trailWheelSweptPathD(wheels, poseA, poseB) {
  return TRAIL_WHEEL_PAIRS.map(([a, b]) => `M${convexHull([
    poseTransform(wheels[a].local, poseA), poseTransform(wheels[b].local, poseA),
    poseTransform(wheels[a].local, poseB), poseTransform(wheels[b].local, poseB),
  ]).map(worldPt).join("L")}Z`).join("");
}
// Brings `cache` up to date with `samples`, processing only samples it hasn't seen yet, and returns
// it (or a fresh cache, if the trail array was replaced — clear/Load/DXF start pose — or the bus
// dimensions changed). Samples are grouped into chunks of ~TRAIL_CHUNK_LENGTH metres; each chunk
// holds its wheel-line point strings, body and wheel-pair hull subpaths, and the React elements
// built from them.
// Consecutive chunks share their boundary sample so the lines join up; a newSegment sample (the
// trail re-entering the mapped area, see maybeSampleTrail) starts a chunk without that overlap, so
// the gap stays a gap. Only chunks touched by this call get new elements — every other chunk's
// elements stay referentially identical, which is what lets React bail out on them.
//
// Called from render, so it must be idempotent: a second call with nothing new is a no-op (React
// StrictMode double-renders).
function syncTrailCache(cache, samples, g) {
  const geomKey = [g.Lfd, g.Ldt, g.Fo, g.Ro, g.Wb, g.Tw].join();
  if (!cache || cache.samples !== samples || cache.geomKey !== geomKey || samples.length < cache.processed) {
    cache = { samples, geomKey, processed: 0, chunks: [], bodyEls: [], sweptEls: [], bounds: { xMin: Infinity, xMax: -Infinity, yMin: Infinity, yMax: -Infinity } };
  }
  if (cache.processed === samples.length) return cache;
  const wheels = trailWheels(g);
  const corners = trailBodyCorners(g);
  const startChunk = () => {
    const chunk = { body: [], swept: [], length: 0, bodyEl: null, sweptEl: null };
    cache.chunks.push(chunk);
    return chunk;
  };
  const firstDirty = Math.max(0, cache.chunks.length - 1); // the old tail chunk may grow
  const bounds = cache.bounds; // body-corner extent of every sample, for the 'trail' fit view
  for (let i = cache.processed; i < samples.length; i++) {
    const sample = samples[i], prev = samples[i - 1];
    for (const c of corners) {
      const p = poseTransform(c, samplePose(sample));
      if (p.x < bounds.xMin) bounds.xMin = p.x;
      if (p.x > bounds.xMax) bounds.xMax = p.x;
      if (p.y < bounds.yMin) bounds.yMin = p.y;
      if (p.y > bounds.yMax) bounds.yMax = p.y;
    }
    let chunk = cache.chunks[cache.chunks.length - 1];
    if (!prev || sample.newSegment || !chunk) { startChunk(); continue; }
    if (chunk.length >= TRAIL_CHUNK_LENGTH) chunk = startChunk();
    chunk.body.push(trailHullPathD(corners, samplePose(prev), samplePose(sample)));
    chunk.swept.push(trailWheelSweptPathD(wheels, samplePose(prev), samplePose(sample)));
    chunk.length += Math.hypot(sample.poseX - prev.poseX, sample.poseY - prev.poseY);
  }
  cache.processed = samples.length;
  for (let j = firstDirty; j < cache.chunks.length; j++) {
    const chunk = cache.chunks[j];
    if (chunk.body.length === 0) continue; // a lone sample (segment start) has nothing to draw yet
    chunk.bodyEl = <path key={"tb" + j} d={chunk.body.join("")} />; // fill inherited from the render group (dark grid vs site plan)
    chunk.sweptEl = <path key={"ts" + j} d={chunk.swept.join("")} fill={COL.wheelTrail} />;
  }
  cache.bodyEls = cache.chunks.map((c) => c.bodyEl).filter(Boolean);
  cache.sweptEls = cache.chunks.map((c) => c.sweptEl).filter(Boolean);
  return cache;
}

// Steering resolution: uniform 0.5° steps across the full ±50° lock range. Built via integer
// arithmetic (`Math.round(i * 5) / 10`) rather than repeated float addition to keep values
// exact/clean — a prior version of this file hit float-drift issues doing it the naive way.
const STEER_STEPS = (() => {
  const vals = [];
  for (let i = -100; i <= 100; i++) vals.push(Math.round(i * 5) / 10);
  return vals;
})();

function closestSteerIndex(val) {
  let best = 0, bestDiff = Infinity;
  for (let i = 0; i < STEER_STEPS.length; i++) {
    const d = Math.abs(STEER_STEPS[i] - val);
    if (d < bestDiff) { bestDiff = d; best = i; }
  }
  return best;
}

// Steering rate limiting: the applied front-wheel angle chases the slider/arrow-key/lock-button
// target rather than jumping to it instantly, modelling how long it physically takes to wind the
// steering wheel lock-to-lock. MAX_LOCK_DEG is the confirmed ±50° front steer range;
// LOCK_TO_LOCK_SECONDS is the minimum time a full lock-to-lock sweep takes at max input speed.
const MAX_LOCK_DEG = 50;
const LOCK_TO_LOCK_SECONDS = 4;

// Progressive (non-constant) ratio: real steering racks gear slower — more wheel turns per
// degree of road-wheel angle — near straight-ahead for stability, and quicker near full lock for
// manoeuvrability. STEER_RATE_RATIO is how much faster the applied angle may move at full lock
// vs dead-centre; STEER_MIN_RATE/STEER_MAX_RATE (deg/s) are solved so that a linear rate(angle) =
// STEER_MIN_RATE + (STEER_MAX_RATE-STEER_MIN_RATE)*angle/MAX_LOCK_DEG profile still integrates to
// exactly LOCK_TO_LOCK_SECONDS for a full -50°→50° sweep (i.e. LOCK_TO_LOCK_SECONDS/2 each way
// from centre): time(0→50) = [50/(max-min)]·ln(max/min) = LOCK_TO_LOCK_SECONDS/2.
const STEER_RATE_RATIO = 2;
const STEER_MIN_RATE = (MAX_LOCK_DEG * Math.log(STEER_RATE_RATIO)) / ((LOCK_TO_LOCK_SECONDS / 2) * (STEER_RATE_RATIO - 1)); // deg/s at dead-centre
const STEER_MAX_RATE = STEER_MIN_RATE * STEER_RATE_RATIO; // deg/s at full lock
const STEER_RATE_K = (STEER_MAX_RATE - STEER_MIN_RATE) / MAX_LOCK_DEG;

// Max angular rate (deg/s) the applied angle may change at, given its current unsigned angle.
function steerRampRate(absAngleDeg) {
  const a = Math.min(MAX_LOCK_DEG, Math.max(0, absAngleDeg));
  return STEER_MIN_RATE + STEER_RATE_K * a;
}

// Closed-form time to sweep the road-wheel angle from 0 to |absAngleDeg| under the linear
// rate(angle) profile above: time(0→x) = (1/STEER_RATE_K)·ln(rate(x)/STEER_MIN_RATE). Used by
// wheelRotationDeg (the decorative steering-wheel graphic) and by Fence Autopilot's engage timing
// (see AUTO_STEER_OVERHANG_CLEARANCE_M below) — both need "how long does winding the wheel to some
// angle actually take," just for different reasons.
function steerTimeToAngle(absAngleDeg) {
  const a = Math.min(MAX_LOCK_DEG, Math.abs(absAngleDeg));
  return Math.log(steerRampRate(a) / STEER_MIN_RATE) / STEER_RATE_K;
}

// ---------- driving controls: throttle / brake ----------
// Speed is no longer a directly-set value — the up/down arrow keys drive it through this physics
// each frame (see the drive loop in the component body); the side-panel "Speed" gauge is now a
// read-only speedometer.
const MAX_SPEED_KMH = 90;
// 0-90km/h in ZERO_TO_MAX_SECONDS flat out — the original confirmed-real-bus figure was 25s, halved
// here for a snappier feel (twice the acceleration, both from the up-arrow and any automated speed
// increase — "Drive the turn", the boundary auto-steer's post-slowdown speed restore — since they all
// share this same throttleAccel curve). Acceleration is power-limited, not constant-force — strong
// low-speed pull that tapers off approaching top speed (real buses don't pull as hard at 80km/h as
// they do off the line) — so THROTTLE_ACCEL_LOW/HIGH aren't hand-tuned guesses, they're solved
// analytically from that target the same way STEER_MIN_RATE/STEER_MAX_RATE are solved from
// LOCK_TO_LOCK_SECONDS above: with accel(v) linear in speed, accel(v) = HIGH + k*v where
// k = (LOW-HIGH)/vmax, integrating dt = dv/accel(v) from 0 to vmax gives
// time = vmax/(LOW-HIGH)·ln(LOW/HIGH) — solve that for HIGH given a chosen LOW/HIGH ratio (how much
// harder it pulls off the line than near top speed) and ZERO_TO_MAX_SECONDS, same closed form as
// the steering ramp. Changing MAX_SPEED_KMH, ZERO_TO_MAX_SECONDS, or the ratio keeps the 0-90 time
// correct automatically — don't hand-edit THROTTLE_ACCEL_LOW/HIGH directly.
const ZERO_TO_MAX_SECONDS = 12.5;
const THROTTLE_ACCEL_RATIO = 3; // pulls this many times harder away from rest than near top speed
const MAX_SPEED_MS = MAX_SPEED_KMH / 3.6;
const THROTTLE_ACCEL_HIGH = (MAX_SPEED_MS * Math.log(THROTTLE_ACCEL_RATIO)) / (ZERO_TO_MAX_SECONDS * (THROTTLE_ACCEL_RATIO - 1)); // m/s^2, near top speed
const THROTTLE_ACCEL_LOW = THROTTLE_ACCEL_HIGH * THROTTLE_ACCEL_RATIO; // m/s^2, accelerating away from rest
function throttleAccel(speedKmh) {
  const t = Math.min(1, speedKmh / MAX_SPEED_KMH);
  return THROTTLE_ACCEL_LOW + (THROTTLE_ACCEL_HIGH - THROTTLE_ACCEL_LOW) * t;
}
// Braking ramps up the longer it's held: gentle service braking at first, firming up over
// BRAKE_RAMP_SECONDS to a hard-but-controlled (not wheel-locking) stop — modelling a driver
// leaning harder on the pedal the longer a stop is taking, rather than either a permanently soft
// brake or an instant panic stop. BRAKE_DECEL_MAX (~0.55g) is representative of a firm stop with
// good service brakes on dry road, not a true ABS emergency stop.
const BRAKE_RAMP_SECONDS = 3;
const BRAKE_DECEL_INITIAL = 1.5; // m/s^2
const BRAKE_DECEL_MAX = 5.5; // m/s^2
function brakeDecel(heldSeconds) {
  const t = Math.min(1, heldSeconds / BRAKE_RAMP_SECONDS);
  return BRAKE_DECEL_INITIAL + (BRAKE_DECEL_MAX - BRAKE_DECEL_INITIAL) * t;
}

// ---------- boundary speed governor ----------
// While driving in trail mode, cap the maximum speed as a function of remaining path-distance to
// the trail-recording boundary (its half-extent — see TRAIL_SIZE_PRESETS/trailBoundHalf — is a live,
// user-selectable value, not a fixed constant) so the bus slows to a stop right at the edge instead
// of driving through it. Deliberately a live speed *ceiling* recomputed every frame,
// not a forced-brake override that seizes control: there's no reverse gear in this sim, so a hard
// stop that also blocked the throttle would strand the driver at the wall with no way back. A
// ceiling that's just a function of current position/heading releases itself the instant the
// driver steers away from the boundary, with no separate "release" state to manage.
//
// "Away from the boundary" has to mean the bus's actual curved path, not just its current
// heading. An earlier version measured straight-line distance along `pose.theta` only: a bus
// stopped nose-on to a wall stays capped near 0 forever even at full lock, because dialing in
// steering doesn't move `pose.theta` — only driving does (see the pose-integration effect below),
// and the cap was preventing exactly the motion needed to start turning away. Deadlocked, with no
// way to leave. `boundaryPathDistance` now follows the arc the bus would actually drive at its
// current curvature, so a tight-enough turn that curves back inside the square (or never reaches
// a wall at all) reports a long or infinite distance and releases the cap, even while still
// pointed straight at the wall.
//
// Uses BRAKE_DECEL_INITIAL — the gentle end of the brake ramp, not BRAKE_DECEL_MAX — as the
// assumed constant deceleration in the standard v² = 2·a·d stopping-distance formula below. This
// deliberately overestimates the distance a real stop needs (actual braking firms up over
// BRAKE_RAMP_SECONDS rather than starting at full force), so the governor starts capping speed a
// bit earlier than strictly necessary rather than risking the bus not stopping in time.
//
// Clamping speed to sqrt(2·a·d) every frame (rather than applying a separate deceleration impulse)
// already reproduces the feel of smooth constant-a braking rather than a series of jarring snaps:
// with d shrinking at the current speed (dd/dt = -v), v² and 2ad have identical derivatives once
// they're equal, so a bus held at the cap traces exactly the same speed-vs-distance curve a real
// constant-deceleration stop would.
//
// The margin isn't a flat constant, and isn't sized off `pose` (the drive axle — see main
// CLAUDE.md's coordinate-pipeline notes) either. An early version used a flat 3m pad measured from
// `pose` itself, and the front overhang visibly poked past the drawn boundary line (observed when
// testing the governor in a real browser) — `pose` isn't the bumper, it sits Lfd+Fo behind it. The
// next version fixed that by adding Lfd+Fo as a second, separate term, but that only corrects for
// the straight-ahead case: while turning, a body corner sweeps a *larger* radius than `pose`'s own
// path (see computeGeometry's frontOverhang1/frontOverhang2/tailSwing — the same "corners swing wider than the pivot"
// effect), so a margin that assumes the bumper simply trails `pose` by a constant forward offset
// still understates how soon the front of the bus actually reaches a wall mid-turn — exactly what
// let a 12m pad turn out to be load-bearing rather than pure slack (see below).
//
// `cornersPathDistance` (below) fixes this properly instead of papering over it with more pad: it
// runs the same curved-path projection boundaryPathDistance already does for `pose`, but for each
// of the four body corners (FL/FR/RL/RR — see computeGeometry) in turn, taking whichever reports
// the soonest exit. That's the vehicle's actual physical extent, not a straight-line guess at it, so
// BOUNDARY_GOVERNOR_EXTRA_MARGIN only has to cover genuine integration slop again — verified by
// sweeping it down against the harshest cases this file's auto-steer tuning already cares about
// (dead-on and corner approaches, at both crawl and full speed): margins as low as 8 still never let
// a corner touch a wall, so 8 is what's set below (down from 12) rather than guessing further —
// anything under that starts reproducing the auto-steer stalls the corner-approach fix above exists
// to prevent, so don't drop it further without re-running that same sweep.
const BOUNDARY_GOVERNOR_EXTRA_MARGIN = 8; // metres of pad for integration slop only — corner geometry is now exact, not padded for

// Path-distance remaining, along the bus's actual driven path — straight if steering is centred,
// else the arc of radius `geom.R` about the live turn centre — before world position {x,y} first
// leaves the boundary square. Independent of speed (a path either closes on a wall or it doesn't,
// and how fast cancels out of "distance until crossing along this path"), so it only needs
// pose+geom. Returns Infinity if the path never reaches a wall (heading parallel to both axes in
// the straight case; a turn radius tight enough to stay inside the square forever in the curved
// case).
//
// Straight case: same axis-distance logic as before — walk each axis independently and take
// whichever wall is reached first; correct with no corner-clipping needed, since starting inside
// the square means the *other* axis is still in-range at whatever moment the first one reaches
// its bound (if it weren't, that earlier moment would already have been the answer).
//
// Curved case: solves for the first arc-length `s` at which x(s) or y(s) hits ±trailBoundHalf,
// using the same closed-form unicycle projection `projectPosesForward` uses for the trail preview
// (x(s)=Cx+R·sin(theta0+s/R), y(s)=Cy-R·cos(theta0+s/R) around the world-frame turn centre
// (Cx,Cy)), just solved for "s where a wall is hit" instead of stepped forward by a fixed length.
// The same starting-inside-the-square argument as the straight case means the first such `s`
// across all four walls is the true first exit — no corner-clipping needed there either.
// Distance-to and identity ("x" = a vertical wall, "y" = a horizontal one) of whichever wall the
// bus's *current heading* — ignoring any curvature already dialled in — would reach first. This is
// the straight-line case of boundaryPathDistance below, pulled out on its own because the boundary
// auto-steer (further down) also needs it directly: it wants "is a wall closing in" measured against
// heading alone, not the curved path, because the curved-path distance grows the moment auto-steer
// starts correcting — using it as the trigger would make auto-steer switch itself off the instant it
// switched on.
function boundaryWallAhead(pose, trailBoundHalf) {
  const cosT = Math.cos(pose.theta), sinT = Math.sin(pose.theta);
  const axisDistance = (axis, coord, dirComp) => {
    if (Math.abs(dirComp) < 1e-6) return { axis, distance: Infinity }; // heading is parallel to this axis — that wall never gets closer
    const axisRemaining = dirComp > 0 ? trailBoundHalf - coord : coord + trailBoundHalf;
    return { axis, distance: Math.max(0, axisRemaining) / Math.abs(dirComp) }; // metres of axis travel left -> metres of path at this heading
  };
  const x = axisDistance("x", pose.x, cosT);
  const y = axisDistance("y", pose.y, sinT);
  return x.distance <= y.distance ? x : y;
}

function boundaryPathDistance(pose, geom, trailBoundHalf) {
  if (!geom || geom.isStraight) {
    return boundaryWallAhead(pose, trailBoundHalf).distance;
  }

  const R = geom.R;
  const theta0 = pose.theta;
  const Cx = pose.x - R * Math.sin(theta0);
  const Cy = pose.y + R * Math.cos(theta0);
  const period = 2 * Math.PI * Math.abs(R); // arc-length of one full lap around the turn circle

  // Smallest non-negative `s` (mod one lap) that reaches world-frame heading `theta`.
  const sFor = (theta) => {
    const s = (theta - theta0) * R;
    return ((s % period) + period) % period;
  };

  const candidates = [];
  // x(s) = Cx + R·sin(theta(s)) = V  =>  sin(theta) = (V - Cx) / R  (two branches: asin and π-asin)
  for (const V of [trailBoundHalf, -trailBoundHalf]) {
    const k = (V - Cx) / R;
    if (Math.abs(k) <= 1) {
      const base = Math.asin(k);
      candidates.push(sFor(base), sFor(Math.PI - base));
    }
  }
  // y(s) = Cy - R·cos(theta(s)) = V  =>  cos(theta) = (Cy - V) / R  (two branches: ±acos)
  for (const V of [trailBoundHalf, -trailBoundHalf]) {
    const k = (Cy - V) / R;
    if (Math.abs(k) <= 1) {
      const base = Math.acos(k);
      candidates.push(sFor(base), sFor(-base));
    }
  }

  const valid = candidates.filter(Number.isFinite);
  return valid.length ? Math.min(...valid) : Infinity;
}

// Generalizes boundaryPathDistance from the drive-axle reference point to any chassis-fixed point:
// path-distance remaining, along the curved arc that point actually sweeps (concentric with the
// same turn centre as `pose`, just at that point's own radius/phase — a rigid attachment rotates
// together, so every point on the chassis shares the reference point's angular rate), before its
// world position first leaves the boundary square. boundaryPathDistance is this with chassisPoint
// = {x:0,y:0}. Used by cornersPathDistance below to track the actual body corners, not just the
// pivot — see the "boundary speed governor" comment above for why that distinction matters.
// Verified against brute-force forward simulation to sub-3cm error across thousands of random
// pose/radius/point/boundary combinations.
function sweptPointPathDistance(pose, R, chassisPoint, trailBoundHalf) {
  if (R == null) {
    const world = poseTransform(chassisPoint, pose);
    const cosT = Math.cos(pose.theta), sinT = Math.sin(pose.theta);
    const axisDistance = (coord, dirComp) => {
      if (Math.abs(dirComp) < 1e-9) return Infinity;
      const rem = dirComp > 0 ? trailBoundHalf - coord : coord + trailBoundHalf;
      return Math.max(0, rem) / Math.abs(dirComp);
    };
    return Math.min(axisDistance(world.x, cosT), axisDistance(world.y, sinT));
  }

  const theta0 = pose.theta;
  const Cx = pose.x - R * Math.sin(theta0);
  const Cy = pose.y + R * Math.cos(theta0);
  const world0 = poseTransform(chassisPoint, pose);
  const radiusP = Math.hypot(world0.x - Cx, world0.y - Cy);
  const psi0 = Math.atan2(world0.y - Cy, world0.x - Cx);
  const period = 2 * Math.PI * Math.abs(R);
  const sFor = (psi) => {
    const s = (psi - psi0) * R;
    return ((s % period) + period) % period;
  };

  const candidates = [];
  // x(s) = Cx + radiusP·cos(psi(s)) = V  =>  cos(psi) = (V-Cx)/radiusP  (two branches: ±acos)
  for (const V of [trailBoundHalf, -trailBoundHalf]) {
    const k = (V - Cx) / radiusP;
    if (Math.abs(k) <= 1) {
      const base = Math.acos(k);
      candidates.push(sFor(base), sFor(-base));
    }
  }
  // y(s) = Cy + radiusP·sin(psi(s)) = V  =>  sin(psi) = (V-Cy)/radiusP  (two branches: asin, π-asin)
  for (const V of [trailBoundHalf, -trailBoundHalf]) {
    const k = (V - Cy) / radiusP;
    if (Math.abs(k) <= 1) {
      const base = Math.asin(k);
      candidates.push(sFor(base), sFor(Math.PI - base));
    }
  }

  const valid = candidates.filter(Number.isFinite);
  return valid.length ? Math.min(...valid) : Infinity;
}

// The governor's actual safety metric: the soonest any of the four body corners (FL/FR/RL/RR)
// leaves the boundary square along the bus's current curved path — see the "boundary speed
// governor" comment above for why the reference point alone understates this mid-turn.
function cornersPathDistance(pose, geom, trailBoundHalf) {
  let min = Infinity;
  for (const key of ["FL", "FR", "RL", "RR"]) {
    const d = sweptPointPathDistance(pose, geom.R, geom.bodyCorners[key], trailBoundHalf);
    if (d < min) min = d;
  }
  return min;
}

// True if every body corner at `pose` is outside the trailBoundHalf square — the bus has fully left
// the mapped area, not just overhung one corner of it mid-turn (which is tolerated: only a complete
// exit triggers the drive loop's auto-cancel-and-stop, see its own comment at the call site). Trail
// mode no longer clamps the bus's position to stay inside the boundary at all — see the "Fence
// Autopilot" comment above for why that hard invariant was replaced with this softer response.
function allBodyCornersOutside(pose, bodyCorners, trailBoundHalf) {
  for (const key of ["FL", "FR", "RL", "RR"]) {
    const p = poseTransform(bodyCorners[key], pose);
    if (Math.abs(p.x) <= trailBoundHalf && Math.abs(p.y) <= trailBoundHalf) return false;
  }
  return true;
}

// Maximum speed (km/h) the governor allows at the given remaining path-distance to the boundary.
// `pathDistance` should already be the physical extremity's own distance (see cornersPathDistance)
// — no separate frontOverhang term here any more, the corner points already are the bumper/tail.
function boundaryGovernorCapKmh(pathDistance) {
  if (!Number.isFinite(pathDistance)) return Infinity;
  const d = Math.max(0, pathDistance - BOUNDARY_GOVERNOR_EXTRA_MARGIN);
  return Math.sqrt(2 * BRAKE_DECEL_INITIAL * d) * 3.6; // m/s -> km/h
}

// Maximum speed (km/h) a turn of radius R can be taken at without exceeding MAX_LATERAL_ACCEL. This
// governor only cares about the boundary, so it never otherwise limits how fast the bus corners —
// fine for the wide, gentle radii a driver picks by hand, but Fence Autopilot's "turn" phase (below)
// deliberately commands MAX_LOCK_DEG, a radius tight enough (a few metres) that nothing else would
// stop the bus taking it at highway speed, which a real bus pulling well over 1g simply can't do.
// Used as the "turn" phase's own speed cap in the drive loop, in place of the wall-distance governor
// (which the approach phase already brought speed down for, via approachSpeedCapKmh, before the turn
// ever engaged).
const MAX_LATERAL_ACCEL = 2.0; // m/s^2 — firm but plausible for a city bus taking its tightest lock
function corneringSpeedCapKmh(R) {
  if (R == null || !Number.isFinite(R)) return Infinity;
  return Math.sqrt(MAX_LATERAL_ACCEL * Math.abs(R)) * 3.6;
}

// ---------- boundary auto-steer ("Fence Autopilot") ----------
// Models how a real driver — or an ag-guidance auto-steer system reacquiring its line after a
// headland turn — actually handles running up on a boundary, in three phases (tracked in the
// component body by fenceAutopilotPhaseRef, one of null / "turn" / "track"):
//
//   1. Approach (phase null): the speed governor below decelerates the bus at BRAKE_DECEL_INITIAL,
//      timed to arrive at TURN_CRAWL_SPEED_KMH exactly at the point a full-lock turn still clears the
//      wall by AUTO_STEER_OVERHANG_CLEARANCE_M (see approachSpeedCapKmh/reflectionClearanceM) — a
//      controlled crawl, not a scramble, by the time the turn actually starts.
//   2. Turn (phase "turn"): the wheel winds to MAX_LOCK_DEG at its normal rate (see
//      steerRampRate/LOCK_TO_LOCK_SECONDS — no special faster "quick hands" rate; the realism is in
//      *committing early enough*, at a *controlled speed*, for the normal rate to be plenty) and
//      holds it there — but only for up to AUTO_STEER_MAX_TURN_SWEEP_DEG of the full mirror-reflected
//      turn (reflectedHeading), handing off within AUTO_STEER_ROLLOUT_MARGIN_DEG of *that* rather than
//      the full angle. Holding the tightest available radius is already the shortest path for whatever
//      angle it covers, so a full 180°-capable reflection held at full lock the *entire* way there is a
//      needlessly long, looping manoeuvre — capping how much of it "turn" itself is responsible for,
//      and letting phase 3 ease smoothly through the rest at whatever gentler curvature it needs, is
//      what actually shortens it: turn hard for as little of the angle as safely possible, then roll
//      out tangential to the line the same way a driver would — undershooting their intended line and
//      easing onto it, not crossing it and correcting back — rather than holding the wheel over for
//      the whole arc.
//   3. Track (phase "track"): pure-pursuit tracking of the reflected centreline (fenceLineRef) —
//      anchored where the pre-turn heading would have crossed the wall, running in the post-turn
//      direction, the same way an AB-line guidance system's line survives a headland turn. This runs
//      indefinitely: the same approach governor keeps watching from here too, so when the line in
//      turn approaches another wall, phase 1 fires again off *that* heading — bounce, line, bounce,
//      line, chained for as long as trail mode stays on and nobody takes the wheel back.
//
// Corners (two walls close together) don't need special-casing: the engage check reuses
// reflectionClearanceM, which checks the swept corners against *all four* walls, not just the one
// being turned away from, so it won't trigger a turn early if the *far* wall of a corner would be
// clipped mid-turn — and whatever wall is left once that turn completes and the line picks up gets
// its own, independently-verified cycle when its own turn comes.
//
// Trail-mode only, same as the governor — the boundary is a trail-mode-only concept.
//
// The boundary itself is advisory, not a wall the physics enforces: the drive loop no longer clamps
// position to stay inside it (see allBodyCornersOutside's own comment) — a bad prediction, a shallow
// grazing reflection, or a corner tighter than the bus can turn out of can all still genuinely drive
// it past an edge, and that's allowed to happen. What the drive loop does instead is watch for the
// bus having left *entirely* (every body corner outside, not just one mid-turn overhang) and, on that
// transition, force-cancel whatever phase was running and auto-brake to a stop — see the drive loop's
// own comment at the pose-integration step.
//
// The whole system (governor braking and turn/track steering both) also has an explicit master
// on/off, fenceAutopilotEnabledRef — on by default, off after the driver hits 'C' ("Cancel
// Autosteer", interrupts even "turn") until 'R' re-arms it. Distinct from cancelFenceAutopilot's
// existing implicit cancel-on-steering-input (which only ever pauses the *current* manoeuvre and
// self re-arms after MANUAL_STEER_QUIET_MS): 'C' is a deliberate, sticky kill switch.
const TURN_CRAWL_SPEED_KMH = 10;

// Maximum speed (km/h) allowed `distance` metres out from a point the bus needs to be doing
// `targetKmh` at, decelerating at BRAKE_DECEL_INITIAL — gliding to exactly `targetKmh` right at that
// point rather than braking to a dead stop. boundaryGovernorCapKmh above is this same formula's
// targetKmh=0 case, kept separate since it's still used on its own as a hard backstop (see the
// governor's own comment in the drive loop).
function approachSpeedCapKmh(distance, targetKmh) {
  if (!Number.isFinite(distance)) return Infinity;
  const vf = targetKmh / 3.6;
  const d = Math.max(0, distance);
  return Math.sqrt(vf * vf + 2 * BRAKE_DECEL_INITIAL * d) * 3.6;
}

// A driver (or this system) grabbing the wheel mid-manoeuvre should get it, not fight whatever's
// currently commanding the wheel — see cancelFenceAutopilot's own comment. MANUAL_STEER_QUIET_MS is
// how long afterwards Fence Autopilot stays off before it's allowed to re-arm — long enough to cover
// a natural burst of key taps or a slider drag as "still driving," short enough that letting go for a
// moment hands it straight back if a wall is still closing in.
const MANUAL_STEER_QUIET_MS = 800;

// The target heading, frozen the instant a turn engages, is a mirror reflection of the current
// heading about the wall's normal — the same "angle of incidence equals angle of reflection" a ball
// takes off a cushion: hitting a wall square-on turns the bus around to head straight back out;
// clipping it at a shallow angle only nudges the heading enough to run parallel and clear it.
function reflectedHeading(theta, axis) {
  return axis === "x" ? Math.PI - theta : -theta; // vertical wall flips the x-component of heading, horizontal flips y
}

// World position of a chassis-fixed point after sweeping arc-length `s` (signed; its sign, together
// with R's, sets the turn direction) around the turn centre implied by `pose`/`R` — the same
// centre/radius-of-that-point/phase construction sweptPointPathDistance uses to *solve for* a
// crossing distance, reused here to instead *evaluate* position at a chosen distance. Rigid
// attachment means every chassis point shares the reference point's angular rate, just at its own
// radius and starting phase about that shared centre.
function chassisPointWorldAtArc(pose, R, chassisPoint, s) {
  const theta0 = pose.theta;
  const Cx = pose.x - R * Math.sin(theta0), Cy = pose.y + R * Math.cos(theta0);
  const world0 = poseTransform(chassisPoint, pose);
  const radiusP = Math.hypot(world0.x - Cx, world0.y - Cy);
  const psi0 = Math.atan2(world0.y - Cy, world0.x - Cx);
  const psi = psi0 + s / R;
  return { x: Cx + radiusP * Math.cos(psi), y: Cy + radiusP * Math.sin(psi) };
}

// The closest any body corner comes to *any* wall over the course of a full-lock (constant-radius)
// reflection from `pose`'s current heading to `targetTheta` — not cornersPathDistance's "how far
// until a corner leaves the square, circling indefinitely if it has to," which at MAX_LOCK_DEG's
// few-metre radius against a boundary hundreds of metres across only ever reports a lap-counting
// answer, not a useful one, for anything not already on top of the wall. What the engage check (in
// the drive loop below) actually needs is "if this turn happened right now, how close does it cut
// it" — a property of the *bounded* arc from here to the target heading, not of the full circle.
// Sampling `samples` points along it (a plan-view demonstration sim's standard of "reasonable," not a
// certified one — see AUTO_STEER_OVERHANG_CLEARANCE_M's own comment) and taking the closest any
// corner gets to any of the four walls at each is far simpler than solving the bounded-arc extremum
// in closed form, and accurate enough that raising `samples` past the low dozens doesn't move it.
// Turn radius for a full-lock steer command in the given direction — shared by reflectionClearanceM's
// full-lock arc sampling and the "turn" phase's own speed governor (below), which needs the same
// eventual radius rather than the live one while the wheel is still winding up to it — see that call
// site's own comment for why.
function fullLockTurnRadiusM(dirSign, Lfd) {
  return Lfd / Math.tan(toRad(-dirSign * MAX_LOCK_DEG));
}

function reflectionClearanceM(pose, targetTheta, bodyCorners, Lfd, dirSign, trailBoundHalf, samples = 24) {
  const R = fullLockTurnRadiusM(dirSign, Lfd);
  const sEnd = R * wrapAngle(targetTheta - pose.theta);
  let minClearance = Infinity;
  for (let i = 0; i <= samples; i++) {
    const s = (sEnd * i) / samples;
    for (const key of ["FL", "FR", "RL", "RR"]) {
      const p = chassisPointWorldAtArc(pose, R, bodyCorners[key], s);
      const clearance = Math.min(trailBoundHalf - p.x, trailBoundHalf + p.x, trailBoundHalf - p.y, trailBoundHalf + p.y);
      if (clearance < minClearance) minClearance = clearance;
    }
  }
  return minClearance;
}

// The target clearance the engage check (below) times a full-lock turn to leave — see the "boundary
// auto-steer" comment above for why this is a target, not merely a floor: the point is to graze this
// close, not to stay comfortably clear of it. This is a plan-view training sim, not a certified
// safety system — a demonstration margin close to what a real driver would actually cut a tag-axle
// bus's overhang to, not a guaranteed real-world clearance.
const AUTO_STEER_OVERHANG_CLEARANCE_M = 0.5;

// Extra path-length the bus covers while the steering actuator winds up from its current applied
// angle to MAX_LOCK_DEG, at the given speed. The engage check evaluates reflectionClearanceM as
// though the bus were *already* at full lock this instant, which isn't true the moment it engages —
// the wheel still has to physically wind there (see steerRampRate/steerTimeToAngle). Called with
// TURN_CRAWL_SPEED_KMH, not the bus's actual current speed: by the time the engage check's own
// clearance test can pass, the approach governor has already brought real speed down to that crawl
// (that's the entire point of aiming the deceleration at the turn point rather than the wall — see
// approachSpeedCapKmh), so the wind-up pad should reflect the speed the turn will actually happen at.
// Padding the target clearance by this distance means the engage-now decision accounts for that lag
// instead of assuming an instantaneous actuator, so the *actual* achieved clearance lands near
// AUTO_STEER_OVERHANG_CLEARANCE_M rather than something tighter.
function steerWindUpDistanceM(speedKmh, currentAbsAppliedDeg) {
  const v = speedKmh / 3.6;
  const windUpS = Math.max(0, steerTimeToAngle(MAX_LOCK_DEG) - steerTimeToAngle(currentAbsAppliedDeg));
  return v * windUpS;
}

// Which way a reflection turn needs the wheel to go to close the given heading error: errorDeg>0
// means theta needs to increase to reach the target; steerInput>0 -> deltaFdeg<0 -> theta decreases
// (see deltaFdeg's declaration above), so closing a positive error needs a negative steerInput —
// hence the sign flip. Used once, at engage, to freeze the turn direction for the phase's own
// duration (see autoSteerDirSignRef) rather than re-derived from the live error every frame — right
// at the moment the turn overshoots its target, the live error's sign flips, and a direction derived
// from it that same frame would be the wrong one for the turn that's already in progress.
function reflectionDirSign(errorDeg) {
  return -(Math.sign(errorDeg) || 1);
}

// How much of the full reflection "turn" phase commits to sweeping itself, at MAX_LOCK_DEG, before
// handing the remainder to "track" — capped well short of the full angle (which can be up to 180°,
// for a near-square-on hit) rather than holding full lock the entire way there. Holding the tightest
// available radius for a *given* sweep is already the shortest possible path for that sweep — there's
// no tighter radius to fall back on — so the only way to actually shorten "turn" itself is to shorten
// how much angle it's responsible for in the first place, and let "track" ease smoothly (and at
// whatever gentler curvature it needs, unhurried) through the rest — the same way a driver takes a
// wall at full lock only as long as they have to, then straightens out to meet their intended line
// tangentially rather than holding the wheel hard over the whole way.
//
// 90° isn't an arbitrary half-measure: for the reference point, forward progress along the original
// heading during a constant-radius turn is R·sin(φ) at sweep angle φ — which peaks (the closest that
// point ever gets to the wall being turned away from) at exactly φ=90° and *recedes* for any φ beyond
// it. So a full-lock sweep of at least 90° has already passed the reference point's own worst moment
// by the time "turn" hands off; the body corners' own peak (frontOverhang1/frontOverhang2's wider swing — see
// computeGeometry) sits close to the same angle, just not provably exact, hence the extra 10° here
// as a buffer rather than cutting off at exactly 90°. Reflections needing less than this sweep in the
// first place are unaffected — "turn" already finishes before ever reaching the cap.
const AUTO_STEER_MAX_TURN_SWEEP_DEG = 100;

// How close (degrees of remaining heading error to "turn"'s own target) is close enough to hand off
// to "track" — see the handoff's own comment in the drive loop for why this is an undershoot
// (stop short and let pursuit ease the rest in) rather than a crossing. Small relative to
// AUTO_STEER_MAX_TURN_SWEEP_DEG's own 10° buffer isn't required — this is a separate judgement call
// about how much "last bit of the angle" is comfortably pure pursuit's job rather than the held-lock
// commitment's — but is deliberately in the same ballpark.
const AUTO_STEER_ROLLOUT_MARGIN_DEG = 15;

// The world point where the bus's heading, extended straight ahead, first crosses the boundary — the
// anchor for the reflected centreline (fenceLineRef, in the component body). A mirror reflection is
// anchored at the point of reflection itself, not wherever the bus happened to be crawling when the
// turn actually started (which lags behind the wall by the crawl-speed wind-up pad above).
function boundaryCrossingPoint(pose, wall) {
  return { x: pose.x + wall.distance * Math.cos(pose.theta), y: pose.y + wall.distance * Math.sin(pose.theta) };
}

// How far ahead along the line to aim, for pursuitDeltaFDeg below — longer at speed (a short
// lookahead at speed chases the line too aggressively, the classic pure-pursuit "porpoising"
// oscillation) but never shorter than PURSUIT_MIN_LOOKAHEAD_M, since the turn hands off to tracking
// at a dead crawl (TURN_CRAWL_SPEED_KMH) where a purely speed-scaled distance would collapse to
// almost nothing right when the cross-track offset (the turn's own overshoot) is at its largest.
const PURSUIT_MIN_LOOKAHEAD_M = 10;
const PURSUIT_LOOKAHEAD_TIME_S = 1.5;

// Hysteresis band for "pursuit is fine-tuning noise, not steering" — see pursuitHoldStraightRef and
// the "track" phase's own comment at its use. ENTER is tight (a commanded correction under a fifth
// of a degree, cross-track already well inside FENCE_CONVERGED_CROSS_TRACK_M); EXIT is deliberately
// much looser. A single shared threshold would let the residual correction hover exactly on the line
// and flip in and out of the deadband every frame — its own small bang-bang chatter, no better than
// the wiggle it was meant to fix. The gap between enter and exit is what a real driver's "close
// enough, stop fiddling" judgement provides for free: once satisfied, a small further drift doesn't
// immediately put them back on edge.
const PURSUIT_DEADBAND_ENTER_DEG = 0.2;
const PURSUIT_DEADBAND_ENTER_XT_M = 0.3;
const PURSUIT_DEADBAND_EXIT_DEG = 1.0;
const PURSUIT_DEADBAND_EXIT_XT_M = 0.6;

// Pure-pursuit steering angle (bicycle-model geometry-angle convention — deltaFdeg, not steerInput;
// see deltaFdeg's own declaration for the sign flip callers need) toward a point `lookaheadDist`
// ahead of the bus's own position along `line`, rather than the more textbook framing of a point
// `lookaheadDist` ahead of the closest point *on* the line — which, right after a hard turn hands off
// with a large lateral offset, has the bus aiming from off to the side of where it actually is, and
// the lookahead point can swing sharply as that closest-point projection moves. Projecting forward
// from the bus's own along-line coordinate instead is simpler than the textbook circle-intersection
// solve (which also needs special-casing whenever the bus is already more than lookaheadDist off the
// line) and just as accurate once within a wheelbase or two of the line — true almost immediately
// after a reflection, whose overshoot is bounded by the turn radius.
function pursuitDeltaFDeg(pose, line, Lfd, lookaheadDist) {
  const alongPose = (pose.x - line.anchor.x) * Math.cos(line.theta) + (pose.y - line.anchor.y) * Math.sin(line.theta);
  const targetAlong = alongPose + lookaheadDist;
  const target = { x: line.anchor.x + targetAlong * Math.cos(line.theta), y: line.anchor.y + targetAlong * Math.sin(line.theta) };
  const dx = target.x - pose.x, dy = target.y - pose.y;
  const localX = dx * Math.cos(pose.theta) + dy * Math.sin(pose.theta);
  const localY = -dx * Math.sin(pose.theta) + dy * Math.cos(pose.theta);
  const alpha = Math.atan2(localY, localX);
  const curvature = (2 * Math.sin(alpha)) / lookaheadDist;
  return toDeg(Math.atan(Lfd * curvature));
}

// Perpendicular distance from `pose` to `line` — how far off the reflected centreline the bus
// currently is, independent of how far *along* it or which way it's currently facing. Used both to
// decide when "track" has actually converged (see FENCE_CONVERGED_CROSS_TRACK_M) and, in the map
// render, to know how long the frozen target marker and grey construction lines stay on screen.
function crossTrackDistanceM(pose, line) {
  const dx = pose.x - line.anchor.x, dy = pose.y - line.anchor.y;
  return Math.abs(-dx * Math.sin(line.theta) + dy * Math.cos(line.theta));
}

// How close (metres, perpendicular) the bus has to sit to the reflected centreline before "track" is
// considered converged — see crossTrackDistanceM's own comment for what this gates. A plan-view
// demonstration margin, the same standard of "reasonable" as AUTO_STEER_OVERHANG_CLEARANCE_M, not a
// certified tolerance.
const FENCE_CONVERGED_CROSS_TRACK_M = 1.0;

// Where `line` (an anchor+theta reflection line, forward direction only) next crosses the recording
// boundary — the "opposite target" a reflected line is actually leading to, and the far end of the
// bounded segment the map render draws for it (see the target-cross block below). Reuses
// boundaryWallAhead/boundaryCrossingPoint by treating the line's anchor+theta as a one-off pose;
// null if that heading happens to run parallel to both boundary axes (never happens in practice once
// a wall was actually reflected off of, but boundaryWallAhead itself can return Infinity).
function lineBoundaryCrossing(line, trailBoundHalf) {
  const wall = boundaryWallAhead({ x: line.anchor.x, y: line.anchor.y, theta: line.theta }, trailBoundHalf);
  return Number.isFinite(wall.distance) ? boundaryCrossingPoint({ x: line.anchor.x, y: line.anchor.y, theta: line.theta }, wall) : null;
}

const AUTO_STEER_STALL_SPEED_KMH = 0.5; // effectively stopped, not just slow
// How long a genuine stall (governor pinning speed near AUTO_STEER_STALL_SPEED_KMH, not just a slow
// approach) is tolerated before giving up rather than continuing to hold the wheel over — checked in
// both "turn" (a true two-wall corner jam pins speed, and therefore omega, and therefore pose, at 0
// no matter how hard the wheel is turned) and "track" (pure pursuit has no idea the boundary exists,
// so nothing stops the reflected line itself running back toward a wall and pinning speed there
// instead). Past this point waiting longer can't help either way.
const AUTO_STEER_STALL_GIVEUP_MS = 2000;

// How long the bus must sit at 0 speed before the handbrake sound fires (see the handbrake effect
// in the component body).
const HANDBRAKE_ENGAGE_DELAY_MS = 1000;
// The speed the "Drive the turn" button ramps up to (via the same throttle physics as holding ↑,
// see driveToTargetRef) — a quick, one-click way to get the bus rolling at a sensible pace to see
// the current turn, without having to hold the throttle key down yourself.
const DRIVE_THE_TURN_TARGET_KMH = 10;

// ---------- driver sound effects ----------
// These audio files aren't part of the repo — drop your own recordings into `public/sounds/`
// (created alongside this file) using these exact names, any browser-supported format (MP3 is the
// recommended default: small, universally supported for short SFX like these). Until real files
// are present these are just harmless no-ops: a 404 makes play() reject, which is caught and
// swallowed below rather than surfacing an error.
// Prefixed with Vite's BASE_URL rather than a bare "/sounds/..." — this app is deployed under a
// subpath (vite.config.js sets base to "/TagSim/" on GitHub Actions), and a leading-slash path
// resolves against the domain root regardless of that subpath, 404ing there even though the exact
// same code works fine in local dev (base "/"). BASE_URL already ends in "/", hence no leading
// slash on "sounds/...".
const SOUND_HORN = import.meta.env.BASE_URL + "sounds/horn.mp3";
const SOUND_HANDBRAKE_ON = import.meta.env.BASE_URL + "sounds/handbrake-on.mp3";
const SOUND_HANDBRAKE_RELEASE = import.meta.env.BASE_URL + "sounds/handbrake-release.mp3";

function playSound(url) {
  const audio = new Audio(url);
  audio.play().catch(() => {});
  return audio;
}
const COL = {
  bg: "#0b1c30", panel: "#0e2338", panelAlt: "#0a1a2c",
  grid: "rgba(200,225,245,0.05)", gridMajor: "rgba(200,225,245,0.10)",
  outline: "#eef6fb", outlineFill: "rgba(245,249,252,0.6)", busOutline: "#1f7fd8", // busOutline: the bus body edge only (outline is shared by guides/markers)
  front: "#ffb937", drive: "#8fa9bd", tag: "#ff7a56",
  pathOuter: "#7fd1e0", pathInner: "#ff7a56", dim: "#9fc3db",
  tailSwing: "#ffd166",
  w3: "#c9f24a", w6: "#b18aff",
  trail: "#4fd1c5",
  bodyTrail: "#8ef2b0",
  // Over a site plan (light aerial/drawing background) the near-transparent body and pale green
  // trail above vanish, so the bus goes near-solid navy and the body swept area chocolate brown —
  // at 0.7 opacity it reads as a solid tinted band over grey asphalt, white markings and greenery.
  mapBusFill: "rgba(245,249,252,0.65)",
  mapBodyTrail: "#7b3f00", // chocolate brown, drawn at 0.7 group opacity
  wheelTrail: "#3d434a", // swept wheel-pair bands (wheels 1-2 and 3-6), one colour for both — dark asphalt grey
  // Trail wheel lines: one grey per axle, lighter and darker shades of the swept-band grey above.
  wheelTrailFront: "#aab3bd", // wheels 1-2
  wheelTrailRear: "#6f7984", // wheels 3 and 6
  headingArrow: "rgba(200,225,245,0.22)", // forward-heading arrow — the grid-line colour (gridMajor), a bit lighter
  text: "#eaf2f8", textDim: "#7d99b0", amber: "#ffb937",
  alert: "#ff4d4d",
  newTarget: "#4ade80",
  constructionGrey: "#8fa0ae",
};

function Slider({ label, unit, value, min, max, step, onChange, accent = COL.amber }) {
  return (
    <div style={{ marginBottom: 6 }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 2 }}>
        <span style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 15, letterSpacing: 0.5, color: COL.textDim, textTransform: "uppercase", flex: "1 1 auto", minWidth: 0 }}>{label}</span>
        {/* Fixed-width, flex-shrink:0 so a wider/narrower formatted number (more digits, a minus
            sign) never reflows how the label above wraps — see the matching note on SteppedSlider. */}
        <span style={{ fontFamily: "'Space Mono', monospace", fontSize: 15, color: COL.text, flexShrink: 0, minWidth: "5ch", textAlign: "right" }}>{value.toFixed(step < 1 ? 2 : 0)}{unit}</span>
      </div>
      <input
        type="range" min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        style={{ width: "100%", accentColor: accent, height: 4 }}
      />
    </div>
  );
}

function SteppedSlider({ label, unit, value, steps, onChange, accent = COL.amber, large = false }) {
  const index = closestSteerIndex(value);
  return (
    <div style={{ marginBottom: 6 }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 2 }}>
        <span style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 15, letterSpacing: 0.5, color: COL.textDim, textTransform: "uppercase", flex: "1 1 auto", minWidth: 0 }}>{label}</span>
        {/* Always 1 decimal (every STEER_STEPS value is a multiple of 0.5, so 1 decimal is exact,
            never a rounding artefact) — fixed decimal count plus a fixed-width, flex-shrink:0 box
            keeps this number's width stable as it changes, so it never reflows how the label above
            wraps (was visibly jittering the panel height while steering, since "11.50°" vs "0°" used
            to wrap the long label text differently). */}
        <span style={{ fontFamily: "'Space Mono', monospace", fontSize: 15, color: COL.text, flexShrink: 0, minWidth: "5.5ch", textAlign: "right" }}>{value.toFixed(1)}{unit}</span>
      </div>
      <input
        type="range" min={0} max={steps.length - 1} step={1} value={index}
        onChange={(e) => onChange(steps[parseInt(e.target.value, 10)])}
        className={large ? "slider-thumb-lg" : undefined}
        style={{ width: "100%", accentColor: accent, height: 4 }}
      />
    </div>
  );
}

// Rotates to visualise the steering wheel angle, through the same progressive (non-constant)
// ratio as the rate limit above — quick near full lock, slow/precise near centre — rather than a
// flat multiplier. STEERING_WHEEL_RATIO is kept as the *average* ratio across the full sweep
// (~4 turns lock-to-lock, i.e. 1440° of wheel rotation over 100° of road-wheel angle = 14.4:1),
// used only to derive the assumed constant physical hand-turning speed.
const STEERING_WHEEL_RATIO = 14.4;
const STEER_HAND_SPEED = (STEERING_WHEEL_RATIO * MAX_LOCK_DEG * 2) / LOCK_TO_LOCK_SECONDS; // deg/s, physical wheel
// Shift+←/→ (see the key-handling effect below) nudges by approximately a quarter physical turn
// of the wheel — 90° of hand rotation — a coarser, quicker alternative to the fine 0.5°
// STEER_STEPS nudge, for winding on a chunk of lock fast. 5°, not 90/STEERING_WHEEL_RATIO=6.25°:
// STEERING_WHEEL_RATIO is only the *average* ratio across the full sweep — the rack is
// deliberately geared slower than that near dead-centre (see steerRampRate above), which is
// exactly where this key is mostly used, so 6.25° overshoots a real quarter turn there. 5° is a
// closer approximation for that near-centre case, and — same reasoning as before — a whole degree
// keeps it an exact STEER_STEPS multiple, so left/right nudges stay symmetric with no
// closestSteerIndex() tie to break.
const QUARTER_TURN_STEER_DEG = 5;

// Keys that count as "manual driving input" for exiting ML Autopilot (see exitMlAutopilot) —
// steering, throttle, and brake, but not view-mode keys or the horn.
const DRIVING_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "End"]);

function wheelRotationDeg(roadAngleDeg) {
  const sign = roadAngleDeg < 0 ? -1 : 1;
  return sign * STEER_HAND_SPEED * steerTimeToAngle(roadAngleDeg);
}

// Inverse of wheelRotationDeg: physical steering-wheel rotation -> road-wheel angle, through the
// same progressive rack. Solves w = HAND·ln(rate(a)/MIN)/K for a, clamped to full lock.
function roadAngleForWheelRotation(wheelDeg) {
  const sign = wheelDeg < 0 ? -1 : 1;
  const a = (STEER_MIN_RATE * (Math.exp((Math.abs(wheelDeg) * STEER_RATE_K) / STEER_HAND_SPEED) - 1)) / STEER_RATE_K;
  return sign * Math.min(MAX_LOCK_DEG, a);
}
// The sim's own steering wheel turns ±this many degrees lock-to-lock-half (720° for the default
// 14.4:1 average ratio, i.e. 4 turns lock-to-lock).
const SIM_WHEEL_HALF_RANGE_DEG = wheelRotationDeg(MAX_LOCK_DEG);

// ---------- analog wheel/pedal input (see src/wheelInput.js) ----------
// A physical wheel's calibrated full range (its own lock stops, as set in the wheel's driver
// software, e.g. Moza Pit House) is mapped onto the sim wheel's full range — so full physical lock
// is always full road-wheel lock whatever rotation the device is set to, and setting the device to
// 4 turns (1440°) makes the physical and on-screen wheels match 1:1.
//
// The wheel only takes over steering once it has actually moved WHEEL_TAKEOVER_NORM (of its half
// range — ~7° of rotation at 1440°) from where it sat when it last lost control, so a resting wheel
// doesn't fight the keyboard/slider/autopilots; last input wins. Taking over from a different
// angle first chases the wheel at the normal steerRampRate (no snap), then tracks it directly —
// with a real wheel the driver's hands are the rate limit, so the keyboard's ramp isn't applied
// on top.
const WHEEL_TAKEOVER_NORM = 0.01;
// Frame-to-frame wheel movement (normalised) that counts as "hands actively on the wheel" — keeps
// Fence Autopilot's manual-steer quiet period refreshed the same way repeated arrow-key nudges do.
const WHEEL_ACTIVE_NORM = 0.002;
// Pedal travel (0..1) past which a pedal counts as deliberate driver input — exits ML Autopilot and,
// for the throttle, overrides a Page Down auto-brake, same as ↑/↓ do.
const PEDAL_INPUT_THRESHOLD = 0.05;

function SteeringWheel({ angleDeg, size = 132 }) {
  return (
    <div style={{ display: "flex", justifyContent: "center", marginBottom: 4 }}>
      <img
        src={STEERING_WHEEL_IMG} alt=""
        width={size} height={size * (STEERING_WHEEL_VB_H / STEERING_WHEEL_VB_W)}
        style={{ display: "block", transform: `rotate(${wheelRotationDeg(angleDeg)}deg)` }}
      />
    </div>
  );
}

// Speed is driven entirely by the ↑/↓ keys and the "Drive the turn"/"Stop" button now (see the
// drive-loop physics) — there's nothing left for a control here to set, so this is a read-only
// dial gauge, not a slider. Sweeps 270° (a gap at the bottom, classic speedometer layout) with
// major ticks/labels every `step` km/h and a digital readout in that bottom gap.
function SpeedGauge({ label, unit, value, max, step = 10, accent = COL.amber }) {
  const cx = 100, cy = 100;
  const START_ANGLE = 135, SWEEP = 270; // degrees; 0deg = 3 o'clock, clockwise (SVG y-down convention)
  const polar = (r, angleDeg) => {
    const rad = toRad(angleDeg);
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  };
  const angleForValue = (v) => START_ANGLE + (Math.min(max, Math.max(0, v)) / max) * SWEEP;
  const arcPath = (r, a0, a1) => {
    const p0 = polar(r, a0), p1 = polar(r, a1);
    const largeArc = Math.abs(a1 - a0) > 180 ? 1 : 0;
    return `M ${p0.x} ${p0.y} A ${r} ${r} 0 ${largeArc} 1 ${p1.x} ${p1.y}`;
  };
  const ticks = [];
  for (let v = 0; v <= max; v += step) ticks.push(v);
  const needleAngle = angleForValue(value);
  const needleTip = polar(74, needleAngle);
  const needleTail = polar(14, needleAngle + 180);

  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: 130 }}>
      <span style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 14, letterSpacing: 0.5, color: COL.textDim, textTransform: "uppercase", textAlign: "center" }}>{label}</span>
      <svg viewBox="0 0 200 200" width={130} height={130}>
        <path d={arcPath(82, START_ANGLE, START_ANGLE + SWEEP)} fill="none" stroke="rgba(200,225,245,0.14)" strokeWidth="6" strokeLinecap="round" />
        <path d={arcPath(82, START_ANGLE, needleAngle)} fill="none" stroke={accent} strokeWidth="6" strokeLinecap="round" opacity="0.85" />
        {ticks.map((v) => {
          const a = angleForValue(v);
          const outer = polar(82, a), inner = polar(70, a), labelP = polar(56, a);
          return (
            <g key={v}>
              <line x1={outer.x} y1={outer.y} x2={inner.x} y2={inner.y} stroke={COL.text} strokeWidth="2" />
              <text x={labelP.x} y={labelP.y + 4} textAnchor="middle" fontFamily="'Space Mono',monospace" fontSize="11" fill={COL.textDim}>{v}</text>
            </g>
          );
        })}
        <line x1={needleTail.x} y1={needleTail.y} x2={needleTip.x} y2={needleTip.y} stroke={accent} strokeWidth="3" strokeLinecap="round" />
        <circle cx={cx} cy={cy} r="7" fill={accent} stroke={COL.panelAlt} strokeWidth="2" />
        <text x={cx} y="166" textAnchor="middle" fontFamily="'Space Mono',monospace" fontSize="22" fontWeight="700" fill={COL.text}>{Math.round(value)}</text>
        <text x={cx} y="183" textAnchor="middle" fontFamily="'Space Mono',monospace" fontSize="10" fill={COL.textDim}>{unit}</text>
      </svg>
    </div>
  );
}

function ReadCell({ label, value, accent }) {
  return (
    <div style={{ padding: "2px 6px", borderRight: `1px solid rgba(200,225,245,0.10)`, borderBottom: `1px solid rgba(200,225,245,0.10)` }}>
      <div style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 10, letterSpacing: 0.5, color: COL.textDim, textTransform: "uppercase" }}>{label}</div>
      <div style={{ fontFamily: "'Space Mono', monospace", fontSize: 14, color: accent || COL.text }}>{value}</div>
    </div>
  );
}

// Compact, border-less sibling of ReadCell — sized to sit under SpeedGauge's narrow (150px) column
// rather than in the wide radius-grid table.
function HeadingReadout({ label, value, accent }) {
  return (
    <div style={{ textAlign: "center" }}>
      <div style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 13, letterSpacing: 0.5, color: COL.textDim, textTransform: "uppercase" }}>{label}</div>
      <div style={{ fontFamily: "'Space Mono', monospace", fontSize: 16, color: accent || COL.text }}>{value}</div>
    </div>
  );
}

// ---------- main component ----------
export default function BusSteeringSimulator() {
  const [Lfd, setLfd] = useState(INITIAL_PRESET.dims.Lfd);
  const [Ldt, setLdt] = useState(INITIAL_PRESET.dims.Ldt);
  const [Fo, setFo] = useState(INITIAL_PRESET.dims.Fo);
  const [Ro, setRo] = useState(INITIAL_PRESET.dims.Ro);
  const [Wb, setWb] = useState(INITIAL_PRESET.dims.Wb);
  const [Tw, setTw] = useState(INITIAL_PRESET.dims.Tw);
  const [axleConfig, setAxleConfig] = useState(INITIAL_PRESET.axleConfig); // "tag" | "rigid"
  const [vehicleId, setVehicleId] = useState(INITIAL_PRESET.id); // preset id, or "custom" once a geometry slider moves
  const isRigid = axleConfig === "rigid";
  const vehiclePreset = VEHICLE_PRESETS.find((p) => p.id === vehicleId) || null;
  function selectVehicle(id) {
    const p = VEHICLE_PRESETS.find((x) => x.id === id);
    if (!p) return;
    setLfd(p.dims.Lfd); setLdt(p.dims.Ldt); setFo(p.dims.Fo); setRo(p.dims.Ro); setWb(p.dims.Wb); setTw(p.dims.Tw);
    setAxleConfig(p.axleConfig);
    setVehicleId(p.id);
    try { localStorage.setItem(VEHICLE_STORAGE_KEY, p.id); } catch (e) { /* storage unavailable — selection just isn't remembered */ }
  }
  // geometry-slider setters: any manual change makes the vehicle "Custom"
  const customDim = (setter) => (v) => { setter(v); setVehicleId("custom"); };
  // steerInput: positive = steer right (offside), negative = steer left (nearside) — reversed vs. the raw geometry angle.
  // This is the *target* the slider/arrow-keys/lock-buttons set; the actual applied angle
  // (appliedSteerInput) ramps toward it at a limited, progressive rate — see the "steering
  // rate limiting" effect below.
  const [steerInput, setSteerInput] = useState(0);
  const [appliedSteerInput, setAppliedSteerInput] = useState(0);
  const appliedSteerRef = useRef(0);
  const steerTargetRef = useRef(0);
  steerTargetRef.current = steerInput;
  const deltaFdeg = -appliedSteerInput;
  const [tagRatio, setTagRatio] = useState(1.0);
  const [lockoutOn, setLockoutOn] = useState(true);
  const [lockoutSpeed, setLockoutSpeed] = useState(25);
  const [speed, setSpeed] = useState(0);
  // "Driving" is just speed > 0 — not independent state. Speed itself is simulated by the drive
  // loop from the up/down arrow key state (see below); this is purely a derived display/UI flag,
  // e.g. for showing the floating Stop button.
  const animating = speed > 0;
  const [showGeom, setShowGeom] = useState(false);
  const [showDims, setShowDims] = useState(false);
  const [showLookAhead, setShowLookAhead] = useState(false); // trail-mode look-ahead wheel paths (see lookAheads)
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Collapsed by default so the always-visible column (radius grid, steering/throttle, bus photo)
  // fits within a single laptop screen height without scrolling — the keyboard shortcut list isn't
  // needed at a glance on a touchscreen, so it's tucked behind a tap like Advanced settings.
  const [driverControlsOpen, setDriverControlsOpen] = useState(false);
  const [viewMode, setViewMode] = useState("bus");

  // A single fixed test corner (see src/env.js/course.js) for the autopilot below and its "Course"
  // overlay — the exact same course + vehicle the headless ML env trains/scores against (DEFAULT_COURSE_OPTIONS),
  // so a human can see and drive the identical course the trained policy was trained on. Starts at
  // the origin, matching the bus's own reset/mount pose (see poseRef's initial value below).
  const policyEnv = useMemo(() => createEnv(DEFAULT_COURSE_OPTIONS), []);
  const course = policyEnv.course;
  const [showCourse, setShowCourse] = useState(false);

  // The policy trained by `npm run train` (src/trainRun.js), loaded as a static JSON blob rather
  // than re-training in the browser — trainedPolicyData.sizes must match createPolicy's default
  // architecture, since the weight layout in trainedPolicyData.params is only meaningful for the
  // exact [in,out] shapes it was trained with.
  const trainedPolicy = useMemo(() => createPolicy(trainedPolicyData.sizes), []);
  const trainedPolicyFn = useMemo(
    () => makePolicyFn(trainedPolicy, trainedPolicyData.params, trainedPolicyData.actionScale),
    [trainedPolicy]
  );

  // "manual" (keyboard/slider, as always) vs "ml" (ML Autopilot drives steering — see the effect
  // below). Mutually exclusive with the boundary "Fence Autopilot" further down (see its own
  // engage-gate comment) — only one thing gets to hold the wheel at a time. controlModeRef mirrors
  // controlMode for the imperative keyboard-handler/drive-loop effects, which either only run once
  // on mount or run continuously from mount, and so can't read the state value directly.
  const [controlMode, setControlMode] = useState("manual");
  const controlModeRef = useRef("manual");
  controlModeRef.current = controlMode;
  // Any manual driving input (steering, throttle/brake) drops straight back to manual control — an
  // autopilot that had to be explicitly switched off before you could touch the wheel would be a
  // worse interface than one that just gets out of the way the instant you do. Syncing steerInput to
  // the bus's actual current angle here (rather than leaving it at whatever it was before ML
  // Autopilot engaged) matters because it drives appliedSteerInput directly, never touching
  // steerInput itself (see the ML Autopilot effect's own comment) — without this, a relative nudge
  // (arrow keys) right after disengaging would jump from a stale pre-autopilot value instead of
  // continuing smoothly from wherever the bus actually is.
  function exitMlAutopilot() {
    if (controlModeRef.current === "ml") {
      setSteerInput(appliedSteerRef.current);
      setControlMode("manual");
    }
  }

  // Map sizing: the map wrapper's height is at least the side panel's own rendered height (so on a
  // small/short window the two columns still line up exactly, same as before), but grows past that
  // to use whatever extra vertical room the window actually has — the side panel's compact content
  // (added for small touchscreen laptops) is a floor, not a ceiling, on how tall the map itself gets
  // to be. mapWrapperWidth and sidePanelHeight are measured via ResizeObserver since the side panel's
  // height depends on its own content (the bus photo's aspect ratio, wrapped text, etc.), not just
  // viewport size; trailingHeight (the Advanced settings section + the wheel-numbering caption,
  // both full-width and *below* the map/side-panel row — see trailingRef below) is measured the same
  // way, since it can change size too (Advanced settings expanding). Available space for the row
  // itself is then whatever's left of the window after the header above and this trailing content
  // below — window resize (not ResizeObserver) covers the header, since nothing observed here
  // changes size for a reason we'd want to react to other than the window itself resizing.
  const sidePanelRef = useRef(null);
  const mapWrapperRef = useRef(null);
  const trailingRef = useRef(null); // wraps Advanced settings + the wheel-numbering caption below the row
  const [sidePanelHeight, setSidePanelHeight] = useState(0);
  const [mapWrapperWidth, setMapWrapperWidth] = useState(0);
  const [viewportAvailableHeight, setViewportAvailableHeight] = useState(0);
  useEffect(() => {
    const sideEl = sidePanelRef.current, mapEl = mapWrapperRef.current, trailingEl = trailingRef.current;
    if (!sideEl || !mapEl || !trailingEl) return;
    // getBoundingClientRect().top isn't affected by the map wrapper's own height (only by what's
    // above/beside it — the header and the row's own top padding), so reading it before applying a
    // height to the wrapper is safe, not circular. 24px of breathing room at the bottom of the
    // window, matching the page wrapper's own paddingBottom. Reads trailingEl.offsetHeight directly
    // from the DOM rather than through a piece of React state kept in sync by its own ResizeObserver
    // entry — state set in the same callback batch this reads from would still be one render behind
    // here, which was enough to let a stale (too-small) trailing height slip through once: that let
    // the map briefly overshoot, which pulled in a scrollbar, which squeezed the side panel narrower
    // (and so taller) before the correct trailing height ever got applied, permanently inflating the
    // "floor" below. Reading live off the DOM avoids the staleness outright rather than chasing every
    // way it could occur.
    function updateAvailableHeight() {
      setViewportAvailableHeight(Math.max(0, window.innerHeight - mapEl.getBoundingClientRect().top - trailingEl.offsetHeight - 32));
    }
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        // offsetHeight/offsetWidth (border-box) rather than entry.contentRect (content-box) — the
        // side panel has its own padding+border, and we want the map wrapper's *outer* box to line
        // up with the side panel's *outer* box, not its inner content area.
        if (entry.target === sideEl) setSidePanelHeight(sideEl.offsetHeight);
        else if (entry.target === mapEl) setMapWrapperWidth(mapEl.offsetWidth);
      }
      updateAvailableHeight(); // any of the three (side panel, map, trailing) changing can move this
    });
    ro.observe(sideEl);
    ro.observe(mapEl);
    ro.observe(trailingEl);
    updateAvailableHeight();
    window.addEventListener("resize", updateAvailableHeight);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", updateAvailableHeight);
    };
  }, []);
  // The height actually applied to the map wrapper — see the comment above.
  const mapHeight = sidePanelHeight > 0 ? Math.max(sidePanelHeight, viewportAvailableHeight) : 0;
  // Abstract viewBox size: height fixed at VB (every tuned scale constant assumes it), width scaled
  // to match the wrapper's actual on-screen aspect ratio so the square coordinate space always fills
  // its rectangle exactly, however wide or narrow (or tall) that rectangle ends up being — must use
  // the same height that's actually applied to the wrapper (mapHeight), not sidePanelHeight alone,
  // or the viewBox's aspect ratio stops matching the rendered box's and the map letterboxes instead
  // of filling the grown space.
  const vbSize = useMemo(() => {
    const w = mapHeight > 0 && mapWrapperWidth > 0 ? Math.round((VB * mapWrapperWidth) / mapHeight) : VB;
    return { w, h: VB, min: Math.min(w, VB) };
  }, [mapHeight, mapWrapperWidth]);

  // Mouse-wheel zoom on the map. Registered as a native listener (not React's onWheel) because
  // React attaches wheel handlers passively — calling preventDefault() from a JSX onWheel prop is a
  // no-op (and logs a warning) in modern React, and without it the page itself scrolls while the
  // user is trying to zoom the map.
  const [zoom, setZoom] = useState(DEFAULT_ZOOM); // default on load; Reset/zoom-pill/Leave-Trail-off all return to DEFAULT_ZOOM
  // Mouse-drag pan: a screen-space (viewBox units) offset added on top of the auto-framed view.
  // Zeroed by Reset and by turning Leave Trail off.
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [panning, setPanning] = useState(false);
  const panDragRef = useRef(null);
  function onMapPointerDown(e) {
    if (e.button !== 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    panDragRef.current = { px: e.clientX, py: e.clientY, k: r.width > 0 ? vbSize.w / r.width : 1 };
    e.currentTarget.setPointerCapture(e.pointerId);
    setPanning(true);
  }
  function onMapPointerMove(e) {
    const d = panDragRef.current;
    if (!d) return;
    const dx = (e.clientX - d.px) * d.k, dy = (e.clientY - d.py) * d.k;
    d.px = e.clientX; d.py = e.clientY;
    setPan((p) => ({ x: p.x + dx, y: p.y + dy }));
  }
  function onMapPointerUp() {
    panDragRef.current = null;
    setPanning(false);
  }
  useEffect(() => {
    const el = mapWrapperRef.current;
    if (!el) return;
    function onWheel(e) {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0015);
      setZoom((z) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z * factor)));
    }
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Trail display mode: paints the corridor the vehicle has actually driven, rather than just the
  // instantaneous turning circle. See docs/trail-display-mode.md for the design.
  const [trailMode, setTrailMode] = useState(false);
  // S/M/L trail-recording/boundary square half-extent (see TRAIL_SIZE_PRESETS), adjustable in
  // Advanced settings. Changing it doesn't retroactively affect an already-recorded trail — only
  // where the boundary itself is drawn and where the governor/auto-steer/sampling cutoff sits.
  const [trailBoundHalf, setTrailBoundHalf] = useState(TRAIL_BOUND_HALF_DEFAULT);
  const [trailVersion, setTrailVersion] = useState(0); // bumped to force a re-render as samples accumulate
  // Reset prompt: null | "boundary" (bus left the mapped area) | "slow" (trail is dragging the frame rate).
  const [resetPrompt, setResetPrompt] = useState(null);
  const slowDismissedRef = useRef(false); // "slow" prompt shown once per trail; re-armed by clearTrail
  const [trailPaused, setTrailPaused] = useState(false); // mirrors trailPausedRef, only for display
  // Mirrors boundaryLimitingRef, only for display — true whenever the boundary speed governor (see
  // boundaryGovernorCapKmh) is actively reducing speed this frame.
  const [boundaryLimiting, setBoundaryLimiting] = useState(false);
  // Mirrors fenceAutopilotPhaseRef, only for display — null, "turn", or "track"; see the "boundary
  // auto-steer" comment above for what each phase does.
  const [fenceAutopilotPhase, setFenceAutopilotPhase] = useState(null);
  // Mirrors fenceAutopilotEnabledRef, only for display — the master on/off for the whole Fence
  // Autopilot system (governor braking and turn/track steering both), on by default. 'C' turns it
  // off (and force-cancels any in-progress phase); 'R' turns it back on — see those keydown handlers.
  const [fenceAutopilotEnabled, setFenceAutopilotEnabled] = useState(FENCE_AUTOPILOT_FEATURE);
  // Once true, stays true for the rest of the session — lets the Desired Heading readout keep
  // showing the last computed target (dimmed) between engagements instead of "—", while still
  // reading "—" before the very first engagement, when fenceLineRef is still unset.
  const [autoSteerEverEngaged, setAutoSteerEverEngaged] = useState(false);
  const trailRef = useRef([]); // [{ poseX, poseY, theta, steer, newSegment }, ...] in world space
  const trailModeRef = useRef(trailMode);
  const trailBoundHalfRef = useRef(TRAIL_BOUND_HALF_DEFAULT); // live trailBoundHalf, for the drive loop — same reason LfdRef exists
  const trailPausedRef = useRef(false);
  const trailLastInBoundsPoseRef = useRef(null); // most recent in-bounds pose, to close the trail off on exit (see maybeSampleTrail)
  const trailCacheRef = useRef(null); // incremental trail geometry, see syncTrailCache
  const boundaryLimitingRef = useRef(false);
  const fenceAutopilotPhaseRef = useRef(null); // null | "turn" | "track" — see the "boundary auto-steer" comment above
  const fenceAutopilotEnabledRef = useRef(FENCE_AUTOPILOT_FEATURE); // live source of truth for fenceAutopilotEnabled (state above mirrors it for display) — gates both the governor and the engage check in the drive loop; see the C/R keydown handlers
  const fullyOutsideBoundaryRef = useRef(false); // edge-detector for "the bus has just fully left the mapped area" (all 4 body corners outside) — see the drive loop's own comment on why this fires once per crossing, not every frame spent outside
  const autoSteerStallSinceRef = useRef(null); // rAF timestamp (ms) the current stall started, or null — see AUTO_STEER_STALL_SPEED_KMH/AUTO_STEER_STALL_GIVEUP_MS
  const realizedSpeedKmhRef = useRef(0); // last frame's actually-integrated speed (arc length actually integrated / dt) — the stall check below watches this rather than the governor's commanded speed
  const autoSteerDirSignRef = useRef(1); // turn direction, frozen at engage — see reflectionDirSign's own comment
  const autoSteerTurnTargetThetaRef = useRef(0); // "turn" phase's own target — fenceLineRef.theta capped by AUTO_STEER_MAX_TURN_SWEEP_DEG, not the full reflection; "track" still pursues the real fenceLineRef.theta once handed off
  const fenceLineRef = useRef(null); // { anchor:{x,y}, theta } — the reflected centreline "track" phase pursues; see boundaryCrossingPoint. Only ever replaced by a new engagement, never nulled back out — the Desired Heading readout reads it unconditionally whenever autoSteerEverEngaged is true.
  const fencePrevLineRef = useRef(null); // fenceLineRef's value from *before* the current engagement overwrote it — the "track centreline" half of the reflection display (see the map render), null until a second engagement has happened
  const fenceTurnedOutRef = useRef(false); // latches true once the commanded lock starts decreasing after a "turn" — see fenceLastCommandedLockRef and the governor's own comment on why acceleration waits for this, not just for "track" phase to start
  const fenceLastCommandedLockRef = useRef(0); // |lock| commanded last frame during "turn"/"track", to detect that decrease
  const pursuitHoldStraightRef = useRef(false); // latches once pure pursuit's own residual correction and cross-track both drop inside PURSUIT_DEADBAND_ENTER_*, releases only once either clearly exceeds PURSUIT_DEADBAND_EXIT_* — see the "track" phase's own comment on why a hard single-threshold cutoff isn't enough here
  const manualSteerUntilRef = useRef(0); // rAF timestamp (ms) before which auto-steer won't (re-)engage — see MANUAL_STEER_QUIET_MS
  const prospectiveReflectionRef = useRef(null); // { wall, prospectiveTarget, dirSign, fullLockClearance }, recomputed every frame the governor runs (phase null/"track") — mirrored here purely so the map render can preview the not-yet-committed reflection line/target once braking starts, before "turn" freezes fenceLineRef itself

  // Called from every genuine user-facing steering control (arrow keys, the slider, the Lock/
  // Straight buttons) — see MANUAL_STEER_QUIET_MS. Mirrors exitMlAutopilot's role for the other
  // autopilot: get out of the driver's way the instant they touch the wheel themselves, rather than
  // making them switch this off first. A no-op during the "turn" phase itself — that's the one part
  // of the manoeuvre meant to run without the driver able to interrupt it (see the "boundary
  // auto-steer" comment above); "track" and idle both hand back normally. Syncing steerInput to the
  // bus's actual current angle here matters for exactly the same reason it does in exitMlAutopilot:
  // both active phases drive appliedSteerRef directly every frame and never call setSteerInput while
  // engaged, so `steerInput` state is stale here — without this, a relative nudge (arrow keys) right
  // after disengaging would jump from that stale value instead of continuing smoothly from wherever
  // the wheel actually is. Harmless for callers that immediately set an absolute steerInput value
  // anyway (the slider, the lock/straight buttons) — this just gets overwritten a moment later then.
  function cancelFenceAutopilot() {
    if (fenceAutopilotPhaseRef.current === "turn") return;
    forceCancelFenceAutopilot();
  }

  // Shared body behind cancelFenceAutopilot (which refuses to interrupt "turn" — see its own
  // comment) and the explicit 'C' "Cancel Autosteer" key / the full-boundary-exit auto-stop below,
  // both of which *do* need to interrupt "turn": a driver hitting a dedicated cancel key, or the bus
  // having already left the mapped area entirely, both call for handing the wheel back immediately
  // rather than letting a committed turn keep running.
  function forceCancelFenceAutopilot() {
    manualSteerUntilRef.current = performance.now() + MANUAL_STEER_QUIET_MS;
    if (fenceAutopilotPhaseRef.current != null) {
      fenceAutopilotPhaseRef.current = null;
      // fenceLineRef is deliberately left set — the Desired Heading readout keeps showing the last
      // computed line (dimmed) between engagements rather than needing a null check on every read.
      autoSteerStallSinceRef.current = null;
      setFenceAutopilotPhase(null);
      setSteerInput(appliedSteerRef.current);
    }
  }

  // Speed at the instant the boundary governor first starts capping it, so it can be restored (see
  // driveToTargetRef below) once the bus has cleared the wall and the cap releases — otherwise a bus
  // that isn't actively holding the throttle through the corner would just stay at the reduced speed.
  const preSlowdownSpeedRef = useRef(null);
  // Live Lfd, for reflectionClearanceM — that's called from the drive loop
  // below, an imperative useEffect with an empty dependency array (see its own comment), so it can't
  // read Lfd as live component state; it reads this ref instead, kept in sync every render alongside
  // geomRef/speedRef/trailModeRef just below.
  const LfdRef = useRef(7);
  const poseRef = useRef({ x: 0, y: 0, theta: 0 }); // live pose during the drive loop, source of truth for trail sampling

  const [pose, setPose] = useState({ x: 0, y: 0, theta: 0 });
  const rafRef = useRef(null);
  const lastTRef = useRef(null);
  const geomRef = useRef(null);
  const speedRef = useRef(speed);
  // Set just before a Load applies new vehicle dimensions, so the dimension-change effect below
  // (which normally resets pose/trail for a genuinely different bus) skips once and leaves the
  // just-loaded pose/trail in place instead of clobbering them.
  const skipResetRef = useRef(false);
  const fileInputRef = useRef(null);
  const mapImageInputRef = useRef(null);
  // Imported site plan (see loadSitePlan): { url, widthM, heightM, centerX, centerY,
  // startTheta } — a blob: URL for the image, its real-world size in metres, the world position of
  // the image's centre (0,0 unless a start marker moved it), and the heading the bus starts at (and
  // Recenter returns to). null when none is loaded. Not part of the Save/Load JSON — it's
  // re-imported from its own file each session, same as the bus reference photo isn't re-saved.
  const [mapImage, setMapImage] = useState(null);
  const mapImageUrlRef = useRef(null); // current blob: URL, revoked when replaced/cleared
  // Where Recenter and the vehicle-dimension reset put the bus: the origin, facing the site plan's
  // start heading if it has one.
  const homePose = () => ({ x: 0, y: 0, theta: mapImage ? mapImage.startTheta : 0 });

  // Driver controls: up/down arrow key state read imperatively by the drive loop each frame (see
  // below), rather than React state — these change many times a second while held and never need
  // to trigger a render themselves, only the derived speed does.
  const throttleHeldRef = useRef(false);
  const brakeHeldRef = useRef(false);
  const brakeHeldSinceRef = useRef(null); // performance.now() timestamp of the current brake press, for the progressive ramp
  // Page Down: brake to a full stop without having to hold the key down — set once on keydown, left
  // set across the keyup (unlike brakeHeldRef), and cleared once speed actually reaches 0 or an
  // accelerate input (↑ or Page Up) overrides it. Drives the exact same progressive brakeDecel ramp
  // as physically holding ↓ (see the drive loop below), just without needing continuous holding.
  const autoBrakeRef = useRef(false);
  const hornAudioRef = useRef(null);
  const handbrakeEngagedRef = useRef(false);
  // Set by the "Drive the turn" button: a one-shot target (km/h) the drive loop accelerates toward
  // using the same throttle physics as holding ↑, then clears once reached — a quick-start
  // convenience rather than a second, separate speed control. Braking cancels it outright.
  const driveToTargetRef = useRef(null);

  // Analog wheel/pedals (see src/wheelInput.js and WHEEL_TAKEOVER_NORM above). wheelConfigsRef holds
  // the Input Tester's saved mappings; reloaded live when the tester tab saves (`storage` event) or
  // a device connects, so recalibrating doesn't need a page refresh.
  const wheelConfigsRef = useRef({});
  const wheelOwnsSteerRef = useRef(false); // wheel currently drives the steering (last input wins)
  const wheelRejoiningRef = useRef(false); // just took over from a different angle; still chasing the wheel at steerRampRate
  const wheelAnchorRef = useRef(null); // normalised wheel position when it last lost (or never had) control — takeover needs movement away from here
  const wheelLastNormRef = useRef(null);
  const wheelLastWrittenTargetRef = useRef(null); // steerInput value the wheel itself last wrote — anything else means another control took over
  const [wheelStatus, setWheelStatus] = useState({ key: "none", text: null, mapped: false });
  const [wheelOwnsSteer, setWheelOwnsSteer] = useState(false);

  const geom = useMemo(
    () => computeGeometry({ Lfd, Ldt, Fo, Ro, Wb, Tw, axleConfig, deltaFdeg, tagRatio, lockoutOn, lockoutSpeed, speed }),
    [Lfd, Ldt, Fo, Ro, Wb, Tw, axleConfig, deltaFdeg, tagRatio, lockoutOn, lockoutSpeed, speed]
  );
  geomRef.current = geom;
  speedRef.current = speed;
  trailModeRef.current = trailMode;
  trailBoundHalfRef.current = trailBoundHalf;
  LfdRef.current = Lfd;

  function clearTrail() {
    slowDismissedRef.current = false;
    trailRef.current = [];
    trailPausedRef.current = false;
    setTrailPaused(false);
    setTrailVersion((v) => v + 1);
  }

  // Appends a trail sample for `nextPose` if trail mode is on, the bus has turned or travelled far
  // enough since the last sample (adaptive — see TRAIL_MAX_HEADING_STEP), and we're still within the capped recording area (see trailBoundHalfRef — the
  // S/M/L size selection in Advanced settings). Called from the drive loop below with a plain value
  // (never from inside a setState updater — this repo runs under StrictMode, which double-invokes
  // updater functions to catch impure ones, and this mutates a ref).
  function maybeSampleTrail(nextPose, g) {
    if (!trailModeRef.current) return;
    const half = trailBoundHalfRef.current;
    const wasPaused = trailPausedRef.current;
    const outOfBounds = Math.abs(nextPose.x) > half || Math.abs(nextPose.y) > half;
    const samples = trailRef.current;
    if (outOfBounds !== trailPausedRef.current) {
      trailPausedRef.current = outOfBounds;
      setTrailPaused(outOfBounds);
      // Leaving the mapped area: close the trail off at the last in-bounds pose, which with sparse
      // straight-line sampling could otherwise end up to TRAIL_MAX_SPACING short of the boundary.
      const lastIn = trailLastInBoundsPoseRef.current;
      const lastSample = samples[samples.length - 1];
      if (outOfBounds && lastIn && lastSample && !wasPaused && (lastIn.x !== lastSample.poseX || lastIn.y !== lastSample.poseY)) {
        samples.push({ poseX: lastIn.x, poseY: lastIn.y, theta: lastIn.theta, steer: g.deltaF, newSegment: false });
        setTrailVersion((v) => v + 1);
      }
    }
    if (outOfBounds) return;
    trailLastInBoundsPoseRef.current = nextPose;
    const last = samples[samples.length - 1];
    // The spacing/heading skip only makes sense against a genuinely adjacent previous sample — coming
    // back from a pause, `last` is wherever the bus left the mapped area, possibly nowhere near
    // `nextPose` (trail mode no longer clamps position to the boundary — see allBodyCornersOutside's
    // own comment — so a real excursion outside can cover any distance before returning). Recording
    // this one unconditionally, tagged newSegment, is what lets the render side start a fresh ribbon
    // here instead of drawing one long spurious edge straight across the map connecting the two.
    if (last && !wasPaused) {
      const dx = nextPose.x - last.poseX, dy = nextPose.y - last.poseY;
      const dTheta = Math.atan2(Math.sin(nextPose.theta - last.theta), Math.cos(nextPose.theta - last.theta));
      // Front wheels' direction change: heading change plus steer change. Samples from older saves
      // have no `steer`, so they only get the heading/distance rules.
      const dFront = dTheta + (typeof last.steer === "number" ? g.deltaF - last.steer : 0);
      if (dx * dx + dy * dy < TRAIL_MAX_SPACING_SQ && Math.abs(dTheta) < TRAIL_MAX_HEADING_STEP && Math.abs(dFront) < TRAIL_MAX_HEADING_STEP) return;
    }
    // Pose only — wheel tracks and the body swept area are both derived from it at render time
    // (see syncTrailCache), since every bus dimension change already clears the trail, so the
    // current geom is always the one that drove it. Bumping trailVersion every sample is cheap now
    // that the render side only processes new samples.
    samples.push({ poseX: nextPose.x, poseY: nextPose.y, theta: nextPose.theta, steer: g.deltaF, newSegment: wasPaused });
    setTrailVersion((v) => v + 1);
  }

  // Only reset the vehicle's position when the physical dimensions change (a different-size bus
  // means the old pose isn't meaningful). Steering, tag ratio and lockout changes leave the bus
  // exactly where it is — only the swept-path circles update to match the new radius. A dimension
  // change invalidates any existing trail the same way — it was painted by a different-size bus.
  useEffect(() => {
    if (skipResetRef.current) { skipResetRef.current = false; return; }
    poseRef.current = homePose(); // drive loop runs continuously now, so this must be resynced directly, not just the state
    setPose(homePose());
    clearTrail();
  }, [Lfd, Ldt, Fo, Ro, Wb, Tw, axleConfig]);

  // Reset prompts (training-tool behaviour, in place of the parked Fence Autopilot): leaving the
  // mapped area, or a trail long enough to drag the frame rate down, offers a reset instead of
  // silently pausing the trail / crawling.
  useEffect(() => {
    if (trailMode && trailPaused) {
      // Brake to a normal stop (same ramp as Page Down); the dialog waits until the bus has stopped.
      driveToTargetRef.current = null;
      if (!brakeHeldRef.current && !autoBrakeRef.current) brakeHeldSinceRef.current = performance.now();
      autoBrakeRef.current = true;
      setResetPrompt((p) => p || "boundary");
    } else setResetPrompt((p) => (p === "boundary" ? null : p));
  }, [trailMode, trailPaused]);
  useEffect(() => {
    if (!trailMode) return;
    let raf, last = performance.now(), ema = 16, slowSince = null;
    function step(now) {
      const dt = now - last;
      last = now;
      if (dt < 500) { // longer gaps are a hidden tab / debugger pause, not slowness
        ema += (dt - ema) * 0.1;
        if (ema > SLOW_FRAME_MS) {
          if (slowSince == null) slowSince = now;
          else if (now - slowSince > 3000 && !slowDismissedRef.current) {
            slowDismissedRef.current = true;
            setResetPrompt((p) => p || "slow");
          }
        } else slowSince = null;
      }
      raf = requestAnimationFrame(step);
    }
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [trailMode]);

  // ---------- save / load (map + bus configuration) ----------
  // "Map" is the recorded trail (see docs/trail-display-mode.md) plus the bus's current position;
  // "bus configuration" is the vehicle geometry and the steering/tag/lockout/display settings.
  // Saved as a downloaded JSON file rather than localStorage, so a saved run can be shared or
  // backed up outside the browser.
  function buildSaveData() {
    return {
      tagsimSave: 1,
      savedAt: new Date().toISOString(),
      appCommit: __APP_COMMIT__, // build-time git commit (see vite.config.js) — traces a saved trail back to the code that produced it
      vehicle: { Lfd, Ldt, Fo, Ro, Wb, Tw, axleConfig, vehicleId },
      controls: { steerInput, tagRatio, lockoutOn, lockoutSpeed },
      display: { showGeom, showDims, advancedOpen, viewMode, trailMode, showLookAhead },
      pose,
      trail: trailRef.current,
    };
  }

  function handleSave() {
    const data = buildSaveData();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `tagsim-${data.savedAt.replace(/[:.]/g, "-")}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function applySaveData(data) {
    const v = data.vehicle || {};
    const c = data.controls || {};
    const d = data.display || {};
    const num = (x, fallback) => (typeof x === "number" && isFinite(x) ? x : fallback);

    skipResetRef.current = true;
    setLfd(num(v.Lfd, Lfd));
    setLdt(num(v.Ldt, Ldt));
    setFo(num(v.Fo, Fo));
    setRo(num(v.Ro, Ro));
    setWb(num(v.Wb, Wb));
    setTw(num(v.Tw, Tw));
    // older saves predate rigid support: they're tag buses, and (no vehicleId) Custom unless they say otherwise
    setAxleConfig(v.axleConfig === "rigid" ? "rigid" : "tag");
    setVehicleId(typeof v.vehicleId === "string" ? v.vehicleId : "custom");

    const loadedSteer = num(c.steerInput, 0);
    setSteerInput(loadedSteer);
    appliedSteerRef.current = loadedSteer; // loaded state applies instantly, no ramp-in
    setAppliedSteerInput(loadedSteer);
    setTagRatio(num(c.tagRatio, 1));
    setLockoutOn(typeof c.lockoutOn === "boolean" ? c.lockoutOn : true);
    setLockoutSpeed(num(c.lockoutSpeed, 25));
    setSpeed(0); // never resume driving straight out of a load

    setShowGeom(!!d.showGeom);
    setShowDims(!!d.showDims);
    setShowLookAhead(d.showLookAhead !== false); // on unless explicitly saved off (older saves predate the toggle)
    // Older saves also carry showWheelLines/showWheelSwept/wheelTraces/showWheelTraces — those
    // toggles are gone (the trail always shows the body and swept-wheelbase fills), so ignored.
    setAdvancedOpen(!!d.advancedOpen);
    setViewMode(d.viewMode === "bus" ? "bus" : "circle");
    setTrailMode(!!d.trailMode);

    const p = data.pose;
    const loadedPose = p && [p.x, p.y, p.theta].every((n) => typeof n === "number" && isFinite(n))
      ? { x: p.x, y: p.y, theta: p.theta }
      : { x: 0, y: 0, theta: 0 };
    poseRef.current = loadedPose;
    setPose(loadedPose);

    trailRef.current = Array.isArray(data.trail) ? data.trail : [];
    trailPausedRef.current = false;
    setTrailPaused(false);
    setTrailVersion((n) => n + 1);
  }

  function handleLoadFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = ""; // allow re-selecting the same file next time
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (!data || typeof data !== "object" || !data.vehicle) throw new Error("Not a TagSim save file");
        applySaveData(data);
      } catch (err) {
        alert("Couldn't load that file: " + err.message);
      }
    };
    reader.onerror = () => alert("Couldn't read that file.");
    reader.readAsText(file);
  }

  // ---------- imported site plan (map background) ----------
  // Loads a raster image as a scaled background layer under the vehicle/trail, image-up =
  // screen-up, no rotation. Scale from marker pixels, the filename tag, or a width prompt (see
  // MAP_SCALE_TAG_RE / SITE_MARKERS). Without start markers the image is centred on world (0,0);
  // with them, the cyan marker is placed at world (0,0) and the bus is moved there facing the
  // yellow marker — a new starting context (pose + trail reset), like a Load. The image is held as
  // a blob: URL (no base64 copy of a multi-MB file in state), revoked when replaced or cleared.
  function replaceMapImage(next) {
    if (mapImageUrlRef.current) URL.revokeObjectURL(mapImageUrlRef.current);
    mapImageUrlRef.current = next ? next.url : null;
    setMapImage(next);
  }
  // On first load, re-open the last imported site plan (see saveLastSitePlan) and put the bus at
  // its start pose, as if it had just been imported. Skipped if a plan got imported meanwhile.
  useEffect(() => {
    let cancelled = false;
    loadLastSitePlan().then((rec) => {
      if (cancelled || !rec || !rec.blob || !rec.placement || mapImageUrlRef.current) return;
      replaceMapImage({ url: URL.createObjectURL(rec.blob), ...rec.placement });
      const p = { x: 0, y: 0, theta: rec.placement.startTheta || 0 };
      poseRef.current = p;
      setPose(p);
      clearTrail();
    });
    return () => { cancelled = true; };
  }, []);
  async function handleLoadMapImage(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = ""; // allow re-selecting the same file next time
    if (file) await loadSitePlan(file);
  }
  // Library pick (see SITE_PLAN_LIBRARY): fetched into a File under its original name, then run
  // through exactly the same pipeline as an uploaded file.
  async function handleLoadLibraryPlan(e) {
    const entry = SITE_PLAN_LIBRARY.find((p) => p.url === e.target.value);
    e.target.value = ""; // back to the placeholder, so the same plan can be re-picked
    if (!entry) return;
    let file;
    try {
      const res = await fetch(entry.url);
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      file = new File([blob], entry.name, { type: blob.type });
    } catch {
      alert(`Couldn't download "${entry.name}" from the site plan library.`);
      return;
    }
    await loadSitePlan(file);
  }
  async function loadSitePlan(file) {
    let plan;
    try {
      plan = await readSitePlanFile(file);
    } catch {
      alert("Couldn't load that image — use a PNG, JPEG or WebP.");
      return;
    }
    const { width: wPx, height: hPx, markers } = plan;
    const at = (m) => `(${Math.round(m.u)}, ${Math.round(m.v)})`;

    // ----- scale -----
    let metresPerPx;
    const taggedDistanceM = parseMarkerDistanceTag(file.name);
    if (taggedDistanceM != null && markers.scale.length === 0) {
      alert(
        `"${file.name}" has a marker-distance tag (=…) but no magenta (#FF00FF) scale markers were ` +
        "found — add two, saved as PNG, or remove the tag."
      );
      return;
    }
    if (markers.scale.length > 0) {
      if (markers.scale.length !== 2) {
        alert(
          `Found ${markers.scale.length} magenta scale markers in "${file.name}" — need exactly 2 ` +
          `(at ${markers.scale.slice(0, 6).map(at).join(", ")}). Fix the image and import it again.`
        );
        return;
      }
      const [a, b] = markers.scale;
      const gapPx = Math.hypot(b.u - a.u, b.v - a.v);
      if (gapPx < 2) { alert("The two magenta scale markers are on top of each other."); return; }
      if (taggedDistanceM != null) {
        metresPerPx = taggedDistanceM / gapPx;
      } else {
        let lastDistance = "";
        try { lastDistance = localStorage.getItem(SITE_SCALE_DISTANCE_KEY) || ""; } catch {}
        const answer = window.prompt(
          `Scale markers found at ${at(a)} and ${at(b)}, ${gapPx.toFixed(1)} px apart.\n` +
          "What is the real distance between them, in metres?",
          lastDistance
        );
        const distanceM = parseFloat(answer);
        if (!(distanceM > 0)) return;
        try { localStorage.setItem(SITE_SCALE_DISTANCE_KEY, String(distanceM)); } catch {}
        metresPerPx = distanceM / gapPx;
      }
    } else {
      metresPerPx = parseMapScaleTag(file.name);
      if (metresPerPx == null) {
        const answer = window.prompt(
          `"${file.name}" is ${wPx} × ${hPx} px with no scale markers or filename tag (e.g. name@25mm.png).\n` +
          "How wide is it in real life, in metres?"
        );
        const widthM = parseFloat(answer);
        if (!(widthM > 0)) return;
        metresPerPx = widthM / wPx;
      }
    }

    // ----- start position/heading -----
    // Image pixel (u right, v down) -> world, relative to the image centre: image-up is world +x
    // (forward at zero heading), image-right is world -y (y is left-positive) — see toScreen.
    const toWorld = (m) => ({ x: (hPx / 2 - m.v) * metresPerPx, y: (wPx / 2 - m.u) * metresPerPx });
    let start = null;
    const nStart = markers.start.length, nHeading = markers.heading.length;
    if (nStart === 1 && nHeading === 1) {
      const s = toWorld(markers.start[0]), h = toWorld(markers.heading[0]);
      if (Math.hypot(h.x - s.x, h.y - s.y) > 0) start = { pos: s, theta: Math.atan2(h.y - s.y, h.x - s.x) };
    }
    if (!start && (nStart > 0 || nHeading > 0)) {
      alert(
        `Start markers need exactly 1 cyan (start) and 1 yellow (heading) pixel, apart from each other — ` +
        `found ${nStart} cyan and ${nHeading} yellow. Loading the plan without a start position.`
      );
    }

    const placement = {
      widthM: wPx * metresPerPx,
      heightM: hPx * metresPerPx,
      // World position of the image centre: the origin, or shifted so the start marker sits there.
      centerX: start ? -start.pos.x : 0,
      centerY: start ? -start.pos.y : 0,
      startTheta: start ? start.theta : 0,
    };
    replaceMapImage({ url: URL.createObjectURL(file), ...placement });
    saveLastSitePlan({ blob: file, name: file.name, placement });
    // A newly loaded plan is a new starting context: the full reset (bus at the start pose — the
    // start marker's heading, or straight up the plan without one — speed 0, steering straight,
    // trail cleared, zoom/pan defaults). startTheta is passed explicitly because mapImage state
    // hasn't updated yet in this closure, so homePose() would still use the old plan's heading.
    resetAll(placement.startTheta);
  }

  function startHorn() {
    if (hornAudioRef.current) return;
    const audio = new Audio(SOUND_HORN);
    audio.loop = true;
    audio.play().catch(() => {});
    hornAudioRef.current = audio;
  }
  function stopHorn() {
    const audio = hornAudioRef.current;
    if (audio) { audio.pause(); audio.currentTime = 0; }
    hornAudioRef.current = null;
  }
  // Space and the wheel's horn button (see readWheelInput) are independent holds on the same horn —
  // releasing one mustn't silence it while the other is still held.
  const hornKeyHeldRef = useRef(false);
  const hornButtonHeldRef = useRef(false);
  function setHornHeld(source, held) {
    (source === "key" ? hornKeyHeldRef : hornButtonHeldRef).current = held;
    if (hornKeyHeldRef.current || hornButtonHeldRef.current) startHorn();
    else stopHorn();
  }

  // Wheel/pedal mappings + the side-panel status line. Polled once a second as a backstop as well as
  // on the connect/storage events: Chrome only exposes a gamepad after it has sent some input, and
  // doesn't reliably fire gamepadconnected for a device already plugged in at page load.
  useEffect(() => {
    function refresh() {
      wheelConfigsRef.current = loadWheelConfigs();
      const status = describeWheelInput(wheelConfigsRef.current);
      setWheelStatus((prev) => (prev.key === status.key ? prev : status));
    }
    refresh();
    const interval = setInterval(refresh, 1000);
    window.addEventListener("gamepadconnected", refresh);
    window.addEventListener("gamepaddisconnected", refresh);
    window.addEventListener("storage", refresh);
    return () => {
      clearInterval(interval);
      window.removeEventListener("gamepadconnected", refresh);
      window.removeEventListener("gamepaddisconnected", refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);

  // The driver-operation keys: Left/Right nudge the steering lock (Shift+Left/Right jumps a
  // coarser quarter-turn instead, see QUARTER_TURN_STEER_DEG above), End centres it (same as the
  // "Straight" button); Up/Down are held-down throttle/brake, read imperatively by the drive loop
  // below rather than causing a render per keystroke; Space is the horn, playing for as long as
  // it's held. All are ignored while focus is on a form control (which already has its own
  // arrow-key behaviour, e.g. another slider).
  useEffect(() => {
    function isFormFocused(e) {
      return e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA");
    }
    function nudgeByRoadDeg(current, deltaDeg) {
      const target = Math.max(-MAX_LOCK_DEG, Math.min(MAX_LOCK_DEG, current + deltaDeg));
      return STEER_STEPS[closestSteerIndex(target)];
    }
    function onKeyDown(e) {
      if (isFormFocused(e)) return;
      // Steering/throttle/brake keys are "manual input" — anything else (view-mode keys, horn)
      // isn't actually driving the bus, so it doesn't kick the autopilot off.
      if (DRIVING_KEYS.has(e.key)) exitMlAutopilot();
      // Of those, only the steering keys should also cancel Fence Autopilot — see
      // cancelFenceAutopilot's own comment; throttle/brake input doesn't touch the wheel. During the
      // "turn" phase specifically, Fence Autopilot owns the wheel outright (see the "boundary
      // auto-steer" comment) — cancelFenceAutopilot itself already no-ops there, but a steering key
      // still has to bail out here too, before reaching setSteerInput below: that state feeds a
      // separate rate-limited chase effect (see its own comment, a few effects down) that would
      // otherwise race the drive loop's own direct writes to appliedSteerRef for the exact same
      // reason ML Autopilot's effect owns that ramp itself instead of going through setSteerInput.
      if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "End") {
        if (fenceAutopilotPhaseRef.current === "turn") {
          e.preventDefault();
          return;
        }
        cancelFenceAutopilot();
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (e.shiftKey) setSteerInput((v) => nudgeByRoadDeg(v, -QUARTER_TURN_STEER_DEG));
        else setSteerInput((v) => STEER_STEPS[Math.max(0, closestSteerIndex(v) - 1)]);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (e.shiftKey) setSteerInput((v) => nudgeByRoadDeg(v, QUARTER_TURN_STEER_DEG));
        else setSteerInput((v) => STEER_STEPS[Math.min(STEER_STEPS.length - 1, closestSteerIndex(v) + 1)]);
      } else if (e.key === "End") {
        e.preventDefault();
        setSteerInput(0);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        autoBrakeRef.current = false; // accelerating overrides a still-running Page Down auto-brake
        throttleHeldRef.current = true;
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (!brakeHeldRef.current) brakeHeldSinceRef.current = performance.now();
        brakeHeldRef.current = true;
      } else if (e.key === "PageUp") {
        e.preventDefault();
        autoBrakeRef.current = false; // same override as ArrowUp above
        driveToTargetRef.current = MAX_SPEED_KMH; // reuses the same throttle-toward-target ramp as "Drive the turn"
      } else if (e.key === "PageDown") {
        e.preventDefault();
        if (!brakeHeldRef.current && !autoBrakeRef.current) brakeHeldSinceRef.current = performance.now();
        autoBrakeRef.current = true;
      } else if (e.key.toLowerCase() === "a" && !e.repeat) {
        // Switch to the "trail" view mode (see computeEffectiveView) — smoothly frames the recorded
        // trail's extents, then keeps tracking live as the trail grows and the bus drives, exactly
        // like Bus/Circle/'B' already do, rather than freezing a one-shot snapshot.
        e.preventDefault();
        selectViewModeRef.current("trail", 1);
      } else if (FENCE_AUTOPILOT_FEATURE && e.key.toLowerCase() === "c" && !e.repeat) {
        // Explicit "Cancel Autosteer" override. Distinct from cancelFenceAutopilot (called
        // automatically by ordinary steering input, see below): this is a dedicated kill switch, so
        // it interrupts even the "turn" phase (forceCancelFenceAutopilot, not cancelFenceAutopilot)
        // and disables the whole Fence Autopilot system — governor braking as well as turn/track
        // steering — until 'R' re-arms it. 'A' was already taken by the trail-view-mode shortcut
        // above, hence 'R' ("re-arm") rather than the more obvious 'A' ("autosteer, on").
        e.preventDefault();
        fenceAutopilotEnabledRef.current = false;
        setFenceAutopilotEnabled(false);
        forceCancelFenceAutopilot();
      } else if (FENCE_AUTOPILOT_FEATURE && e.key.toLowerCase() === "r" && !e.repeat) {
        // Re-arm Fence Autopilot after an explicit 'C' cancel. On by default, so this only matters
        // after 'C' — doesn't force an immediate engagement, just lets the ordinary per-frame engage
        // check (see the "boundary auto-steer" comment) resume evaluating from here on.
        e.preventDefault();
        fenceAutopilotEnabledRef.current = true;
        setFenceAutopilotEnabled(true);
      } else if (e.key.toLowerCase() === "m" && !e.repeat) {
        // Switch to the "grid" view mode: frames the current S/M/L boundary square. Trail-mode only
        // — the boundary isn't a concept outside it (same gating the governor/auto-steer use).
        e.preventDefault();
        if (trailModeRef.current) selectViewModeRef.current("grid", 1);
      } else if (e.key.toLowerCase() === "b" && !e.repeat) {
        // Switch to the "close" view mode (see computeView) — a tight, continuously-tracking 15m
        // radius biased toward the front of the bus. Also resets the manual scroll-wheel zoom to a
        // fixed 70% — CLOSE_RADIUS_M's raw fit already crops fairly tight, and a deliberate, repeatable
        // framing here matters more than whatever zoom was left over from previous driving.
        e.preventDefault();
        selectViewModeRef.current("close", 0.7);
      } else if (e.code === "Space") {
        e.preventDefault();
        if (!e.repeat) setHornHeld("key", true);
      }
    }
    function onKeyUp(e) {
      if (e.key === "ArrowUp") throttleHeldRef.current = false;
      else if (e.key === "ArrowDown") {
        brakeHeldRef.current = false;
        // Leave the ramp's start time alone if Page Down's auto-brake is still carrying it — only a
        // physical ↓ press/release pair owns resetting it, otherwise releasing ↓ mid-way through an
        // auto-brake would restart the progressive ramp from gentle again.
        if (!autoBrakeRef.current) brakeHeldSinceRef.current = null;
      } else if (e.code === "Space") setHornHeld("key", false);
    }
    function onBlur() {
      // Losing window focus mid-keypress (alt-tab, etc.) never delivers a keyup — release
      // everything so the bus doesn't silently keep accelerating/braking/honking in the background.
      throttleHeldRef.current = false;
      brakeHeldRef.current = false;
      brakeHeldSinceRef.current = null;
      hornKeyHeldRef.current = false;
      hornButtonHeldRef.current = false;
      stopHorn();
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // Steering rate limiting: chases appliedSteerInput toward the steerInput target every frame at
  // the progressive rate from steerRampRate(), rather than snapping instantly. Runs independently
  // of the drive loop below — turning the wheel takes time whether or not the bus is moving — and
  // restarts (cancelling any in-flight ramp) whenever the target changes, continuing smoothly from
  // wherever the applied angle currently is, same as the pose integration's dead-reckoning style.
  //
  // While the physical wheel owns steering (wheelOwnsSteerRef), the drive loop writes the applied
  // angle itself and keeps steerInput synced to the wheel. This chase then idles rather than exiting:
  // a key/slider input releases the wheel from the drive loop a frame or so *after* this effect has
  // already been re-triggered by that same steerInput change, so exiting here would strand the new
  // target with nothing chasing it.
  useEffect(() => {
    if (appliedSteerRef.current === steerInput) return;
    let raf;
    let lastT = null;
    function tick(t) {
      if (lastT == null) lastT = t;
      const dt = Math.min((t - lastT) / 1000, 0.05);
      lastT = t;
      if (wheelOwnsSteerRef.current) {
        raf = requestAnimationFrame(tick);
        return;
      }
      const target = steerTargetRef.current;
      const current = appliedSteerRef.current;
      const diff = target - current;
      let next;
      if (Math.abs(diff) < 1e-6) {
        next = target;
      } else {
        const maxStep = steerRampRate(Math.abs(current)) * dt;
        next = Math.abs(diff) <= maxStep ? target : current + Math.sign(diff) * maxStep;
      }
      appliedSteerRef.current = next;
      setAppliedSteerInput(next);
      if (next !== target) raf = requestAnimationFrame(tick);
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [steerInput]);

  // ML Autopilot: while controlMode is "ml", drives steering from the policy trained by `npm run
  // train` (src/trainRun.js) against this exact course — see trainedPolicyFn above. observe() is fed
  // a minimal state — it only ever reads .pose/.appliedSteerDeg (see env.js), which is all the live
  // component has an equivalent of outside a real stepSim state.
  //
  // This effect applies the steering rate limit itself (same steerRampRate() formula as the
  // "steering rate limiting" effect above) and writes appliedSteerRef/setAppliedSteerInput directly,
  // rather than going through setSteerInput and letting that effect do the ramping — deliberately.
  // That effect restarts its own rAF chase from scratch every time `steerInput` changes, which is
  // fine for human input (a key nudge or slider drag settles on a value and stays there) but not for
  // a policy recomputing a slightly different continuous output every single frame: two independent
  // rAF loops racing to restart each other meant the *other* effect's chase kept getting cancelled
  // before a single tick of it ever ran, and appliedSteerInput simply never moved no matter what the
  // policy asked for. Owning the ramp here sidesteps the race entirely. steerInput itself is left
  // untouched while ML Autopilot is on (see exitMlAutopilot, which syncs it back to the real angle on
  // handoff). Mutually exclusive with Fence Autopilot — see that engage-gate's own comment below.
  useEffect(() => {
    if (controlMode !== "ml") return;
    driveToTargetRef.current = CRUISE_SPEED_KMH; // the fixed speed the policy was trained at
    let raf;
    let lastT = null;
    function tick(t) {
      if (lastT == null) lastT = t;
      const dt = Math.min((t - lastT) / 1000, 0.05);
      lastT = t;
      const obs = observe(policyEnv, { pose: poseRef.current, appliedSteerDeg: appliedSteerRef.current });
      const target = Math.max(-MAX_LOCK_DEG, Math.min(MAX_LOCK_DEG, trainedPolicyFn(obs)));
      const current = appliedSteerRef.current;
      const diff = target - current;
      const maxStep = steerRampRate(Math.abs(current)) * dt;
      const next = Math.abs(diff) <= maxStep ? target : current + Math.sign(diff) * maxStep;
      appliedSteerRef.current = next;
      setAppliedSteerInput(next);
      raf = requestAnimationFrame(tick);
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [controlMode, policyEnv, trainedPolicyFn]);

  // Dead-reckoning integration: reads the current geometry/speed from refs each frame, so changing
  // the steering lock mid-drive just changes the curvature the bus is following from where it is,
  // rather than restarting the loop or resetting position. `poseRef` is the source of truth during
  // this imperative loop — trail sampling needs the freshly-integrated value synchronously, which
  // a functional setPose update can't give us without pushing the sampling side effect into the
  // updater itself (unsafe under StrictMode's double-invocation of updater functions). Any code
  // that resets `pose` externally (Recenter, Load, the vehicle-dimension-change effect above) must
  // also reset `poseRef.current` directly, since this loop now runs continuously from mount and
  // would otherwise overwrite the reset with its own stale last-known pose on the very next frame.
  //
  // The loop itself never stops (previously it only ran while speed > 0): speed is now simulated
  // here too, from the throttle/brake key state, so it has to keep watching for a throttle press
  // even while sitting at rest. Pose/trail updates are skipped while genuinely idle (speed exactly
  // 0 and neither pedal held) so an idle bus doesn't cause a render on every animation frame. The
  // boundary speed governor (see boundaryGovernorCapKmh) also lives here, right after nextSpeed is
  // otherwise decided, so it applies uniformly regardless of which control produced that speed.
  useEffect(() => {
    poseRef.current = pose;
    function step(t) {
      if (lastTRef.current == null) lastTRef.current = t;
      const dt = Math.min((t - lastTRef.current) / 1000, 0.05);
      lastTRef.current = t;

      // Analog wheel/pedals. Ignored while the page isn't focused: browsers stop delivering gamepad
      // updates to a background tab, and a value frozen mid-press would otherwise keep the bus
      // accelerating — the same reason the keyboard's blur handler releases every held key.
      const pageActive = !document.hidden && document.hasFocus();
      const wheel = pageActive ? readWheelInput(wheelConfigsRef.current) : { steer: null, throttle: null, brake: null, horn: false };
      if (wheel.horn !== hornButtonHeldRef.current) setHornHeld("button", wheel.horn);
      const pedalThrottle = wheel.throttle || 0;
      const pedalBrake = wheel.brake || 0;
      if (pedalThrottle > PEDAL_INPUT_THRESHOLD || pedalBrake > PEDAL_INPUT_THRESHOLD) exitMlAutopilot();
      if (pedalThrottle > PEDAL_INPUT_THRESHOLD) autoBrakeRef.current = false; // same override as ↑

      // Wheel steering — see WHEEL_TAKEOVER_NORM's comment for the ownership rules. Steering only;
      // ML/Fence Autopilot further down still write appliedSteerRef themselves when engaged.
      const setWheelOwns = (owns) => {
        if (wheelOwnsSteerRef.current === owns) return;
        wheelOwnsSteerRef.current = owns;
        setWheelOwnsSteer(owns);
      };
      if (wheel.steer == null) {
        setWheelOwns(false);
        wheelAnchorRef.current = null;
        wheelLastNormRef.current = null;
      } else {
        const norm = wheel.steer;
        if (wheelOwnsSteerRef.current) {
          // Another control took the wheel away: a key/slider/button wrote a different steerInput,
          // or an autopilot engaged (both write appliedSteerRef directly while engaged).
          const autopilotActive = controlModeRef.current === "ml" || fenceAutopilotPhaseRef.current != null;
          if (autopilotActive || steerTargetRef.current !== wheelLastWrittenTargetRef.current) {
            setWheelOwns(false);
            wheelAnchorRef.current = norm;
          }
        } else if (wheelAnchorRef.current == null) {
          wheelAnchorRef.current = norm; // first reading — a resting wheel doesn't grab control
        } else if (Math.abs(norm - wheelAnchorRef.current) > WHEEL_TAKEOVER_NORM && fenceAutopilotPhaseRef.current !== "turn") {
          // "Turn" is the one phase the driver can't interrupt (see cancelFenceAutopilot) — the
          // wheel waits it out like the arrow keys do, then takes over on its next movement.
          exitMlAutopilot();
          cancelFenceAutopilot();
          setWheelOwns(true);
          wheelRejoiningRef.current = Math.abs(appliedSteerRef.current - roadAngleForWheelRotation(norm * SIM_WHEEL_HALF_RANGE_DEG)) > 0.25;
        }
        if (wheelOwnsSteerRef.current) {
          if (wheelLastNormRef.current != null && Math.abs(norm - wheelLastNormRef.current) > WHEEL_ACTIVE_NORM) cancelFenceAutopilot();
          const target = roadAngleForWheelRotation(norm * SIM_WHEEL_HALF_RANGE_DEG);
          let next = target;
          if (wheelRejoiningRef.current) {
            const current = appliedSteerRef.current;
            const diff = target - current;
            const maxStep = steerRampRate(Math.abs(current)) * dt;
            if (Math.abs(diff) <= maxStep) wheelRejoiningRef.current = false;
            else next = current + Math.sign(diff) * maxStep;
          }
          appliedSteerRef.current = next;
          setAppliedSteerInput(next);
          // Keep steerInput (the slider, and the base a relative arrow-key nudge starts from) synced
          // to the wheel. steerTargetRef is updated here too, not just on the next render, so the
          // "another control wrote steerInput" check above doesn't misfire on the frames in between.
          steerTargetRef.current = target;
          wheelLastWrittenTargetRef.current = target;
          setSteerInput(target);
        }
        wheelLastNormRef.current = norm;
      }

      let nextSpeed = speedRef.current;
      const braking = brakeHeldRef.current || autoBrakeRef.current || pedalBrake > 0;
      if (braking) {
        driveToTargetRef.current = null; // braking always overrides/cancels a pending accelerate-to-target ramp
        // Keys ramp up over BRAKE_RAMP_SECONDS as a stand-in for leaning harder on the pedal; a real
        // pedal *is* that lean, so its decel is just pedal position × max. Whichever asks for more wins.
        let decel = 0;
        if (brakeHeldRef.current || autoBrakeRef.current) {
          const heldS = brakeHeldSinceRef.current != null ? (t - brakeHeldSinceRef.current) / 1000 : 0;
          decel = brakeDecel(heldS);
        }
        decel = Math.max(decel, pedalBrake * BRAKE_DECEL_MAX);
        nextSpeed = Math.max(0, nextSpeed - decel * 3.6 * dt);
        if (nextSpeed === 0 && autoBrakeRef.current) {
          // Page Down's job is done — clear it so the next ↓ press starts a fresh ramp rather than
          // inheriting this one's (long-since-elapsed) start time.
          autoBrakeRef.current = false;
          if (!brakeHeldRef.current) brakeHeldSinceRef.current = null;
        }
      } else if (throttleHeldRef.current || driveToTargetRef.current != null || pedalThrottle > 0) {
        // Full power for the ↑ key / auto-ramps; the pedal scales the same power-limited curve.
        const throttle = throttleHeldRef.current || driveToTargetRef.current != null ? 1 : pedalThrottle;
        nextSpeed = Math.min(MAX_SPEED_KMH, nextSpeed + throttle * throttleAccel(nextSpeed) * 3.6 * dt);
        if (driveToTargetRef.current != null && nextSpeed >= driveToTargetRef.current) {
          nextSpeed = driveToTargetRef.current; // clamp exactly to the target rather than overshoot it
          driveToTargetRef.current = null;
        }
      }

      // Whenever a turn isn't already committed to (phase null or "track"), work out whether a
      // full-lock reflection off the wall the bus is currently heading toward could still clear it
      // by at least the bare target margin (AUTO_STEER_OVERHANG_CLEARANCE_M). The governor right
      // below needs this to know how hard to decelerate; the engage check further down needs the
      // same geometry to decide whether *now* is the moment to actually commit to the turn. Computed
      // once and shared rather than twice — see the comments in both places for why each reads it
      // differently (a bare floor here, a wind-up-padded one there). Live off the *current* heading
      // either way — during "track", that's wherever pursuit has the bus pointed, which is exactly
      // what lets a wall the reflected line runs toward re-trigger this same cycle (see the "boundary
      // auto-steer" comment above on chaining).
      let prospectiveReflection = null;
      if (trailModeRef.current && fenceAutopilotEnabledRef.current && fenceAutopilotPhaseRef.current !== "turn") {
        const wall = boundaryWallAhead(poseRef.current, trailBoundHalfRef.current);
        const prospectiveTarget = reflectedHeading(poseRef.current.theta, wall.axis);
        const dirSign = reflectionDirSign(toDeg(wrapAngle(prospectiveTarget - poseRef.current.theta)));
        const fullLockClearance = reflectionClearanceM(poseRef.current, prospectiveTarget, geomRef.current.bodyCorners, LfdRef.current, dirSign, trailBoundHalfRef.current);
        prospectiveReflection = { wall, prospectiveTarget, dirSign, fullLockClearance };
      }
      prospectiveReflectionRef.current = prospectiveReflection;
      // How much clearance the engage check (below) actually requires before committing — the bare
      // margin plus how far the bus travels while the wheel winds up to full lock, at the crawl speed
      // it'll actually be doing by the time that check can pass (see steerWindUpDistanceM's own
      // comment on why TURN_CRAWL_SPEED_KMH, not the bus's current speed). Also what the governor
      // below aims its deceleration at, via approachSpeedCapKmh — the two have to agree on the same
      // number or the bus could reach crawl speed later (or earlier) than the point it's actually
      // needed.
      const turnEngageClearanceM = AUTO_STEER_OVERHANG_CLEARANCE_M + steerWindUpDistanceM(TURN_CRAWL_SPEED_KMH, Math.abs(appliedSteerRef.current));

      // Boundary speed governor (trail mode only — the boundary isn't a concept outside it): cap
      // nextSpeed so the bus can't be driven through trailBoundHalfRef.current, whichever control put
      // it there (throttle key or the "Drive the turn" auto-ramp both land here).
      //
      // Not "turn" phase: aims at TURN_CRAWL_SPEED_KMH via approachSpeedCapKmh, using
      // (prospectiveReflection's clearance - turnEngageClearanceM) as the remaining distance to glide
      // down over — a smooth deceleration timed to reach exactly crawl speed right as the engage
      // check below is first satisfied, not a moment before or after (see the "boundary auto-steer"
      // comment above on why the approach is timed at all). The plain boundaryGovernorCapKmh
      // brake-to-a-dead-stop backstop is skipped entirely while a full-lock turn still clears the
      // wall by the bare margin — see the turnStillAvailable comment at its actual use below for why
      // leaving it active there stops the bus well short of where the crawl-speed plan needed it to
      // — falling back to it only once that stops being true (no reflection available at all, or the
      // wall's already too close for even full lock).
      //
      // "Turn" phase itself only ever applies corneringSpeedCapKmh (g-force at full lock) — not the
      // boundary-distance backstop below. That backstop's BOUNDARY_GOVERNOR_EXTRA_MARGIN pad (8m) is
      // sized for ordinary free driving at whatever gentle radius a human picks; against "turn"'s own
      // few-metre full-lock radius it swallows most or all of the manoeuvre outright, pinning speed
      // near zero for the entire turn (worse the sharper the reflection) rather than merely trimming
      // it — precisely the "stops dead the instant turn begins" failure mode. It would also be
      // redundant even without that mismatch: reflectionClearanceM already checked every body corner
      // against *all four* walls over the *entire* committed arc, with its own purpose-built margin
      // (AUTO_STEER_OVERHANG_CLEARANCE_M), before "turn" was ever allowed to engage — see its own
      // comment. "Turn" doesn't deviate from that predetermined, deterministic arc (no disturbance
      // model here), so there's nothing left for a live re-check to catch; g-force is the only limit
      // that still depends on anything not already known at engage time.
      //
      // The start of "track", until the bus actually turns *out* of it (see fenceTurnedOutRef below),
      // is different: pursuit's output there isn't a pre-validated commitment, so it keeps the live
      // boundary-distance backstop (evaluated against a straight-line projection — see below) on top
      // of the same g-force limit. Held through that first part of "track" too, not released the
      // instant the phase flips:
      // overshooting the reflected target (see fenceAutopilotPhaseRef's own comment) can leave a
      // large cross-track error right at handoff, and pure pursuit's own commanded lock right then can
      // still be close to MAX_LOCK_DEG while it steers hard back toward the line — accelerating out of
      // the corner *before* that correction has actually started easing off would mean taking the
      // still-tight remainder of it at speed. fenceTurnedOutRef latches once the commanded lock
      // actually starts decreasing (see the "track" phase below) — a real driver's cue to get back on
      // the throttle is the wheel visibly coming off lock, not a phase label.
      // `limiting` tracks whether the clamp actually bit this frame (not just whether the heading
      // is generally aimed at a wall), so the "slowing" indicator below doesn't light up for a bus
      // that's simply parked facing the boundary from a safe distance.
      let limiting = false;
      if (trailModeRef.current && fenceAutopilotEnabledRef.current) {
        // The backstop assumes whatever curvature it's given holds indefinitely (see
        // cornersPathDistance's own comment) — true of "turn" (a deliberate, held-constant
        // MAX_LOCK_DEG commitment) and of a human driver's own steering input, but *not* of "track"'s
        // pursuit output: that's a momentary correction, recomputed fresh every frame, not something
        // the bus is actually committed to for more than an instant. Feeding pursuit's live (possibly
        // still tight, right after a sweep-capped "turn" hands off) curvature into that
        // forever-projection can find a *different* nearby wall "soon" along the hypothetical circle
        // and clamp speed for it — a wall pursuit was never actually going to drive into, since it'll
        // have eased that curvature open well before completing anything like a full lap of it. So
        // "track" evaluates the backstop against a straight line from the current heading instead
        // (R: null) — pursuit's actual near-term path is far closer to "heading roughly at the line"
        // than to "committed to this instant's correction forever," and a straight projection is the
        // more honest approximation of that, not a weaker safety check.
        const backstopGeom = fenceAutopilotPhaseRef.current === "track" ? { R: null, bodyCorners: geomRef.current.bodyCorners } : geomRef.current;
        // BOUNDARY_GOVERNOR_EXTRA_MARGIN stays the pad everywhere it was already used (see its own
        // comment: empirically swept against dead-on and corner approaches at both crawl and full
        // speed — it covers genuine discrete-timestep braking overshoot, not a stylistic safety
        // preference, and going below it was verified to let a corner actually touch a wall). It is
        // *not* the same number as AUTO_STEER_OVERHANG_CLEARANCE_M, which is how close Fence
        // Autopilot's own committed, pre-validated "turn" arc *plans* to graze — an earlier version of
        // this governor swapped the two in for one another here, on the theory that the plain pad was
        // "too conservative" once Autopilot had already closed the gap; in fact the two numbers answer
        // different questions (how much integration slop this discrete braking formula needs vs. how
        // tight a target the *fully pre-validated* "turn" arc picked), and using the smaller one here
        // let a shallow, near-parallel graze genuinely creep a corner past the boundary over repeated
        // hand-offs instead of just refusing to (a real breach, not a false stall). "Turn" itself
        // doesn't need this pad at all — see its own branch below, which skips this check entirely
        // because reflectionClearanceM already validated the whole committed arc up front, by a margin
        // of its own, without relying on this discrete brake-to-distance formula's accuracy.
        let capKmh;
        if (fenceAutopilotPhaseRef.current === "turn") {
          // g-force only — see the comment above for why the boundary-distance backstop itself is
          // skipped here. Full-lock radius, not live geomRef.current.R: for a frame or two right at
          // engage the wheel is still winding up from whatever angle it held before the turn committed
          // (see steerWindUpDistanceM), and the g-force limit should reflect the radius the turn is
          // actually committed to, not that transient one.
          //
          // Also capped at TURN_CRAWL_SPEED_KMH itself, not just g-force: the g-force limit alone can
          // sit *above* crawl speed (a tight enough full-lock radius easily clears 1g at more than
          // 10km/h), but every distance this phase's own safety budget was built on — the wind-up pad
          // (steerWindUpDistanceM) and the engage-time clearance check (reflectionClearanceM) both — was
          // computed assuming TURN_CRAWL_SPEED_KMH specifically. Letting the g-force limit alone govern
          // would let "turn" quietly run faster than that budget assumed, covering more real distance
          // per degree turned than the up-front prediction accounted for — a genuine, real drift past
          // the predicted-safe arc, not just a false alarm, and the actual mechanism behind a corner
          // reaching the boundary mid-wall (not just at a two-wall corner) during ordinary turn
          // execution. "Turn" was never meant to be a chance to speed up anyway.
          capKmh = Math.min(TURN_CRAWL_SPEED_KMH, corneringSpeedCapKmh(fullLockTurnRadiusM(autoSteerDirSignRef.current, LfdRef.current)));
        } else if (fenceAutopilotPhaseRef.current === "track" && !fenceTurnedOutRef.current) {
          const boundaryCapKmh = boundaryGovernorCapKmh(cornersPathDistance(poseRef.current, backstopGeom, trailBoundHalfRef.current));
          capKmh = Math.min(boundaryCapKmh, corneringSpeedCapKmh(geomRef.current.R));
        } else {
          // Idle/approach (including "track" once turned out, chaining onto whatever wall comes next):
          // this plain "brake to a dead stop at the wall" backstop and the crawl-speed-at-the-engage-
          // point cap below are two *different* plans for the same wall, and — left both active
          // together — the plain one reaches 0 well before the crawl-speed plan even needs it to. So
          // it's skipped outright while prospectiveReflection still says a full-lock turn clears the
          // wall by the bare margin — i.e., while the crawl-speed plan is still live and doesn't need a
          // second, more conservative plan fighting it for the same speed. Once that stops being true
          // (no reflection available at all, or even full lock no longer clears), this is exactly the
          // right backstop to fall back on again.
          const turnStillAvailable = prospectiveReflection != null && prospectiveReflection.fullLockClearance > AUTO_STEER_OVERHANG_CLEARANCE_M;
          const boundaryCapKmh = turnStillAvailable ? Infinity : boundaryGovernorCapKmh(cornersPathDistance(poseRef.current, backstopGeom, trailBoundHalfRef.current));
          const remainingToTrigger = prospectiveReflection != null ? Math.max(0, prospectiveReflection.fullLockClearance - turnEngageClearanceM) : Infinity;
          capKmh = Math.min(boundaryCapKmh, approachSpeedCapKmh(remainingToTrigger, TURN_CRAWL_SPEED_KMH));
        }
        if (nextSpeed > capKmh) {
          // Remember the speed to restore to once this cap releases — see preSlowdownSpeedRef's
          // declaration and the restore below. Normally that's just the current (pre-clamp) speed,
          // but if a *previous* restore ramp is still in progress (driveToTargetRef already pointing
          // at a higher speed) — e.g. a second wall/corner catches the bus before it's back up from
          // the first one — preserve that higher target instead. Otherwise this would quietly ratchet
          // the restored speed down to whatever partial speed the bus had reached so far, rather than
          // the original speed the approach actually started at.
          if (!boundaryLimitingRef.current) {
            preSlowdownSpeedRef.current = driveToTargetRef.current != null ? driveToTargetRef.current : nextSpeed;
          }
          nextSpeed = Math.max(0, capKmh);
          limiting = true;
        }
      }
      if (limiting !== boundaryLimitingRef.current) {
        boundaryLimitingRef.current = limiting;
        setBoundaryLimiting(limiting);
        // Cap just released (wall cleared, whether by auto-steer below or the driver's own hand on the
        // wheel) — restore the pre-slowdown cruising speed automatically, the same one-shot ramp the
        // "Drive the turn" button uses, so the bus speeds back up even if nobody's actively holding the
        // throttle through the corner. Braking wins if the driver's doing that instead.
        if (!limiting && preSlowdownSpeedRef.current != null) {
          if (!brakeHeldRef.current) driveToTargetRef.current = preSlowdownSpeedRef.current;
          preSlowdownSpeedRef.current = null;
        }
      }

      // "Fence Autopilot" (trail mode only, see the "boundary auto-steer" comment above): the engage
      // check watches for the moment a full-lock turn away from the wall ahead stops having room to
      // spare (with the wind-up-padded margin above) and commits to it, freezing the turn direction,
      // the target heading, and the reflected centreline all at once; the "turn" phase then holds
      // full lock until it overshoots that target, and "track" picks up pursuit of the line from
      // there — indefinitely, since the same engage check keeps running through "track" too and can
      // fire the next turn directly out of it.
      //
      // Mutually exclusive with ML Autopilot: both would otherwise fight over setSteerInput the
      // instant a trail-mode drive also happened to approach the recording boundary while ML
      // Autopilot was engaged. Treated the same as "trail mode switched off"/"explicitly disabled"
      // below — drop out cleanly, leave the wheel where it is, and don't re-arm — since ML Autopilot
      // owning the wheel isn't "the manoeuvre finished," it's a different controller being in charge
      // entirely.
      if (!trailModeRef.current || controlModeRef.current === "ml" || !fenceAutopilotEnabledRef.current) {
        // Trail mode turned off, ML Autopilot took over, or the driver hit 'C' — the boundary stops
        // existing as a concept, so just drop out (leave the wheel wherever it was; unlike a normal
        // hand-back this isn't "the manoeuvre finished," it's the feature being switched off, so it
        // shouldn't yank the wheel too). The 'C' key itself already force-cancels immediately (see
        // its keydown handler) — this is just the loop staying out of the way afterward.
        if (fenceAutopilotPhaseRef.current != null) {
          fenceAutopilotPhaseRef.current = null;
          setFenceAutopilotPhase(null);
        }
      } else {
        if (fenceAutopilotPhaseRef.current !== "turn" && t >= manualSteerUntilRef.current && prospectiveReflection != null && prospectiveReflection.fullLockClearance <= turnEngageClearanceM) {
          const { wall, prospectiveTarget, dirSign } = prospectiveReflection;
          // A fresh engagement (phase was idle) starts the stall clock clean; a *chained* one (phase
          // was already "track", picking up the next wall the reflected line runs toward) leaves
          // whatever count is already running alone. Otherwise a reflection the bus can engage but
          // never actually clear — nothing physically stops it re-satisfying this same condition one
          // frame after "track" hands off, over and over, pinned at the same spot — would reset this
          // clock every single time it re-engages, and the 2-second giveup below could never
          // accumulate: exactly the livelock stall-giveup exists to catch, just approached repeatedly
          // instead of continuously. Chaining onto a wall the bus is actually clearing (the normal
          // case) still starts each visit's own turn/track work fresh — only this clock carries over.
          const freshEngage = fenceAutopilotPhaseRef.current == null;
          autoSteerDirSignRef.current = dirSign;
          // "Turn" only commits to sweeping up to AUTO_STEER_MAX_TURN_SWEEP_DEG of the full
          // reflection itself — see that constant's own comment — with "track" picking up pursuit of
          // the real fenceLineRef.theta (set below, unchanged) for whatever's left.
          const fullSweepRad = wrapAngle(prospectiveTarget - poseRef.current.theta);
          const turnSweepRad = Math.sign(fullSweepRad) * Math.min(Math.abs(fullSweepRad), toRad(AUTO_STEER_MAX_TURN_SWEEP_DEG));
          autoSteerTurnTargetThetaRef.current = poseRef.current.theta + turnSweepRad;
          if (freshEngage) autoSteerStallSinceRef.current = null;
          // fencePrevLineRef keeps the *outgoing* line of the previous engagement (if any) around
          // purely for the "turn"-phase map display — the two lines together are the reflection
          // diagram (see the map render). fenceTurnedOutRef/fenceLastCommandedLockRef reset for the
          // new engagement — see the governor's own comment on why acceleration waits for a
          // commanded-lock decrease, not just for "track" phase to start.
          fencePrevLineRef.current = fenceLineRef.current;
          fenceLineRef.current = { anchor: boundaryCrossingPoint(poseRef.current, wall), theta: prospectiveTarget };
          fenceTurnedOutRef.current = false;
          fenceLastCommandedLockRef.current = MAX_LOCK_DEG;
          pursuitHoldStraightRef.current = false;
          // Already within the rollout margin of its own target the instant it would engage (a
          // shallow, near-parallel graze) — "turn" would have nothing to do before immediately handing
          // back to "track" anyway (see the rollout check just below), so skip committing to it at all
          // rather than swinging the wheel over for a single frame first. Falls through to the "track"
          // block below, same as a normal rollout handoff.
          const shallow = Math.abs(toDeg(turnSweepRad)) <= AUTO_STEER_ROLLOUT_MARGIN_DEG;
          fenceAutopilotPhaseRef.current = shallow ? "track" : "turn";
          setFenceAutopilotPhase(fenceAutopilotPhaseRef.current);
          setAutoSteerEverEngaged(true);
        }

        if (fenceAutopilotPhaseRef.current === "turn") {
          const errorDeg = toDeg(wrapAngle(autoSteerTurnTargetThetaRef.current - poseRef.current.theta));

          // Stall give-up — see AUTO_STEER_STALL_GIVEUP_MS's comment above. Watches realizedSpeedKmhRef
          // (what actually got integrated last frame — see its own comment) rather than the
          // governor's commanded nextSpeed/limiting, since an extreme-geometry corner (the box
          // smaller than the turning circle) can pin the g-force-limited crawl speed itself near zero
          // even though the governor never felt the need to actively limit anything.
          const stalled = realizedSpeedKmhRef.current < AUTO_STEER_STALL_SPEED_KMH;
          if (stalled) {
            if (autoSteerStallSinceRef.current == null) autoSteerStallSinceRef.current = t;
          } else {
            autoSteerStallSinceRef.current = null;
          }
          const stalledOut = autoSteerStallSinceRef.current != null && t - autoSteerStallSinceRef.current >= AUTO_STEER_STALL_GIVEUP_MS;
          // "Turn" hands off once it's within AUTO_STEER_ROLLOUT_MARGIN_DEG of its own (possibly
          // capped — see AUTO_STEER_MAX_TURN_SWEEP_DEG) target, *before* actually crossing it — an
          // undershoot, not an overshoot. A real driver winding off a hard lock doesn't hold it to the
          // exact instant they cross their intended line and correct back from the far side; they
          // start rolling the wheel back tangential to it a little early, arriving already easing out.
          // Pure pursuit picks up from there and closes whatever's left of the angle smoothly — see
          // pursuitDeltaFDeg — rather than "turn" itself ever needing to cross the line to know it's
          // done. (Checked as a magnitude, not a one-sided threshold, so a shallow reflection whose
          // full sweep never exceeds the margin still hands off correctly rather than never triggering.)
          const rolledOut = Math.abs(errorDeg) <= AUTO_STEER_ROLLOUT_MARGIN_DEG;

          if (stalledOut) {
            // Genuine two-wall jam — holding full lock harder can't help (see
            // AUTO_STEER_STALL_GIVEUP_MS's comment); give the wheel back rather than sitting on it.
            // The same quiet period a human grabbing the wheel gets (MANUAL_STEER_QUIET_MS) applies
            // here too: without it, the engage check below sees the identical, unchanged geometry one
            // frame later and re-commits to the exact same manoeuvre immediately — not a fresh attempt,
            // just the same failed one again, forever. A real stuck condition (nothing physically
            // changed) won't be fixed by retrying instantly, and this at least gives whoever's watching
            // a stable "control handed back" moment instead of an imperceptible flicker.
            fenceAutopilotPhaseRef.current = null;
            autoSteerStallSinceRef.current = null;
            manualSteerUntilRef.current = t + MANUAL_STEER_QUIET_MS;
            setFenceAutopilotPhase(null);
            setSteerInput(appliedSteerRef.current);
          } else if (rolledOut) {
            fenceAutopilotPhaseRef.current = "track";
            setFenceAutopilotPhase("track");
            // Falls through to the "track" branch below, which picks up pursuit this same frame
            // rather than leaving one frame with no steering command at all.
          } else {
            const target = autoSteerDirSignRef.current * MAX_LOCK_DEG;
            // Owns the rate-limited ramp directly rather than going through setSteerInput/
            // appliedSteerRef's own chase effect — same reason and same pattern as the ML Autopilot
            // effect above (see the "boundary auto-steer" comment for the race this avoids).
            const current = appliedSteerRef.current;
            const diff = target - current;
            const maxStep = steerRampRate(Math.abs(current)) * dt;
            const next = Math.abs(diff) <= maxStep ? target : current + Math.sign(diff) * maxStep;
            appliedSteerRef.current = next;
            setAppliedSteerInput(next);
          }
        }

        if (fenceAutopilotPhaseRef.current === "track") {
          // Same stall give-up as "turn" (see its own comment on why realizedSpeedKmhRef, not the
          // governor's commanded speed) — pure pursuit has no idea the boundary exists at all, so if
          // the reflected line happens to run back toward a wall (a tight corner right after a bounce,
          // most often), the governor's own boundary-distance backstop, or the last-resort boundary
          // clamp beneath it, can pin real progress at 0 indefinitely while pursuit just keeps
          // commanding the same lock, with nothing about that situation ever changing on its own.
          // Sharing the ref with "turn" means a stall that started there and never let up carries its
          // clock over rather than resetting.
          const stalled = realizedSpeedKmhRef.current < AUTO_STEER_STALL_SPEED_KMH;
          if (stalled) {
            if (autoSteerStallSinceRef.current == null) autoSteerStallSinceRef.current = t;
          } else {
            autoSteerStallSinceRef.current = null;
          }
          const stalledOut = autoSteerStallSinceRef.current != null && t - autoSteerStallSinceRef.current >= AUTO_STEER_STALL_GIVEUP_MS;
          if (stalledOut) {
            // See the "turn" branch's own comment on why this also gets the manual quiet period —
            // same reasoning applies here: pursuit's unchanged target line will otherwise re-trigger
            // the identical engage next frame.
            fenceAutopilotPhaseRef.current = null;
            autoSteerStallSinceRef.current = null;
            manualSteerUntilRef.current = t + MANUAL_STEER_QUIET_MS;
            setFenceAutopilotPhase(null);
            setSteerInput(appliedSteerRef.current);
          } else {
            const lookahead = Math.max(PURSUIT_MIN_LOOKAHEAD_M, (speedRef.current / 3.6) * PURSUIT_LOOKAHEAD_TIME_S);
            const deltaFdeg = pursuitDeltaFDeg(poseRef.current, fenceLineRef.current, LfdRef.current, lookahead);
            let target = Math.max(-MAX_LOCK_DEG, Math.min(MAX_LOCK_DEG, -deltaFdeg));
            // Once the bus is essentially already on the line, stop chasing pure pursuit's own
            // fine-convergence noise: its aim-point geometry doesn't converge monotonically to exactly
            // zero as cross-track and heading error both approach zero together — the correction it
            // wants can overshoot the line by a hair and flip sign before settling, a real (if tiny,
            // sub-degree-of-front-lock) S-wiggle visible in the trail right where "track" finishes
            // rolling out. Not the large bang-coast-retry oscillation the three-phase turn/track law
            // already fixed, but a smaller residual of the same shape.
            //
            // Latched with hysteresis (pursuitHoldStraightRef), not a single threshold: this sim has
            // no tyre slip or disturbance model, so a bus already this close to dead-straight-on-the-
            // line has no real drift to correct — holding the wheel dead straight is exactly right,
            // not an approximation — but the residual correction needed to fully close the last hair
            // of heading error decays asymptotically rather than hitting zero, and can sit for whole
            // seconds almost exactly on a single cutoff value. A one-sided deadband there just turns
            // the sub-degree wiggle into a sub-degree *chatter*, flipping in and out of the deadband
            // every frame. Entering on a tight threshold and only releasing on a much looser one means
            // that once satisfied, a little further (very slow) drift doesn't immediately re-trigger it.
            const xtNow = crossTrackDistanceM(poseRef.current, fenceLineRef.current);
            if (pursuitHoldStraightRef.current) {
              if (Math.abs(target) > PURSUIT_DEADBAND_EXIT_DEG || xtNow > PURSUIT_DEADBAND_EXIT_XT_M) {
                pursuitHoldStraightRef.current = false;
              }
            } else if (Math.abs(target) < PURSUIT_DEADBAND_ENTER_DEG && xtNow < PURSUIT_DEADBAND_ENTER_XT_M) {
              pursuitHoldStraightRef.current = true;
            }
            if (pursuitHoldStraightRef.current) target = 0;
            // See fenceTurnedOutRef's declaration and the governor's own comment: latches the instant
            // pursuit's own commanded lock actually starts easing off, rather than the instant "track"
            // merely began — that's what lets the speed cap above hold through whatever's left of the
            // hard part of the correction instead of releasing on the phase label alone.
            if (!fenceTurnedOutRef.current && Math.abs(target) < fenceLastCommandedLockRef.current) {
              fenceTurnedOutRef.current = true;
            }
            fenceLastCommandedLockRef.current = Math.abs(target);
            const current = appliedSteerRef.current;
            const diff = target - current;
            const maxStep = steerRampRate(Math.abs(current)) * dt;
            const next = Math.abs(diff) <= maxStep ? target : current + Math.sign(diff) * maxStep;
            appliedSteerRef.current = next;
            setAppliedSteerInput(next);
          }
        }
      }

      if (nextSpeed !== speedRef.current) {
        speedRef.current = nextSpeed;
        setSpeed(nextSpeed);
      }

      if (speedRef.current > 0) {
        const g = geomRef.current;
        const v = (speedRef.current * 1000) / 3600;
        const omega = g.isStraight ? 0 : v / g.R;
        // Euler-integrated in sub-steps of at most POSE_SUBSTEP_MAX_HEADING each, not one step per
        // frame: at speed on full lock a single frame can turn the bus 6-12° (more if the frame
        // rate drops), and one straight Euler step per frame made the bus's own path — and so the
        // trail, which records it — a visibly faceted polygon. Every sub-step is offered to the
        // trail sampler so it can place samples at its own heading spacing, not frame spacing.
        const substeps = Math.max(1, Math.ceil(Math.abs(omega * dt) / POSE_SUBSTEP_MAX_HEADING));
        const h = dt / substeps;
        let next = poseRef.current;
        for (let i = 0; i < substeps; i++) {
          next = {
            x: next.x + v * h * Math.cos(next.theta),
            y: next.y + v * h * Math.sin(next.theta),
            theta: next.theta + omega * h,
          };
          if (i < substeps - 1) maybeSampleTrail(next, g);
        }
        realizedSpeedKmhRef.current = speedRef.current;
        // Trail mode no longer clamps position to the boundary square — the bus can actually drive
        // out (see allBodyCornersOutside's own comment). What replaces the hard clamp: the moment
        // every body corner has left the square (a mid-turn overhang past one edge is tolerated —
        // only a complete exit counts), force-cancel whatever Fence Autopilot phase was running and
        // auto-brake to a stop, same mechanism as a Page Down press. fullyOutsideBoundaryRef makes
        // this a one-shot trigger on the outside-transition rather than re-armed every frame the bus
        // remains outside, so the driver can immediately override it with the throttle (ArrowUp
        // already clears autoBrakeRef.current, same as it does for a real Page Down) instead of
        // fighting a continuously-reasserted auto-brake while driving back toward the box.
        if (trailModeRef.current && fenceAutopilotEnabledRef.current) {
          const fullyOutside = allBodyCornersOutside(next, g.bodyCorners, trailBoundHalfRef.current);
          if (fullyOutside && !fullyOutsideBoundaryRef.current) {
            forceCancelFenceAutopilot();
            if (!brakeHeldRef.current && !autoBrakeRef.current) brakeHeldSinceRef.current = t;
            autoBrakeRef.current = true;
          }
          fullyOutsideBoundaryRef.current = fullyOutside;
        }
        poseRef.current = next;
        setPose(next);
        maybeSampleTrail(next, g);
      } else {
        realizedSpeedKmhRef.current = 0;
      }
      rafRef.current = requestAnimationFrame(step);
    }
    rafRef.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafRef.current);
  }, []);

  // Handbrake sound effects: keyed on "at rest" as a boolean rather than on `speed` directly, so
  // this only re-runs on the rest/moving transition, not on every fractional-km/h change while
  // driving. Coming to rest arms a 2s timer (cancelled if the bus moves again before it fires); if
  // that timer fires, the handbrake is considered engaged and stays that way until the bus next
  // pulls away, at which point the release sound plays. Moving off again before the 2s is up means
  // the handbrake was never actually set, so no release sound plays for that stop.
  const atRest = speed === 0;
  useEffect(() => {
    if (atRest) {
      const timer = setTimeout(() => {
        handbrakeEngagedRef.current = true;
        playSound(SOUND_HANDBRAKE_ON);
      }, HANDBRAKE_ENGAGE_DELAY_MS);
      return () => clearTimeout(timer);
    }
    if (handbrakeEngagedRef.current) {
      handbrakeEngagedRef.current = false;
      playSound(SOUND_HANDBRAKE_RELEASE);
    }
  }, [atRest]);

  // The auto-blend near straight-ahead (below) is already smooth by construction — it's a
  // continuous function of the steering angle, which itself moves in small steps. What needs an
  // explicit animated pan is only a genuine mode switch (the Bus/Circle button). Outside of that
  // short transition, the camera tracks its target exactly every frame — no drift, no lag — so a
  // circle centre stays pinned dead-centre while turning, and bus-centric tracks the bus exactly.
  // 'A'/'M' (below) are just two more entries in this same function, not a separate override system:
  // "trail" fits the recorded trail's bounds (plus the current pose, so it never excludes the bus
  // itself even if the trail is short or off) and "grid" fits the current S/M/L boundary square —
  // both recomputed fresh on every call, so they track live exactly like "bus"/"close" do, rather
  // than freezing a snapshot at the moment the key was pressed.
  // Synced here, ahead of the view computation, since the 'trail' fit view reads its bounds.
  const trailCache = trailMode ? (trailCacheRef.current = syncTrailCache(trailCacheRef.current, trailRef.current, geom)) : null;
  function computeEffectiveView(mode) {
    if (mode === "close") return computeView(geom, pose, "close", vbSize); // 'B' key — its own fixed framing, no bus/circle blend
    if (mode === "trail") {
      // Fits the whole body footprint — every recorded sample's body corners plus the bus where it
      // is now — not just the drive-axle path, which left the nose/tail overhang at the trail's
      // ends hanging off the map edge. Corner bounds are accumulated incrementally in the trail
      // cache (see syncTrailCache) rather than recomputed from every sample each frame.
      const corners = trailBodyCorners(geom).map((c) => poseTransform(c, pose));
      const b = trailMode && trailCache ? { ...trailCache.bounds } : { xMin: Infinity, xMax: -Infinity, yMin: Infinity, yMax: -Infinity };
      for (const p of corners) {
        if (p.x < b.xMin) b.xMin = p.x;
        if (p.x > b.xMax) b.xMax = p.x;
        if (p.y < b.yMin) b.yMin = p.y;
        if (p.y > b.yMax) b.yMax = p.y;
      }
      return fitBoundsView(b, vbSize, MARGIN);
    }
    if (mode === "grid") {
      const h = trailBoundHalf;
      return fitBoundsView({ xMin: -h, xMax: h, yMin: -h, yMax: h }, vbSize, MARGIN);
    }
    const busView = computeView(geom, pose, "bus", vbSize);
    if (mode === "bus") return busView;
    const circleView = computeView(geom, pose, "circle", vbSize);
    const t = Math.max(0, Math.min(1, (3 - Math.abs(geom.deltaFdeg)) / 3));
    const lerp = (a, b) => a + (b - a) * t;
    return {
      scale: lerp(circleView.scale, busView.scale),
      originX: lerp(circleView.originX, busView.originX),
      originY: lerp(circleView.originY, busView.originY),
    };
  }

  const targetView = computeEffectiveView(viewMode);

  const [transition, setTransition] = useState(null); // { fromMode, fromZoom, startTime } | null — fromZoom is null unless the switch also resets zoom
  const [transitionT, setTransitionT] = useState(1);
  const TRANSITION_MS = 450;

  // Recenter transition: unlike the bus/circle mode switch above (which recomputes its "from" view
  // live off current pose, since that pose keeps changing mid-turn), Recenter jumps pose straight
  // back to the origin and resets zoom, so there's nothing live left to recompute "from" — instead
  // this freezes a snapshot of whatever was on screen right before the click and eases from that
  // fixed snapshot toward the reset (pose-centred, zoom=1) view.
  const [recenterTransition, setRecenterTransition] = useState(null); // { fromView, startTime } | null
  const [recenterT, setRecenterT] = useState(1);

  // `newZoom`, when given, also resets the manual scroll-wheel zoom as part of the same eased
  // transition (see zoomFactor below) instead of snapping it. The fit views ('A' trail, 'M' grid)
  // pass 1: their framing is computed to fit exactly, and any leftover zoom (200% on load) would
  // otherwise multiply it straight back out of frame. Re-pressing the key for the mode already
  // showing still resets the zoom, so it doubles as "re-fit after wheel-zooming".
  function selectViewMode(newMode, newZoom) {
    const zoomChanges = newZoom != null && newZoom !== zoom;
    if (newMode === viewMode && !zoomChanges) return;
    setTransition({ fromMode: viewMode, fromZoom: zoomChanges ? zoom : null, startTime: performance.now() });
    setTransitionT(0);
    setViewMode(newMode);
    if (zoomChanges) setZoom(newZoom);
  }
  // Redefined every render, so mirrored into a ref for the keydown effect below (mounted once) to
  // call the always-current version — same reason the drive loop reads refs instead of closed-over
  // state. 'A'/'M'/'B' all just call this with "trail"/"grid"/"close" (plus their zoom reset).
  const selectViewModeRef = useRef(selectViewMode);
  selectViewModeRef.current = selectViewMode;

  useEffect(() => {
    if (!transition) return;
    let raf;
    function step(now) {
      const t = Math.min(1, (now - transition.startTime) / TRANSITION_MS);
      setTransitionT(t);
      if (t < 1) raf = requestAnimationFrame(step);
      else setTransition(null);
    }
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [transition]);

  useEffect(() => {
    if (!recenterTransition) return;
    let raf;
    function step(now) {
      const t = Math.min(1, (now - recenterTransition.startTime) / TRANSITION_MS);
      setRecenterT(t);
      if (t < 1) raf = requestAnimationFrame(step);
      else setRecenterTransition(null);
    }
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [recenterTransition]);

  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  const autoView = transition
    ? (() => {
        const fromView = computeEffectiveView(transition.fromMode);
        const eased = easeInOutCubic(transitionT);
        return {
          scale: fromView.scale + (targetView.scale - fromView.scale) * eased,
          originX: fromView.originX + (targetView.originX - fromView.originX) * eased,
          originY: fromView.originY + (targetView.originY - fromView.originY) * eased,
        };
      })()
    : targetView;

  // Mouse-wheel zoom: a plain multiplier on top of the auto-computed view, applied about the
  // viewBox centre (not the cursor) — the camera is already tracking the point that matters (bus
  // position or turn centre) dead-centre every frame, so zooming around that same centre keeps it
  // there rather than fighting the auto-framing. Persists independently of steering/pose/mode.
  // While a mode transition that also resets the zoom is running (see selectViewMode), the zoom
  // eases from its old value in step with the framing, so the camera moves once, smoothly.
  const zoomFactor = transition && transition.fromZoom != null
    ? transition.fromZoom + (zoom - transition.fromZoom) * easeInOutCubic(transitionT)
    : zoom;
  const zoomedView = {
    scale: autoView.scale * zoomFactor,
    originX: vbSize.w / 2 + (autoView.originX - vbSize.w / 2) * zoomFactor + pan.x,
    originY: vbSize.h / 2 + (autoView.originY - vbSize.h / 2) * zoomFactor + pan.y,
  };

  // Full reset: bus back to its start pose, trail cleared, zoom/pan back to defaults (eased).
  function resetAll(startTheta) {
    const home = typeof startTheta === "number" ? { x: 0, y: 0, theta: startTheta } : homePose();
    setRecenterTransition({ fromView: displayedView, startTime: performance.now() });
    setRecenterT(0);
    poseRef.current = home; // drive loop runs continuously — resync it directly, not just the state
    setPose(home);
    driveToTargetRef.current = null; // stop the bus too, so it doesn't drive straight back out
    autoBrakeRef.current = false;
    setSpeed(0);
    exitMlAutopilot();
    forceCancelFenceAutopilot();
    setSteerInput(0); // wheels straight, applied instantly (no ramp back from the old lock)
    steerTargetRef.current = 0;
    appliedSteerRef.current = 0;
    setAppliedSteerInput(0);
    setZoom(DEFAULT_ZOOM);
    setPan({ x: 0, y: 0 });
    clearTrail();
    setResetPrompt(null);
  }

  // Recenter blends in on top of everything else: pose/zoom have already reset by the time this
  // runs (see the Recenter button below), so zoomedView above is already the resting target —
  // this just eases the camera into it from the frozen pre-click snapshot instead of snapping.
  const displayedView = recenterTransition
    ? (() => {
        const fv = recenterTransition.fromView;
        const eased = easeInOutCubic(recenterT);
        return {
          scale: fv.scale + (zoomedView.scale - fv.scale) * eased,
          originX: fv.originX + (zoomedView.originX - fv.originX) * eased,
          originY: fv.originY + (zoomedView.originY - fv.originY) * eased,
        };
      })()
    : zoomedView;

  // ---------- build drawable points ----------
  const bodyStatic = ["FL", "FR", "RR", "RL"].map((k) => geom.bodyCorners[k]);
  const bodyWorld = bodyStatic.map((p) => poseTransform(p, pose));
  const bodyScreen = bodyWorld.map((p) => toScreen(displayedView, p));

  // Head/tail lights and driver marker — fixed body detail, chassis-local, no steer angle of
  // their own (angle 0 in wheelStaticCorners), just carried through the vehicle's pose like the
  // body corners above.
  const halfWbody = geom.Wb / 2;
  const HEADLIGHT_INBOARD_OFFSET = 0.4; // metres, inner pair relative to outer pair
  const lightCenters = {
    headL: { x: geom.Lfd + geom.Fo - 0.12, y: halfWbody - 0.22 },
    headR: { x: geom.Lfd + geom.Fo - 0.12, y: -(halfWbody - 0.22) },
    headL2: { x: geom.Lfd + geom.Fo - 0.12, y: halfWbody - 0.22 - HEADLIGHT_INBOARD_OFFSET },
    headR2: { x: geom.Lfd + geom.Fo - 0.12, y: -(halfWbody - 0.22 - HEADLIGHT_INBOARD_OFFSET) },
    tailL: { x: -(geom.Ldt + geom.Ro) + 0.12, y: halfWbody - 0.22 },
    tailR: { x: -(geom.Ldt + geom.Ro) + 0.12, y: -(halfWbody - 0.22) },
  };
  const lightScreens = Object.fromEntries(
    Object.entries(lightCenters).map(([key, center]) => [
      key,
      wheelStaticCorners(center, 0, 0.1, 0.16).map((p) => toScreen(displayedView, poseTransform(p, pose))),
    ])
  );

  // Forward-heading arrow: a short fixed-length marker mounted right at the front of the body, on
  // the chassis centreline (y=0) — always shown, independent of trail mode, as a simple "which way
  // is forward" indicator distinct from the (much longer) trail-preview centreline.
  const ARROW_LEN = 2.7, ARROW_HEAD_LEN = 0.4, ARROW_HEAD_HALF_W = 0.22;
  const arrowBaseX = geom.Lfd + geom.Fo;
  const arrowScreen = {
    base: toScreen(displayedView, poseTransform({ x: arrowBaseX, y: 0 }, pose)),
    tip: toScreen(displayedView, poseTransform({ x: arrowBaseX + ARROW_LEN, y: 0 }, pose)),
    headL: toScreen(displayedView, poseTransform({ x: arrowBaseX + ARROW_LEN - ARROW_HEAD_LEN, y: ARROW_HEAD_HALF_W }, pose)),
    headR: toScreen(displayedView, poseTransform({ x: arrowBaseX + ARROW_LEN - ARROW_HEAD_LEN, y: -ARROW_HEAD_HALF_W }, pose)),
  };
  // Driver sits at the front-offside corner, ahead of the front axle — this fleet is
  // right-hand-drive (Australian), and the driver's position is forward of the front wheels.
  // Icon is the supplied artwork (DRIVER_ICON_IMG above), sized from a fixed real-world width so
  // it scales with the vehicle and view zoom like the mirror/lights, rather than staying a fixed
  // screen size.
  const driverLocal = { x: geom.Lfd + geom.Fo - 1.18, y: -(halfWbody - 0.4) };
  const driverScreen = toScreen(displayedView, poseTransform(driverLocal, pose));
  const DRIVER_ICON_WORLD_W = 0.6875; // metres (0.55 * 1.25)
  const driverIconScreenW = DRIVER_ICON_WORLD_W * displayedView.scale;
  const driverIconScreenH = driverIconScreenW * (DRIVER_ICON_PX_H / DRIVER_ICON_PX_W);

  // Nearside mirror — mounted at the front-nearside body corner, angled backward and outward
  // along the nearside edge. The centre is only pushed out 70% of the half-length (rather than a
  // full half-length), so ~15% of the arm sits back over the corner instead of starting flush at it.
  const mirrorAngle = toRad(125);
  const mirrorHalfLen = 0.3, mirrorHalfW = 0.06;
  const mirrorMount = { x: geom.Lfd + geom.Fo, y: halfWbody };
  const mirrorCenter = {
    x: mirrorMount.x + Math.cos(mirrorAngle) * mirrorHalfLen * 0.7,
    y: mirrorMount.y + Math.sin(mirrorAngle) * mirrorHalfLen * 0.7,
  };
  const mirrorScreen = wheelStaticCorners(mirrorCenter, mirrorAngle, mirrorHalfLen, mirrorHalfW).map((p) =>
    toScreen(displayedView, poseTransform(p, pose))
  );

  // Offside mirror — short, mounted at the body edge a short distance ahead of the driver, angled
  // almost straight out (near-perpendicular to the body) rather than swept back like the nearside one.
  const mirrorOAngle = toRad(-95);
  const mirrorOHalfLen = 0.16, mirrorOHalfW = 0.05;
  const mirrorOMount = { x: driverLocal.x + 0.40, y: -halfWbody };
  const mirrorOCenter = {
    x: mirrorOMount.x + Math.cos(mirrorOAngle) * mirrorOHalfLen * 0.7,
    y: mirrorOMount.y + Math.sin(mirrorOAngle) * mirrorOHalfLen * 0.7,
  };
  const mirrorOScreen = wheelStaticCorners(mirrorOCenter, mirrorOAngle, mirrorOHalfLen, mirrorOHalfW).map((p) =>
    toScreen(displayedView, poseTransform(p, pose))
  );

  const { driveL, driveR } = geom.wheelCenters;
  const wheelDefs = [
    { key: "w1", num: 1, center: geom.wheelCenters.frontL, angle: geom.deltaF, color: COL.front },
    { key: "w2", num: 2, center: geom.wheelCenters.frontR, angle: geom.deltaF, color: COL.front },
    { key: "w3", num: 3, center: { x: driveL.x, y: driveL.y + DUAL_GAP / 2 }, angle: 0, color: COL.drive, dual: true },
    { key: "w4", num: 4, center: { x: driveL.x, y: driveL.y - DUAL_GAP / 2 }, angle: 0, color: COL.drive, dual: true },
    { key: "w5", num: 5, center: { x: driveR.x, y: driveR.y + DUAL_GAP / 2 }, angle: 0, color: COL.drive, dual: true },
    { key: "w6", num: 6, center: { x: driveR.x, y: driveR.y - DUAL_GAP / 2 }, angle: 0, color: COL.drive, dual: true },
    // wheels 7/8 (tag axle) don't exist on a rigid
    ...(isRigid ? [] : [
      { key: "w7", num: 7, center: geom.wheelCenters.tagL, angle: geom.appliedDeltaT, color: COL.tag },
      { key: "w8", num: 8, center: geom.wheelCenters.tagR, angle: geom.appliedDeltaT, color: COL.tag },
    ]),
  ];

  // Labels sit directly beside each wheel. The offset point is defined in the wheel's own local
  // frame (rotated by its steer angle) and then carried through the exact same animation/rotation
  // pipeline as the wheel's own corners — so it stays adjacent to the tyre whether the wheel is
  // steered or the vehicle is mid-turn, instead of drifting around it. Odd numbers sit on one side,
  // even numbers the other. Badge text itself is never rotated, so the numbers stay upright.
  const wheelScreens = wheelDefs.map((w) => {
    const staticCorners = wheelStaticCorners(w.center, w.angle);
    const worldCorners = staticCorners.map((p) => poseTransform(p, pose));
    const centerWorld = poseTransform(w.center, pose);
    const centerScreen = toScreen(displayedView, centerWorld);

    const hero = w.num === 3 || w.num === 6;
    const offsetDist = w.dual ? (hero ? 0.82 : 0.56) : 0.75;
    const sign = w.num % 2 === 1 ? 1 : -1;
    const localOffset = rotatePt({ x: 0, y: sign * offsetDist }, w.angle); // rotate with the wheel's own steer angle
    const labelStatic = { x: w.center.x + localOffset.x, y: w.center.y + localOffset.y };
    const labelWorld = poseTransform(labelStatic, pose); // then carry through vehicle pose
    const labelScreen = toScreen(displayedView, labelWorld);

    return { ...w, screen: worldCorners.map((p) => toScreen(displayedView, p)), centerScreen, labelScreen };
  });

  // ghost (locked-straight) tag wheel outline when scrub is present
  const showScrubGhost = !geom.isStraight && Math.abs(geom.scrubDeg) > 0.4;
  const ghostWheels = showScrubGhost
    ? ["tagL", "tagR"].map((key) => {
        const center = geom.wheelCenters[key];
        const staticCorners = wheelStaticCorners(center, geom.idealDeltaT);
        const worldCorners = staticCorners.map((p) => poseTransform(p, pose));
        return { key, screen: worldCorners.map((p) => toScreen(displayedView, p)) };
      })
    : [];

  const Cscreen = geom.C ? toScreen(displayedView, poseTransform(geom.C, pose)) : null;

  // circle radii in screen px
  const R_outer_px = geom.isStraight ? 0 : geom.outerRadius * displayedView.scale;
  const R_pivot_px = geom.isStraight ? 0 : Math.abs(geom.R) * displayedView.scale;
  const innerSide = geom.R > 0 ? "L" : "R";
  const outerSide = geom.R > 0 ? "R" : "L"; // the side away from the turn centre
  const R_tagInner_px = geom.isStraight || isRigid ? 0 : geom.radii["tag" + innerSide] * displayedView.scale;
  const R_w3_px = geom.isStraight ? 0 : geom.radii.w3 * displayedView.scale;
  const R_w6_px = geom.isStraight ? 0 : geom.radii.w6 * displayedView.scale;
  const R_frontOuterWheel_px = geom.isStraight ? 0 : geom.frontOuterWheelRadius * displayedView.scale;
  const R_bandOuter_px = Math.max(R_w3_px, R_w6_px, R_frontOuterWheel_px);
  const R_bandInner_px = Math.min(R_w3_px, R_w6_px);
  const tailCorner = "R" + (geom.R > 0 ? "R" : "L"); // rear corner on the outside of the curve
  const R_tailSwing_px = geom.isStraight ? 0 : geom.radii[tailCorner] * displayedView.scale;
  const R_tagOuter_px = geom.isStraight ? 0 : geom.radii["tag" + outerSide] * displayedView.scale;
  const R_frontWheelOuter_px = geom.isStraight ? 0 : geom.radii["front" + outerSide] * displayedView.scale;
  const R_frontCorner_px = geom.isStraight ? 0 : geom.radii["F" + outerSide] * displayedView.scale;

  // Straight-case (radius infinite): every swept circle degenerates into a pair of parallel lines
  // at the point's fixed lateral offset from the centreline, so the same reference features are
  // drawn as straight bands/lines instead of vanishing.
  const halfT_s = geom.Tw / 2, halfW_s = geom.Wb / 2;
  const w3Y = halfT_s + DUAL_GAP / 2;
  const w6Y = -(halfT_s + DUAL_GAP / 2);
  const frontWheelMaxY_s = halfT_s + WHEEL_HALF_W; // angle is 0 when straight, so no rotation widening
  const bandHalfY = Math.max(Math.abs(w3Y), Math.abs(w6Y), frontWheelMaxY_s);

  // Trail: one solid line per wheel track (1, 2, 3, 6) plus the body swept area, from accumulated
  // world-space pose samples. trailRef is a plain ref (mutated in the drive loop, see
  // maybeSampleTrail); trailVersion state is bumped per sample purely to force a re-render.
  //
  // Perf: everything is built incrementally in WORLD coordinates (syncTrailCache — only new
  // samples are processed, in ~25m chunks whose finished elements never change) and placed on
  // screen by one SVG transform, so per-frame work doesn't grow with trail length. The transform is
  // exactly toScreen as a matrix: screenX = originX - y*scale, screenY = originY - x*scale.
  const trailSamples = trailRef.current;
  const trailWorldTransform = `matrix(0 ${-displayedView.scale} ${-displayedView.scale} 0 ${displayedView.originX} ${displayedView.originY})`;
  // Live caps: last recorded sample -> current pose, redrawn every frame so the trail reaches the
  // bus between samples (up to TRAIL_MAX_SPACING apart on a straight). Skipped while recording is
  // paused (bus outside the mapped area): `pose` is then nowhere near the last sample.
  const lastTrailSample = trailSamples[trailSamples.length - 1];
  const showTrailCap = trailMode && lastTrailSample && !trailPaused;
  const bodyCapD = showTrailCap ? trailHullPathD(trailBodyCorners(geom), samplePose(lastTrailSample), pose) : null;
  const sweptCapD = showTrailCap ?trailWheelSweptPathD(trailWheels(geom), samplePose(lastTrailSample), pose) : null;

  // Preview: unfilled lines only, no shaded corridor — a dashed centreline (the drive axle's own
  // path, dash-dot-dash) plus dotted front wheel tracks (more transparent since they're the
  // finer-grained detail), all ending on the shared 10 m-beyond-the-nose line (see below).
  // The swept-path arcs below end on the same line. Recomputed fresh each render from
  // live pose/geom rather than accumulated like the cured trail below — always shown in trail mode
  // (not gated on actively driving), since it's the only useful trail content before any history
  // exists (see docs/trail-display-mode.md open questions).
  // projectPosesForward already handles isStraight itself (a straight bounded-length projection
  // instead of an arc), so these preview lines stay on and just go straight — it's only the
  // *unbounded* (±1000m) straight-case reference lines below (pathOuter/pathInner/tailSwing/w3/w6)
  // that get suppressed in trail mode, since those duplicate the non-trail view rather than preview
  // anything.
  //
  // Every look-ahead (centreline, front wheel tracks, wheel 3/6, and the rings below) ends on ONE
  // shared line: the line the front-centre of the bus reaches after travelling
  // LOOKAHEAD_BEYOND_FRONT_M (10 m) — i.e. the look-ahead reaches 10 m beyond the nose. Each path
  // runs from its own current position to that line. Turning, the line is radial (a fixed angle
  // round C ahead of the drive axle); straight, it is a cross-line 10 m past the front bumper.
  const lookAheadFrontX = geom.Lfd + geom.Fo;
  // angle a chassis point is ahead of the drive axle round C, along the direction of travel
  const aheadAngle = (p) => Math.sign(geom.R) * Math.atan2(p.y - geom.R, p.x) + Math.PI / 2;
  // bus rotation (rad) / travel (m) still to go before chassis point p reaches the shared end line
  const lookAheadRotation = (p) => {
    if (geom.isStraight) return 0;
    const line = aheadAngle({ x: lookAheadFrontX, y: 0 }) + LOOKAHEAD_BEYOND_FRONT_M / Math.hypot(lookAheadFrontX, geom.R);
    return Math.max(0, line - aheadAngle(p));
  };
  const lookAheadTravel = (p) =>
    geom.isStraight ? Math.max(0, lookAheadFrontX + LOOKAHEAD_BEYOND_FRONT_M - p.x) : lookAheadRotation(p) * Math.abs(geom.R);
  const previewAxleHalfW = singleAxleBandHalfWidth(geom.Tw);
  // Look-aheads (centreline, front 1/2 tracks, wheel 3/6, outer and tag-inner paths, tail swing,
  // and the front-overhang/tail-swing dimension lines) can be hidden in trail mode via the Look-ahead button.
  // Outside trail mode they're the main swept-path reference circles, so always shown there. The
  // turn centre stays.
  const lookAheads = !trailMode || showLookAhead;
  // Reference rings/lines (outer envelope, pivot, tag-inner, tail swing, wheel 3/6 paths). In trail
  // mode they're the look-aheads; otherwise the default view is the clean two-area teaching view
  // (swept body + swept wheelbase, below) and these only appear with the Construction toggle.
  const showRefRings = trailMode ? lookAheads : showGeom;
  // Static swept areas (non-trail): body envelope = innermost point of the inner body edge (it's
  // nearest the turn centre level with the drive axle) out to the furthest body corner; wheel
  // envelope = the existing off-tracking band (inner of wheels 3/6 out to the front outer wheel).
  const R_bodyOuter_px = geom.isStraight ? 0 : Math.max(geom.radii.FL, geom.radii.FR, geom.radii.RL, geom.radii.RR) * displayedView.scale;
  const R_bodyInner_px = geom.isStraight ? 0 : Math.max(0, Math.abs(geom.R) - geom.Wb / 2) * displayedView.scale;
  const annulusD = (rOut, rIn) =>
    `M ${Cscreen.x - rOut} ${Cscreen.y} A ${rOut} ${rOut} 0 1 0 ${Cscreen.x + rOut} ${Cscreen.y} A ${rOut} ${rOut} 0 1 0 ${Cscreen.x - rOut} ${Cscreen.y} Z ` +
    `M ${Cscreen.x - rIn} ${Cscreen.y} A ${rIn} ${rIn} 0 1 0 ${Cscreen.x + rIn} ${Cscreen.y} A ${rIn} ${rIn} 0 1 0 ${Cscreen.x - rIn} ${Cscreen.y} Z`;
  const bodySweptFill = mapImage ? COL.mapBodyTrail : COL.bodyTrail;
  const bodySweptOpacity = mapImage ? 0.5 : 0.14;
  function previewLinePoints(poses, offsetX, offsetY) {
    return poses.map((p) => toScreen(displayedView, poseTransform({ x: offsetX, y: offsetY }, p))).map((s) => `${s.x},${s.y}`).join(" ");
  }
  // polyline for the path traced by chassis point (x, y), from where it is now to the shared end line
  const previewPathPoints = (x, y) =>
    trailMode ? previewLinePoints(projectPosesForward(pose, geom, lookAheadTravel({ x, y }), LOOKAHEAD_STEPS), x, y) : null;
  const previewCentrelinePoints = previewPathPoints(0, 0);
  const previewFrontLeftPoints = previewPathPoints(geom.Lfd, previewAxleHalfW);
  const previewFrontRightPoints = previewPathPoints(geom.Lfd, -previewAxleHalfW);

  // Below, in trail mode the swept-path reference circles (outer envelope, pivot, tag-inner,
  // tail-swing, w3/w6) are drawn as short look-ahead arcs instead of full circles. Each arc has to
  // start from that specific point's own current position — not a shared reference angle (the drive
  // axle's, say) — otherwise an arc for a point well ahead of or offset from the drive axle (the
  // outer front corner especially) starts short of, or behind, where that point actually is right
  // now, rather than running only forward from it.
  function ringStartAngle(chassisPt) {
    const s = toScreen(displayedView, poseTransform(chassisPt, pose));
    return Math.atan2(s.y - Cscreen.y, s.x - Cscreen.x);
  }
  // Each ring sweeps from its own start point to the shared end line (see lookAheadRotation above:
  // 10 m beyond the nose), so every look-ahead ends together.
  function ringWorldSweep(r_m, chassisPt) {
    return lookAheadRotation(chassisPt || { x: 0, y: 0 }) * Math.sign(geom.R);
  }
  // arcOpacity, when given, overrides props.opacity for the trail-mode arc only — the full circle
  // (Circle-view / trail off) keeps its normal brightness, but as a "look-ahead" arc it reads as
  // too bright at full opacity, particularly wheels 3/6's solid core line.
  function sweptRing(r_px, r_m, chassisPt, props, arcOpacity) {
    return trailMode
      ? <path d={arcPathFromWorldSweep(Cscreen.x, Cscreen.y, r_px, ringStartAngle(chassisPt), ringWorldSweep(r_m, chassisPt))} fill="none" {...props} opacity={arcOpacity ?? props.opacity} />
      : <circle cx={Cscreen.x} cy={Cscreen.y} r={r_px} fill="none" {...props} />;
  }

  // grid pattern step
  const gridMeters = geom.isStraight ? geom.straightHalfExtent / 6 : Math.min(geom.outerRadius, 40) / 7;
  const niceSteps = [0.5, 1, 2, 2.5, 5, 10, 20];
  const gridStep = niceSteps.reduce((best, s) => (Math.abs(s - gridMeters) < Math.abs(best - gridMeters) ? s : best), niceSteps[0]);
  const gridPx = Math.max(gridStep * displayedView.scale, 8);

  const fmt = (v, d = 1) => (v == null ? "—" : v.toFixed(d));

  return (
    <div style={{ background: COL.bg, minHeight: "100%", width: "100%", fontFamily: "'Barlow Condensed', sans-serif", color: COL.text, paddingBottom: 24 }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@400;500;600;700&family=Space+Mono:wght@400;700&display=swap');
        input[type=range]{ -webkit-appearance:none; background:transparent; }
        input[type=range]::-webkit-slider-runnable-track{ height:3px; background:rgba(200,225,245,0.22); border-radius:2px; }
        input[type=range]::-webkit-slider-thumb{ -webkit-appearance:none; margin-top:-6px; width:15px; height:15px; border-radius:2px; background:var(--thumb,#ffb937); border:1px solid #0b1c30; }
        input[type=range]::-moz-range-track{ height:3px; background:rgba(200,225,245,0.22); border-radius:2px; }
        input[type=range]::-moz-range-thumb{ width:14px; height:14px; border-radius:2px; background:#ffb937; border:1px solid #0b1c30; }
        input[type=range].slider-thumb-lg::-webkit-slider-thumb{ width:24px; height:24px; margin-top:-11px; }
        input[type=range].slider-thumb-lg::-moz-range-thumb{ width:23px; height:23px; }
        .btn{ font-family:'Barlow Condensed',sans-serif; text-transform:uppercase; letter-spacing:0.6px; font-size:15px; padding:8px 12px; border-radius:3px; border:1px solid rgba(200,225,245,0.25); background:rgba(200,225,245,0.04); color:#eaf2f8; cursor:pointer; }
        .btn:active{ transform:translateY(1px); }
        select.btn option{ background:#14202b; color:#eaf2f8; text-transform:none; }
        .btnOn{ background:#ffb937; color:#0b1c30; border-color:#ffb937; font-weight:600; }
        .btnFloat:not(.btnOn){ background:rgba(11,28,48,0.9); border-color:rgba(200,225,245,0.35); }
        .btn:disabled{ opacity:0.35; cursor:not-allowed; }
        .btn:disabled:active{ transform:none; }
      `}</style>

      {/* header */}
      <div style={{ padding: "4px 12px 3px", borderBottom: "1px solid rgba(200,225,245,0.12)", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <div>
          <div style={{ fontSize: 11, letterSpacing: 1.5, color: COL.tag, textTransform: "uppercase" }}>Plan View Study · Rev A</div>
          <div style={{ fontSize: 19, fontWeight: 600, letterSpacing: 0.3 }}>{isRigid ? "2-Axle Steer / Rigid" : "3-Axle Steer / Tag Articulation"}</div>
          <div style={{ fontSize: 12, color: COL.textDim, marginTop: 1, lineHeight: 1.25 }}>
            {isRigid
              ? "Front axle steers, rear (drive) axle fixed and is the pivot reference — no tag axle. Pick a vehicle from the dropdown, or adjust the geometry sliders for a different spec."
              : "Front axle steers, drive axle fixed (pivot reference), tag axle counter-steers. Default dimensions match a 14.5 m tag-axle bus (2.48 m wide, excl. mirrors) — adjust the geometry sliders for a different spec."}
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
          <select className="btn" value={vehicleId} onChange={(e) => selectVehicle(e.target.value)} title="Choose the vehicle: sets the axle layout (tag or rigid) and the geometry sliders. Switching restarts the bus at its start position and clears the trail" style={{ fontSize: 13, padding: "6px 10px", textTransform: "none" /* .btn uppercases; the open list can't be, so keep closed + open the same */ }}>
            {VEHICLE_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            {vehicleId === "custom" && <option value="custom" disabled>Custom geometry</option>}
          </select>
          <button className="btn" onClick={handleSave} title="Save the current map (trail + position) and bus configuration to a file" style={{ fontSize: 13, padding: "6px 10px" }}>
            Save
          </button>
          <button className="btn" onClick={() => fileInputRef.current && fileInputRef.current.click()} title="Load a previously saved map and bus configuration from a file" style={{ fontSize: 13, padding: "6px 10px" }}>
            Load
          </button>
          <input ref={fileInputRef} type="file" accept="application/json,.json" onChange={handleLoadFile} style={{ display: "none" }} />
          <button className="btn" onClick={() => mapImageInputRef.current && mapImageInputRef.current.click()} title="Upload a site plan image (PNG/JPEG/WebP) from this computer to drive over. Scale: two magenta (#FF00FF) marks a known distance apart, else a filename tag like name@25mm.png, else you're asked for its width. Optional start: a cyan (#00FFFF) mark where the bus starts and a yellow (#FFFF00) mark in the direction it faces" style={{ fontSize: 13, padding: "6px 10px" }}>
            Upload Site Plan
          </button>
          {SITE_PLAN_LIBRARY.length > 0 && (
            <select className="btn" value="" onChange={handleLoadLibraryPlan} title="Load a site plan from the built-in library (images in TagSimSteer/site-plans/ when the app was built) — scaled and positioned exactly like an imported file" style={{ fontSize: 13, padding: "6px 10px" }}>
              <option value="" disabled>Site plan library…</option>
              {SITE_PLAN_LIBRARY.map((p) => (
                <option key={p.url} value={p.url}>{p.name.replace(/\.[^.]+$/, "").replace(/\s*=\s*\d+(?:\.\d+)?\s*(?:mm|cm|m)$/i, "")}</option>
              ))}
            </select>
          )}
          {mapImage && (
            <button className="btn" onClick={() => { replaceMapImage(null); clearLastSitePlan(); }} title="Remove the imported site plan" style={{ fontSize: 13, padding: "6px 10px" }}>
              Clear Site Plan
            </button>
          )}
          <input ref={mapImageInputRef} type="file" accept="image/png,image/jpeg,image/webp" onChange={handleLoadMapImage} style={{ display: "none" }} />
          {/* Standalone wheel/pedal tester (public/input-tester.html). BASE_URL prefix for the same
              GitHub Pages subpath reason as the sound files — see SOUND_HORN. */}
          <a className="btn" href={import.meta.env.BASE_URL + "input-tester.html"} target="_blank" rel="noopener" title="Open the steering wheel / pedal input tester in a new tab" style={{ fontSize: 13, padding: "6px 10px", textDecoration: "none" }}>
            Input Tester
          </a>
        </div>
      </div>

      {/* main layout: map + side panel — wraps to a stacked layout if the host container is narrow */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "6px 8px 0", alignItems: "flex-start" }}>
        {/* map column */}
        <div style={{ flex: "3 1 420px", minWidth: 640, maxWidth: "100%", overflow: "hidden" }}>
        <div
          ref={mapWrapperRef}
          style={{
            position: "relative", overflow: "hidden", contain: "layout paint",
            width: "100%", height: mapHeight > 0 ? mapHeight : undefined, aspectRatio: mapHeight > 0 ? undefined : "1/1",
          }}
        >
        <svg
          viewBox={`0 0 ${vbSize.w} ${vbSize.h}`}
          onPointerDown={onMapPointerDown}
          onPointerMove={onMapPointerMove}
          onPointerUp={onMapPointerUp}
          onPointerCancel={onMapPointerUp}
          style={{ cursor: panning ? "grabbing" : "grab", touchAction: "none", userSelect: "none", WebkitUserSelect: "none", width: "100%", height: "100%", background: COL.panelAlt, borderRadius: 4, border: "1px solid rgba(200,225,245,0.14)", overflow: "hidden" }}
        >
          <defs>
            {/* x/y anchor the tile to the world origin (screen position (originX,originY) is where
                world (0,0) lands — see toScreen) rather than the SVG viewport's own (0,0) corner, so
                the grid reads as ground the camera pans over, not a texture glued to the screen. */}
            <pattern id="grid" x={displayedView.originX} y={displayedView.originY} width={gridPx} height={gridPx} patternUnits="userSpaceOnUse">
              <path d={`M ${gridPx} 0 L 0 0 0 ${gridPx}`} fill="none" stroke={COL.grid} strokeWidth="1" />
            </pattern>
            <clipPath id="mapClip">
              <rect x="0" y="0" width={vbSize.w} height={vbSize.h} />
            </clipPath>
          </defs>
          <g clipPath="url(#mapClip)">
          {/* Grid ground plane, replaced by the imported site drawing (if any) below — the two would
              otherwise visually fight each other. */}
          {!mapImage && <rect x="0" y="0" width={vbSize.w} height={vbSize.h} fill="url(#grid)" />}

          {/* Imported site plan (see loadSitePlan): one raster <image>, its centre at world
              (centerX, centerY) and sized to its real-world width/height, so it pans/zooms with
              everything else on the map. Image-up is world forward (+x), matching toScreen's
              screen-up. */}
          {mapImage && (() => {
            const w = mapImage.widthM * displayedView.scale;
            const h = mapImage.heightM * displayedView.scale;
            const c = toScreen(displayedView, { x: mapImage.centerX, y: mapImage.centerY });
            return (
              <image
                href={mapImage.url}
                x={c.x - w / 2}
                y={c.y - h / 2}
                width={w}
                height={h}
                preserveAspectRatio="none"
              />
            );
          })()}

          {/* trail-recording bound: the square (trailBoundHalf, S/M/L in Advanced settings) trail
              sampling is capped to, drawn so the limit is visible before it's hit rather than only discovered via the
              "Trail paused" indicator. World-anchored, not chassis-relative — see mapBoundaryPoints. */}
          {trailMode && (
            <polygon points={mapBoundaryPoints(displayedView, trailBoundHalf)} fill="none" stroke={COL.trail} strokeWidth="1.4" strokeDasharray="12 8" opacity="0.5" />
          )}

          {/* Fence Autopilot's target point(s). Three states:
              - Ordinary (no wall imminent): just the live intersection of the bus's current heading
                with the boundary (white, moving every frame — boundaryWallAhead/boundaryCrossingPoint),
                no line, no second marker.
              - Approaching (boundaryLimiting, but not yet committed to a turn): the same near marker,
                still white and still live, but now paired with the *prospective* reflected line
                (prospectiveReflectionRef — the same not-yet-committed geometry the governor itself is
                already braking for) and its own far-side "opposite target" — both appear together as
                soon as braking starts, not only once "turn" actually engages.
              - Autosteering ("turn", or "track" before it's back on the line — see
                FENCE_CONVERGED_CROSS_TRACK_M): frozen at fenceLineRef, unchanging for the rest of the
                manoeuvre. The near marker (where the *old* heading met the wall) turns red, the far
                "opposite target" (where the *new* reflected line leads to) turns green. No line is
                drawn from the bus to the near marker here — that line is an approach cue, not a status
                indicator worth keeping once the turn itself is under way. Once converged, this whole
                block reverts to the ordinary live-white case for whatever wall is next; no explicit
                "remove" step needed.
              Both the reflected line and (during "turn") the incoming line the bus was tracking before
              this bounce (fencePrevLineRef) are drawn as bounded segments — anchor to that line's own
              far-side boundary crossing (lineBoundaryCrossing) — not infinite construction lines. */}
          {FENCE_AUTOPILOT_FEATURE && trailMode && (() => {
            const converged = fenceAutopilotPhase === "track" && fenceLineRef.current && crossTrackDistanceM(pose, fenceLineRef.current) < FENCE_CONVERGED_CROSS_TRACK_M;
            const frozen = fenceLineRef.current && (fenceAutopilotPhase === "turn" || (fenceAutopilotPhase === "track" && !converged));
            const approaching = !frozen && boundaryLimiting && prospectiveReflectionRef.current != null;
            const activeLine = frozen
              ? fenceLineRef.current
              : approaching
              ? { anchor: boundaryCrossingPoint(pose, prospectiveReflectionRef.current.wall), theta: prospectiveReflectionRef.current.prospectiveTarget }
              : null;
            const nearWorld = activeLine
              ? activeLine.anchor
              : (() => {
                  const wall = boundaryWallAhead(pose, trailBoundHalf);
                  return Number.isFinite(wall.distance) ? boundaryCrossingPoint(pose, wall) : null;
                })();
            if (!nearWorld) return null;
            const farWorld = activeLine ? lineBoundaryCrossing(activeLine, trailBoundHalf) : null;
            const nearColor = frozen ? COL.alert : COL.outline;
            const farColor = frozen ? COL.newTarget : COL.outline;
            const nearP = toScreen(displayedView, nearWorld);
            const r = 3.5; // half of the requested 7px X
            const cross = (x, y, strokeColor) => (
              <g>
                <line x1={x - r} y1={y - r} x2={x + r} y2={y + r} stroke={strokeColor} strokeWidth="2" />
                <line x1={x - r} y1={y + r} x2={x + r} y2={y - r} stroke={strokeColor} strokeWidth="2" />
              </g>
            );
            return (
              <g>
                {frozen && fenceAutopilotPhase === "turn" && fencePrevLineRef.current && (() => {
                  const prevFar = lineBoundaryCrossing(fencePrevLineRef.current, trailBoundHalf);
                  if (!prevFar) return null;
                  const a = toScreen(displayedView, fencePrevLineRef.current.anchor);
                  const b = toScreen(displayedView, prevFar);
                  return <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={COL.constructionGrey} strokeWidth="1.2" strokeDasharray="9 7" opacity="0.6" />;
                })()}
                {activeLine && farWorld && (() => {
                  const a = toScreen(displayedView, activeLine.anchor);
                  const b = toScreen(displayedView, farWorld);
                  return <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={COL.constructionGrey} strokeWidth="1.2" strokeDasharray="9 7" opacity="0.6" />;
                })()}
                {farWorld && (() => {
                  const p = toScreen(displayedView, farWorld);
                  return cross(p.x, p.y, farColor);
                })()}
                {approaching && (() => {
                  const busScreen = toScreen(displayedView, pose);
                  return <line x1={busScreen.x} y1={busScreen.y} x2={nearP.x} y2={nearP.y} stroke={nearColor} strokeWidth="1.4" strokeDasharray="6 5" opacity="0.8" />;
                })()}
                {cross(nearP.x, nearP.y, nearColor)}
              </g>
            );
          })()}

          {/* single-corner test course (see src/course.js) — same straight/arc/straight lane the
              headless ML env's off-track check uses, drawn as painted road-edge lines so a human can
              see and drive the identical course a trained policy will eventually be scored on.
              World-anchored, not chassis-relative, like the trail-recording boundary above. */}
          {showCourse && (() => {
            const { left, right } = courseLanePaths(course, displayedView);
            return (
              <g>
                <path d={left} fill="none" stroke={COL.outline} strokeWidth="2" strokeDasharray="14 10" opacity="0.55" />
                <path d={right} fill="none" stroke={COL.outline} strokeWidth="2" strokeDasharray="14 10" opacity="0.55" />
              </g>
            );
          })()}

          {/* body footprint trail — the ground actually driven over by the body, bottom layer,
              under everything else including the off-track band and the vehicle itself, so it
              reads as ground shading rather than competing with what's painted on top later. */}
          {trailCache && (
            <g transform={trailWorldTransform} fill={mapImage ? COL.mapBodyTrail : COL.bodyTrail} opacity={mapImage ? 0.7 : 0.1}>
              {trailCache.bodyEls}
              {bodyCapD && <path d={bodyCapD} />}
            </g>
          )}

          {/* straight road centreline, when steering ≈ 0 (radius infinite) — suppressed in trail
              mode, where the dedicated (bounded) preview centreline covers the same purpose */}
          {geom.isStraight && !trailMode && (() => {
            const ahead = toScreen(displayedView, poseTransform({ x: 1000, y: 0 }, pose));
            const behind = toScreen(displayedView, poseTransform({ x: -1000, y: 0 }, pose));
            return (
              <line
                x1={behind.x} y1={behind.y} x2={ahead.x} y2={ahead.y}
                stroke={COL.dim} strokeWidth="1.6" strokeDasharray="10 8" opacity="0.45"
              />
            );
          })()}


          {/* off-tracking band: annulus while turning, a straight parallel strip when driving
              straight. On by default, off while trail mode is active (trail mode has its own,
              more detailed swept-corridor visualisation — see trailMode below) — no separate
              manual toggle any more, the "Off-track" button that used to control this didn't add
              anything beyond what trail mode's own state already implies. */}
          {/* Static teaching view (not trail mode): just two filled areas, the same two things the
              trail records — the swept body (the ground the body sweeps) under the swept wheelbase
              (the corridor from wheel 3/6's inner path to the front outer wheel). Same colours as
              the trail's body/wheel fills, with a thin edge so the boundaries read clearly. */}
          {!trailMode && (geom.isStraight ? (
            <>
              <polygon points={longBandPoints(-geom.Wb / 2, geom.Wb / 2, pose, displayedView)} fill={bodySweptFill} fillOpacity={bodySweptOpacity} stroke={bodySweptFill} strokeOpacity="0.55" strokeWidth="1" />
              <polygon points={longBandPoints(-bandHalfY, bandHalfY, pose, displayedView)} fill={COL.wheelTrail} fillOpacity="0.55" stroke={COL.wheelTrailFront} strokeOpacity="0.6" strokeWidth="1" />
            </>
          ) : (
            <>
              <path fillRule="evenodd" d={annulusD(R_bodyOuter_px, R_bodyInner_px)} fill={bodySweptFill} fillOpacity={bodySweptOpacity} stroke={bodySweptFill} strokeOpacity="0.55" strokeWidth="1" />
              <path fillRule="evenodd" d={annulusD(R_bandOuter_px, R_bandInner_px)} fill={COL.wheelTrail} fillOpacity="0.55" stroke={COL.wheelTrailFront} strokeOpacity="0.6" strokeWidth="1" />
              {/* tail swing: only the part of the rear body (behind the tag axle) that lies outside
                  the outer tag wheel's path — the annulus out to the rear corner's path, clipped to
                  the rear overhang rectangle and drawn as red crosshatch. */}
              <defs>
                <clipPath id="tailSwingClip">
                  <polygon points={ptsToPath([
                    { x: -geom.Ldt, y: geom.Wb / 2 }, { x: -geom.Ldt, y: -geom.Wb / 2 },
                    { x: -(geom.Ldt + geom.Ro), y: -geom.Wb / 2 }, { x: -(geom.Ldt + geom.Ro), y: geom.Wb / 2 },
                  ].map((p) => toScreen(displayedView, poseTransform(p, pose))))} />
                </clipPath>
                <pattern id="tailHatch" patternUnits="userSpaceOnUse" width="7" height="7" patternTransform="rotate(45)">
                  <line x1="0" y1="0" x2="0" y2="7" stroke={TAIL_HATCH_COL} strokeWidth="1.4" />
                  <line x1="0" y1="0" x2="7" y2="0" stroke={TAIL_HATCH_COL} strokeWidth="1.4" />
                </pattern>
              </defs>
              {/* front overhang: the mirror image at the nose — the part of the body ahead of the
                  front axle that lies outside the outer front wheel's path, green crosshatch. */}
              <defs>
                <clipPath id="frontOverhangClip">
                  <polygon points={ptsToPath([
                    { x: geom.Lfd, y: geom.Wb / 2 }, { x: geom.Lfd, y: -geom.Wb / 2 },
                    { x: geom.Lfd + geom.Fo, y: -geom.Wb / 2 }, { x: geom.Lfd + geom.Fo, y: geom.Wb / 2 },
                  ].map((p) => toScreen(displayedView, poseTransform(p, pose))))} />
                </clipPath>
                <pattern id="frontHatch" patternUnits="userSpaceOnUse" width="7" height="7" patternTransform="rotate(45)">
                  <line x1="0" y1="0" x2="0" y2="7" stroke={FRONT_HATCH_COL} strokeWidth="1.4" />
                  <line x1="0" y1="0" x2="7" y2="0" stroke={FRONT_HATCH_COL} strokeWidth="1.4" />
                </pattern>
              </defs>
            </>
          ))}

          {/* swept wheelbase trail: filled bands between wheels 1-2 and 3-6 (always on with the
              trail — the recorded version of the static swept-wheelbase area). Opacity on the
              group, not each path, so overlapping hulls (and the two bands where they cross) union
              into one even shade instead of stacking darker. */}
          {trailCache && (
            <g transform={trailWorldTransform} opacity="0.85">
              {trailCache.sweptEls}
              {sweptCapD && <path d={sweptCapD} fill={COL.wheelTrail} />}
            </g>
          )}

          {/* optional geometry construction lines (not while leaving a trail) */}
          {showGeom && !trailMode && !geom.isStraight && wheelDefs.map((w) => {
            const wc = poseTransform(w.center, pose);
            const s = toScreen(displayedView, wc);
            return <line key={"g" + w.key} x1={Cscreen.x} y1={Cscreen.y} x2={s.x} y2={s.y} stroke="rgba(200,225,245,0.18)" strokeWidth="0.8" />;
          })}

          {/* vehicle body */}
          <polygon points={ptsToPath(bodyScreen)} fill={mapImage ? COL.mapBusFill : COL.outlineFill} stroke={COL.busOutline} strokeWidth="2.2" strokeLinejoin="round" />
          {/* fleet number, in grey along the roof (reads rear-to-front, turning with the bus) */}
          {(() => {
            // centred between the 1st (front steer) and 2nd (drive) axles: chassis x = Lfd/2, y = 0
            const mid = toScreen(displayedView, poseTransform({ x: geom.Lfd / 2, y: 0 }, pose));
            const cx = mid.x, cy = mid.y;
            const fx = (bodyScreen[0].x + bodyScreen[1].x) / 2 - (bodyScreen[2].x + bodyScreen[3].x) / 2;
            const fy = (bodyScreen[0].y + bodyScreen[1].y) / 2 - (bodyScreen[2].y + bodyScreen[3].y) / 2;
            const ang = (Math.atan2(fy, fx) * 180) / Math.PI;
            return (
              <text x={cx} y={cy} transform={`rotate(${ang} ${cx} ${cy})`} textAnchor="middle" dominantBaseline="central" fontFamily="'Barlow Condensed',sans-serif" fontWeight="700" fontSize={geom.Wb * displayedView.scale * 0.7} letterSpacing="0.12em" fill="rgba(110,120,132,0.75)" style={{ pointerEvents: "none", userSelect: "none" }}>9007</text>
            );
          })()}
          {/* tail-swing and front-overhang crosshatch (patterns/clips defined in the static view above),
              drawn over the bus body so the roof fill doesn't hide them */}
          {!trailMode && !geom.isStraight && (
            <>
              <g clipPath="url(#tailSwingClip)">
                <path fillRule="evenodd" d={annulusD(Math.max(R_tailSwing_px, R_tagOuter_px), Math.min(R_tailSwing_px, R_tagOuter_px))} fill="url(#tailHatch)" />
              </g>
              <g clipPath="url(#frontOverhangClip)">
                <path fillRule="evenodd" d={annulusD(Math.max(R_frontCorner_px, R_frontWheelOuter_px), Math.min(R_frontCorner_px, R_frontWheelOuter_px))} fill="url(#frontHatch)" />
              </g>
            </>
          )}
          {/* front cap accent line */}
          <line x1={bodyScreen[0].x} y1={bodyScreen[0].y} x2={bodyScreen[1].x} y2={bodyScreen[1].y} stroke={COL.front} strokeWidth="3" />

          {/* headlights (front) and tail lights (rear) */}
          <polygon points={ptsToPath(lightScreens.headL)} fill="#f5f8fb" stroke="#0b1c30" strokeWidth="0.8" />
          <polygon points={ptsToPath(lightScreens.headR)} fill="#f5f8fb" stroke="#0b1c30" strokeWidth="0.8" />
          <polygon points={ptsToPath(lightScreens.headL2)} fill="#f5f8fb" stroke="#0b1c30" strokeWidth="0.8" />
          <polygon points={ptsToPath(lightScreens.headR2)} fill="#f5f8fb" stroke="#0b1c30" strokeWidth="0.8" />
          <polygon points={ptsToPath(lightScreens.tailL)} fill="#e5384d" stroke="#0b1c30" strokeWidth="0.8" />
          <polygon points={ptsToPath(lightScreens.tailR)} fill="#e5384d" stroke="#0b1c30" strokeWidth="0.8" />

          {/* forward-heading arrow — front of the body, on the centreline. Open chevron head (two
              strokes), not a filled triangle. */}
          <line x1={arrowScreen.base.x} y1={arrowScreen.base.y} x2={arrowScreen.tip.x} y2={arrowScreen.tip.y} stroke={COL.headingArrow} strokeWidth="1.6" />
          <line x1={arrowScreen.headL.x} y1={arrowScreen.headL.y} x2={arrowScreen.tip.x} y2={arrowScreen.tip.y} stroke={COL.headingArrow} strokeWidth="1.6" strokeLinecap="round" />
          <line x1={arrowScreen.headR.x} y1={arrowScreen.headR.y} x2={arrowScreen.tip.x} y2={arrowScreen.tip.y} stroke={COL.headingArrow} strokeWidth="1.6" strokeLinecap="round" />

          {/* driver marker — offside/front, right-hand-drive. Supplied artwork (rasterized, see
              DRIVER_ICON_IMG above), sized from a fixed real-world width so it scales with the
              vehicle and view zoom like the mirror/lights, rather than staying a fixed screen
              size. Not rotated with vehicle heading — a stylised location marker, not a facing
              indicator. */}
          {/* dark backing so the hatching (front overhang) underneath doesn't show through the icon's gaps */}
          <ellipse cx={driverScreen.x} cy={driverScreen.y} rx={driverIconScreenW * 0.5} ry={driverIconScreenH * 0.5} fill={COL.bg} fillOpacity="0.8" />
          <image
            href={DRIVER_ICON_IMG}
            x={driverScreen.x - driverIconScreenW / 2} y={driverScreen.y - driverIconScreenH / 2}
            width={driverIconScreenW} height={driverIconScreenH}
          />

          {/* nearside mirror */}
          <polygon points={ptsToPath(mirrorScreen)} fill="#9aa5b1" stroke="#0b1c30" strokeWidth="0.8" />

          {/* offside mirror */}
          <polygon points={ptsToPath(mirrorOScreen)} fill="#9aa5b1" stroke="#0b1c30" strokeWidth="0.8" />

          {/* scrub ghost wheels */}
          {ghostWheels.map((g) => (
            <polygon key={g.key} points={ptsToPath(g.screen)} fill="none" stroke={COL.tag} strokeOpacity="0.35" strokeDasharray="3 3" strokeWidth="1.4" />
          ))}

          {/* wheels — #3 and #6 drawn last so their outlines sit on top of the adjacent #4/#5 */}
          {[...wheelScreens.filter((w) => w.num !== 3 && w.num !== 6), ...wheelScreens.filter((w) => w.num === 3 || w.num === 6)].map((w) => {
            const hero = w.num === 3 || w.num === 6;
            return (
              <polygon
                key={w.key}
                points={ptsToPath(w.screen)}
                fill={hero ? "#000000" : w.num === 7 || w.num === 8 ? COL.front : w.color /* tag tyres drawn like the front pair; their badges keep COL.tag */}
                opacity={hero ? 1 : 0.7}
                stroke={hero ? HERO_TYRE_OUTLINE : "#0b1c30"}
                strokeWidth={hero ? 2.2 : 1}
              />
            );
          })}

          {/* wheel number badges */}
          {wheelScreens.map((w) => {
            const hero = w.num === 3 || w.num === 6;
            return (
              <g key={w.key + "-badge"}>
                {hero && <circle cx={w.labelScreen.x} cy={w.labelScreen.y} r="15" fill="none" stroke={w.color} strokeWidth="1.4" opacity="0.55" />}
                <circle cx={w.labelScreen.x} cy={w.labelScreen.y} r={hero ? 12.5 : 10.5} fill={hero ? w.color : COL.panelAlt} stroke={w.color} strokeWidth={hero ? 2 : 1.4} />
                <text x={w.labelScreen.x} y={w.labelScreen.y + (hero ? 4.5 : 4)} textAnchor="middle" fontFamily="'Space Mono',monospace" fontSize={hero ? 13.5 : 11.5} fontWeight="700" fill={hero ? COL.panelAlt : COL.text}>
                  {w.num}
                </text>
              </g>
            );
          })}

          {/* look-ahead overlay, painted last so it always reads on top of the vehicle body/wheels
              rather than being partly hidden behind them: a 40m dashed centreline (drive axle's own
              path) plus 20m dotted front wheel tracks when trail mode is on, and — while turning —
              the swept-path reference circles (outer envelope, pivot, tag-inner, tail-swing, w3/w6),
              drawn as matching 20m arcs in trail mode or full circles otherwise. Driving straight,
              these degenerate into parallel reference lines instead (a circle at infinite radius). */}
          {lookAheads && previewCentrelinePoints && (
            <polyline points={previewCentrelinePoints} fill="none" stroke={COL.trail} strokeOpacity="0.8" strokeWidth="1.2" strokeDasharray="14 4 2 4" />
          )}
          {lookAheads && previewFrontLeftPoints && (
            <polyline points={previewFrontLeftPoints} fill="none" stroke={COL.front} strokeOpacity="0.3" strokeWidth="1" strokeDasharray="1 4" />
          )}
          {lookAheads && previewFrontRightPoints && (
            <polyline points={previewFrontRightPoints} fill="none" stroke={COL.front} strokeOpacity="0.3" strokeWidth="1" strokeDasharray="1 4" />
          )}
          {geom.isStraight ? (
            <>
              {/* Full-width parallel reference lines (pathOuter/pathInner/tailSwing) suppressed in
                  trail mode — those duplicate the non-trail view rather than preview anything. */}
              {!trailMode && showGeom && (
                <>
                  {(() => {
                    const l = longLineScreen(halfW_s, pose, displayedView);
                    return <line x1={l.p1.x} y1={l.p1.y} x2={l.p2.x} y2={l.p2.y} stroke={COL.pathOuter} strokeWidth="1" strokeDasharray="4 6" opacity="0.35" />;
                  })()}
                  {(() => {
                    const l = longLineScreen(halfT_s, pose, displayedView);
                    return <line x1={l.p1.x} y1={l.p1.y} x2={l.p2.x} y2={l.p2.y} stroke={COL.pathInner} strokeWidth="1" strokeDasharray="4 6" opacity="0.35" />;
                  })()}
                  {(() => {
                    const l = longLineScreen(halfW_s, pose, displayedView);
                    return <line x1={l.p1.x} y1={l.p1.y} x2={l.p2.x} y2={l.p2.y} stroke={COL.tailSwing} strokeWidth="1.3" strokeDasharray="3 5" opacity="0.75" />;
                  })()}
                </>
              )}
              {/* wheel 3 & 6 — the important ones. In trail mode these become short look-ahead
                  lines (same shared end line as the arcs while turning), rather
                  than the full-width reference line used outside trail mode. */}
              {trailMode ? lookAheads && (
                <>
                  <polyline points={previewPathPoints(0, w3Y)} fill="none" stroke={COL.w3} strokeWidth="5" opacity="0.08" />
                  <polyline points={previewPathPoints(0, w3Y)} fill="none" stroke={COL.w3} strokeWidth="2.4" opacity="0.35" />
                  <polyline points={previewPathPoints(0, w6Y)} fill="none" stroke={COL.w6} strokeWidth="5" opacity="0.08" />
                  <polyline points={previewPathPoints(0, w6Y)} fill="none" stroke={COL.w6} strokeWidth="2.4" opacity="0.35" />
                </>
              ) : showGeom && (
                <>
                  {(() => {
                    const l = longLineScreen(w3Y, pose, displayedView);
                    return (
                      <>
                        <line x1={l.p1.x} y1={l.p1.y} x2={l.p2.x} y2={l.p2.y} stroke={COL.w3} strokeWidth="5" opacity="0.18" />
                        <line x1={l.p1.x} y1={l.p1.y} x2={l.p2.x} y2={l.p2.y} stroke={COL.w3} strokeWidth="2.4" opacity="1" />
                      </>
                    );
                  })()}
                  {(() => {
                    const l = longLineScreen(w6Y, pose, displayedView);
                    return (
                      <>
                        <line x1={l.p1.x} y1={l.p1.y} x2={l.p2.x} y2={l.p2.y} stroke={COL.w6} strokeWidth="5" opacity="0.18" />
                        <line x1={l.p1.x} y1={l.p1.y} x2={l.p2.x} y2={l.p2.y} stroke={COL.w6} strokeWidth="2.4" opacity="1" />
                      </>
                    );
                  })()}
                </>
              )}
            </>
          ) : (
            <>
              {showRefRings && sweptRing(R_outer_px, geom.outerRadius, geom.bodyCorners["F" + outerSide], { stroke: COL.pathOuter, strokeWidth: "1", strokeDasharray: "4 6", opacity: "0.35" })}
              {/* pivot ring skipped in trail mode — it's the drive axle's own path, already drawn
                  as the dedicated dashed centreline preview above; drawing both is a duplicate. */}
              {!trailMode && showGeom && sweptRing(R_pivot_px, Math.abs(geom.R), null, { stroke: COL.dim, strokeWidth: "1.6", strokeDasharray: "10 8", opacity: "0.45" })}
              {showRefRings && !isRigid && sweptRing(R_tagInner_px, geom.radii["tag" + innerSide], geom.wheelCenters["tag" + innerSide], { stroke: COL.pathInner, strokeWidth: "1", strokeDasharray: "4 6", opacity: "0.35" })}
              {showRefRings && sweptRing(R_tailSwing_px, geom.radii[tailCorner], geom.bodyCorners[tailCorner], { stroke: COL.tailSwing, strokeWidth: "1.3", strokeDasharray: "3 5", opacity: "0.75" })}
              {/* wheel 3 & 6 — the important ones */}
              {showRefRings && (
                <>
                  {sweptRing(geom.radii.w3 * displayedView.scale, geom.radii.w3, { x: 0, y: geom.Tw / 2 + DUAL_GAP / 2 }, { stroke: COL.w3, strokeWidth: "5", opacity: "0.18" }, 0.08)}
                  {sweptRing(geom.radii.w3 * displayedView.scale, geom.radii.w3, { x: 0, y: geom.Tw / 2 + DUAL_GAP / 2 }, { stroke: COL.w3, strokeWidth: "2.4", opacity: "1" }, 0.35)}
                  {sweptRing(geom.radii.w6 * displayedView.scale, geom.radii.w6, { x: 0, y: -(geom.Tw / 2 + DUAL_GAP / 2) }, { stroke: COL.w6, strokeWidth: "5", opacity: "0.18" }, 0.08)}
                  {sweptRing(geom.radii.w6 * displayedView.scale, geom.radii.w6, { x: 0, y: -(geom.Tw / 2 + DUAL_GAP / 2) }, { stroke: COL.w6, strokeWidth: "2.4", opacity: "1" }, 0.35)}
                </>
              )}
              {/* center marker */}
              <line x1={Cscreen.x - 9} y1={Cscreen.y} x2={Cscreen.x + 9} y2={Cscreen.y} stroke={COL.dim} strokeWidth="1.4" />
              <line x1={Cscreen.x} y1={Cscreen.y - 9} x2={Cscreen.x} y2={Cscreen.y + 9} stroke={COL.dim} strokeWidth="1.4" />
              <circle cx={Cscreen.x} cy={Cscreen.y} r="3" fill={COL.dim} />
              <text x={Cscreen.x + 12} y={Cscreen.y - 10} fontFamily="'Space Mono',monospace" fontSize="12" fill={geom.radii.w3 <= geom.radii.w6 ? COL.w3 : COL.w6}>
                C · R {fmt(Math.min(geom.radii.w3, geom.radii.w6))}m
              </text>
            </>
          )}

          {/* front overhang (#1/#2, frontOverhang1/frontOverhang2) and tail-swing (#7/#8) dimension lines — radial, so
              perpendicular to each wheel's own arc, from the body corner to that wheel's path.
              Painted last of all (after the look-ahead overlay) so the lines and figures are the top layer. */}
          {showDims && !trailMode && !geom.isStraight && (() => {
            const dims = [
              { corner: geom.bodyCorners.FL, radius: geom.radii.frontL, color: COL.front, value: geom.frontOverhang1 },
              { corner: geom.bodyCorners.FR, radius: geom.radii.frontR, color: COL.front, value: geom.frontOverhang2 },
              { corner: geom.bodyCorners.RL, radius: isRigid ? geom.radii.w3 : geom.radii.tagL, color: COL.tailSwing, value: geom.tailSwing7 },
              { corner: geom.bodyCorners.RR, radius: isRigid ? geom.radii.w6 : geom.radii.tagR, color: COL.tailSwing, value: geom.tailSwing8 },
            ];
            return dims.map((d, i) => {
              const { corner, target } = radialDimWorldPoints(d.corner, d.radius, geom, pose);
              const p1 = toScreen(displayedView, corner);
              const p2 = toScreen(displayedView, target);
              return <DimLine key={"dim" + i} p1={p1} p2={p2} color={d.color} label={fmt(Math.abs(d.value), 2) + "m"} />;
            });
          })()}
          </g>
        </svg>
        <div style={{ position: "absolute", left: 10, top: 10, display: "flex", flexDirection: "column", gap: 4, background: "rgba(10,26,44,0.72)", borderRadius: 4, padding: "6px 8px", fontSize: 14, color: COL.textDim, textTransform: "uppercase", letterSpacing: 0.4 }}>
          <LegendDot color={COL.front} label="Front · steers (1–2)" />
          <LegendDot color={COL.drive} label="Drive · fixed, dual (3–6)" />
          {!isRigid && <LegendDot color={COL.tag} label="Tag · counter-steers (7–8)" />}
          {!trailMode && <LegendDot color={bodySweptFill} label="Swept body" />}
          {showRefRings && <LegendDot color={COL.w3} label="Wheel 3 path — nearside" />}
          <div style={{ fontSize: 14, opacity: 0.7, marginTop: 2 }}>Nearside = left ({isRigid ? "1, 3, 4" : "1, 3, 4, 7"})</div>
        </div>
        <div style={{ position: "absolute", right: 10, top: 10, display: "flex", flexDirection: "column", gap: 4, alignItems: "flex-end", background: "rgba(10,26,44,0.72)", borderRadius: 4, padding: "6px 8px", fontSize: 14, color: COL.textDim, textTransform: "uppercase", letterSpacing: 0.4, textAlign: "right" }}>
          {!trailMode && <LegendDot color={COL.wheelTrailFront} label="Swept wheelbase" />}
          {!trailMode && !geom.isStraight && <LegendDot color={FRONT_HATCH_COL} label="Front overhang" />}
          {!trailMode && !geom.isStraight && <LegendDot color={TAIL_HATCH_COL} label="Tail swing" />}
          {showRefRings && <LegendDot color={COL.w6} label="Wheel 6 path — offside" />}
          {showRefRings && <LegendDot color={COL.pathOuter} label="Outer swept path (ref.)" />}
          {showRefRings && <LegendDot color={COL.pathInner} label="Tag inner path (ref.)" />}
          {showRefRings && <LegendDot color={COL.tailSwing} label="Tail swing (rear outer corner)" />}
          {trailMode && <LegendDot color={COL.wheelTrailFront} label="Trail — swept wheelbase" />}
          {trailMode && <LegendDot color={mapImage ? COL.mapBodyTrail : COL.bodyTrail} label="Trail — body swept area" />}
          {trailMode && <LegendDot color={COL.trail} label={`Mapped area boundary (${boundaryAreaLabel(trailBoundHalf)})`} />}
          <div style={{ fontSize: 14, opacity: 0.7, marginTop: 2 }}>Offside = right ({isRigid ? "2, 5, 6" : "2, 5, 6, 8"})</div>
        </div>
        <div style={{ position: "absolute", left: 10, bottom: 10, display: "flex", boxShadow: "0 2px 8px rgba(0,0,0,0.45)", borderRadius: 3, overflow: "hidden" }}>
          <button
            onClick={() => selectViewMode("bus")}
            style={{
              fontFamily: "'Barlow Condensed',sans-serif", textTransform: "uppercase", letterSpacing: 0.6, fontSize: 15,
              padding: "8px 12px", border: "none", cursor: "pointer",
              background: viewMode === "bus" ? COL.amber : "rgba(11,28,48,0.9)",
              color: viewMode === "bus" ? COL.bg : COL.text,
              fontWeight: viewMode === "bus" ? 600 : 400,
            }}
          >
            Bus
          </button>
          <button
            onClick={() => selectViewMode("circle")}
            style={{
              fontFamily: "'Barlow Condensed',sans-serif", textTransform: "uppercase", letterSpacing: 0.6, fontSize: 15,
              padding: "8px 12px", border: "none", cursor: "pointer",
              background: viewMode === "circle" ? COL.amber : "rgba(11,28,48,0.9)",
              color: viewMode === "circle" ? COL.bg : COL.text,
              fontWeight: viewMode === "circle" ? 600 : 400,
            }}
          >
            Circle
          </button>
          {(
            <button
              onClick={() => resetAll()}
              title="Reset: put the vehicle back at its start point and heading, clear the trail, and reset zoom and pan"
              style={{
                fontFamily: "'Barlow Condensed',sans-serif", textTransform: "uppercase", letterSpacing: 0.6, fontSize: 15,
                padding: "8px 12px", border: "none", cursor: "pointer",
                background: "rgba(11,28,48,0.9)", color: COL.text, fontWeight: 400,
              }}
            >
              Reset
            </button>
          )}
        </div>
        {Math.abs(zoom - DEFAULT_ZOOM) > 0.005 && (
          <button
            onClick={() => setZoom(DEFAULT_ZOOM)}
            title="Scroll-wheel zoom — click to reset to 100%"
            style={{
              position: "absolute", left: 10, bottom: 48,
              fontFamily: "'Space Mono',monospace", fontSize: 12,
              padding: "4px 8px", border: "none", borderRadius: 3, cursor: "pointer",
              background: "rgba(11,28,48,0.9)", color: COL.textDim,
              boxShadow: "0 2px 8px rgba(0,0,0,0.45)",
            }}
          >
            {Math.round(zoom * 100)}% zoom ×
          </button>
        )}
        <div style={{ position: "absolute", left: "50%", bottom: 10, transform: "translateX(-50%)", display: "flex", gap: 4, whiteSpace: "nowrap" }}>
          {/* Course / ML Autopilot buttons removed for now — see main CLAUDE.md / TagSimSteer
              CLAUDE.md for the ML training pipeline this drives; showCourse/controlMode state and
              the underlying effects are untouched, just not reachable from the UI at the moment. */}
          {/* Two modes. Leave Trail OFF = the teaching view (swept areas, hatching): Construction and
              Dimensions apply. Leave Trail ON = recording/driving view: Look-ahead and Clear apply.
              All buttons always show; the ones that don't apply to the current mode are disabled
              rather than hidden so the bar doesn't jump around. */}
          <button disabled={trailMode} title={trailMode ? "Turn off Leave Trail to use" : "Show the reference rings and radial construction lines"} className={"btn btnFloat" + (showGeom && !trailMode ? " btnOn" : "")} onClick={() => setShowGeom((v) => !v)} style={{ fontSize: 15, padding: "7px 12px", boxShadow: "0 2px 8px rgba(0,0,0,0.45)" }}>Construction</button>
          <button disabled={trailMode} title={trailMode ? "Turn off Leave Trail to use" : "Show the front-overhang and tail-swing dimension lines"} className={"btn btnFloat" + (showDims && !trailMode ? " btnOn" : "")} onClick={() => setShowDims((v) => !v)} style={{ fontSize: 15, padding: "7px 12px", boxShadow: "0 2px 8px rgba(0,0,0,0.45)" }}>Dimensions</button>
          <div style={{ width: 1, background: "rgba(200,225,245,0.25)", margin: "2px 4px" }} />
          <button
            className={"btn btnFloat" + (trailMode ? " btnOn" : "")}
            title="Leave a trail of where the bus has been (body and wheelbase swept areas) as you drive"
            onClick={() => {
              if (trailMode) {
                // Turning the trail off returns to the bus-centred default framing.
                setRecenterTransition({ fromView: displayedView, startTime: performance.now() });
                setRecenterT(0);
                setPan({ x: 0, y: 0 });
                selectViewMode("bus", DEFAULT_ZOOM);
              } else {
                selectViewMode("bus");
              }
              setTrailMode((v) => !v);
            }}
            style={{ fontSize: 15, padding: "7px 12px", boxShadow: "0 2px 8px rgba(0,0,0,0.45)" }}
          >
            Leave Trail
          </button>
          <button
            disabled={!trailMode}
            className={"btn btnFloat" + (showLookAhead && trailMode ? " btnOn" : "")}
            onClick={() => setShowLookAhead((v) => !v)}
            title={trailMode ? "Show or hide the look-aheads: wheel paths (1/2, 3/6, outer, tag-inner), tail swing and the centreline, ending 10 m beyond the nose." : "Turn on Leave Trail to use"}
            style={{ fontSize: 15, padding: "7px 12px", boxShadow: "0 2px 8px rgba(0,0,0,0.45)" }}
          >
            Look-ahead
          </button>
        </div>
        {trailMode && trailPaused && (
          <div style={{ position: "absolute", left: "50%", bottom: 40, transform: "translateX(-50%)", fontSize: 11, color: COL.tag, background: "rgba(10,26,44,0.85)", padding: "3px 8px", borderRadius: 3, whiteSpace: "nowrap" }}>
            Trail paused — outside {boundaryAreaLabel(trailBoundHalf)} mapped area
          </div>
        )}
        {/* Shown whenever the boundary speed governor (see boundaryGovernorCapKmh) is actively
            reducing speed this frame — suppressed once trailPaused or Fence Autopilot takes over
            (i.e. the boundary's already been reached, or the bus is already turning away from it),
            so only one of the three indicators shows at a time. */}
        {FENCE_AUTOPILOT_FEATURE && trailMode && boundaryLimiting && !trailPaused && !fenceAutopilotPhase && (
          <div style={{ position: "absolute", left: "50%", bottom: 40, transform: "translateX(-50%)", fontSize: 11, color: COL.trail, background: "rgba(10,26,44,0.85)", padding: "3px 8px", borderRadius: 3, whiteSpace: "nowrap" }}>
            Approaching mapped area limit — slowing
          </div>
        )}
        {/* Shown whenever "Fence Autopilot" — the user-facing name for the boundary auto-steer (see
            "boundary auto-steer" above) — is turning the bus away from a mapped-area wall ("turn"
            phase) or tracking the reflected line afterward ("track" phase). */}
        {FENCE_AUTOPILOT_FEATURE && trailMode && fenceAutopilotPhase && !trailPaused && (
          <div style={{ position: "absolute", left: "50%", bottom: 40, transform: "translateX(-50%)", fontSize: 11, color: COL.trail, background: "rgba(10,26,44,0.85)", padding: "3px 8px", borderRadius: 3, whiteSpace: "nowrap" }}>
            Fence Autopilot — {fenceAutopilotPhase === "turn" ? "steering away from mapped area limit" : "tracking reflected line"}
          </div>
        )}
        {/* Shown after an explicit 'C' cancel — the whole Fence Autopilot system (governor braking
            included, not just turn/track steering) is off until 'R' re-arms it. */}
        {FENCE_AUTOPILOT_FEATURE && trailMode && !fenceAutopilotEnabled && !trailPaused && (
          <div style={{ position: "absolute", left: "50%", bottom: 40, transform: "translateX(-50%)", fontSize: 11, color: COL.alert, background: "rgba(10,26,44,0.85)", padding: "3px 8px", borderRadius: 3, whiteSpace: "nowrap" }}>
            Fence Autopilot — OFF (press R to re-arm)
          </div>
        )}
        {resetPrompt && (resetPrompt !== "boundary" || speed < 0.5) && (
          <div style={{ position: "absolute", left: "50%", top: "38%", transform: "translate(-50%, -50%)", width: 340, background: "rgba(10,26,44,0.96)", border: "1px solid " + COL.amber, borderRadius: 6, padding: "14px 16px", boxShadow: "0 6px 24px rgba(0,0,0,0.6)", textAlign: "center" }}>
            <div style={{ fontFamily: "'Barlow Condensed',sans-serif", textTransform: "uppercase", letterSpacing: 0.8, fontSize: 18, color: COL.amber, marginBottom: 6 }}>
              {resetPrompt === "boundary" ? "Left the mapped area" : "Trail is slowing things down"}
            </div>
            <div style={{ fontSize: 13, color: COL.text, lineHeight: 1.45, marginBottom: 12 }}>
              {resetPrompt === "boundary"
                ? "The bus has driven outside the " + boundaryAreaLabel(trailBoundHalf) + " mapped area, so it has been brought to a stop and the trail has stopped recording. Reset to start again?"
                : "The recorded trail is getting long and the simulator is running slowly. Reset to clear it, or stop leaving a trail."}
            </div>
            <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
              <button className="btn btnOn" onClick={() => resetAll()} style={{ fontSize: 14, padding: "6px 14px" }}>Reset</button>
              {resetPrompt === "slow" && (
                <button className="btn" onClick={() => { setTrailMode(false); setResetPrompt(null); }} style={{ fontSize: 14, padding: "6px 14px" }}>Stop trail</button>
              )}
              <button className="btn" onClick={() => setResetPrompt(null)} style={{ fontSize: 14, padding: "6px 14px" }}>Keep going</button>
            </div>
          </div>
        )}
        {/* Day-to-day driving is the up/down arrow keys (see the drive-loop physics above); this
            button is a one-click convenience: start from rest by ramping to DRIVE_THE_TURN_TARGET_KMH
            via that same throttle physics, or an immediate full stop once moving. */}
        <button
          className={"btn" + (animating ? " btnOn" : "")}
          onClick={() => {
            exitMlAutopilot();
            if (animating) {
              // Also cancels a still-in-progress "Drive the turn"/Page Up accelerate ramp and a
              // still-running Page Down auto-brake — without clearing driveToTargetRef, clicking
              // Stop before the ramp reaches its target set speed to 0 but left the ref pointed at
              // the target, so the drive loop's very next frame saw the pending target and
              // immediately re-accelerated instead of actually stopping.
              driveToTargetRef.current = null;
              autoBrakeRef.current = false;
              setSpeed(0);
            } else {
              driveToTargetRef.current = DRIVE_THE_TURN_TARGET_KMH;
            }
          }}
          style={{ position: "absolute", right: 10, bottom: 10, boxShadow: "0 2px 8px rgba(0,0,0,0.45)" }}
        >
          {animating ? "■ Stop" : "▶ Drive the turn"}
        </button>
        </div>
        </div>

        {/* side panel: grid readouts on top, primary controls below — no collapse here, always visible */}
        <div ref={sidePanelRef} style={{ flex: "1 1 340px", minWidth: 290, maxWidth: 415, background: COL.panel, border: "1px solid rgba(200,225,245,0.16)", borderRadius: 4, padding: 8 }}>
          <SectionLabel>Radius grid</SectionLabel>
          <div style={{ border: "1px solid rgba(200,225,245,0.16)", borderRadius: 4, overflow: "hidden", display: "grid", gridTemplateColumns: "1fr 1fr", background: COL.panelAlt, marginBottom: 8 }}>
            <ReadCell label="Wheel 3 path radius (nearside)" value={geom.isStraight ? "∞" : fmt(geom.radii.w3) + " m"} accent={COL.w3} />
            <ReadCell label="Wheel 6 path radius (offside)" value={geom.isStraight ? "∞" : fmt(geom.radii.w6) + " m"} accent={COL.w6} />
            <ReadCell label="Front steer δf" value={geom.isStraight ? "0.0° straight" : fmt(Math.abs(geom.deltaFdeg)) + "° " + (geom.deltaFdeg > 0 ? "→ nearside" : "→ offside")} accent={COL.front} />
            {isRigid
              ? <ReadCell label="Wheelbase (front–rear axle)" value={fmt(geom.Lfd) + " m"} />
              : <ReadCell label="Tag steer (applied)" value={geom.isStraight ? "0.0°" : fmt(geom.appliedDeltaT ? toDeg(geom.appliedDeltaT) : 0) + "°"} accent={COL.tag} />}
            <ReadCell label="Pivot radius (drive axle)" value={geom.isStraight ? "∞" : fmt(Math.abs(geom.R)) + " m"} />
            <ReadCell label="Turning circle ⌀" value={geom.isStraight ? "∞" : fmt(geom.turningDiameter) + " m"} />
            <ReadCell label="Drive axle swept width (3↔6)" value={geom.isStraight ? "0.0 m" : fmt(geom.offTracking) + " m"} accent={COL.pathInner} />
            <ReadCell label="Tail swing radius (rear outer)" value={geom.isStraight ? "∞" : fmt(R_tailSwing_px / displayedView.scale) + " m"} accent={COL.tailSwing} />
            <ReadCell label="Front overhang — #1" value={geom.isStraight ? "0.0 m" : fmt(geom.frontOverhang1) + " m"} accent={COL.front} />
            <ReadCell label="Front overhang — #2" value={geom.isStraight ? "0.0 m" : fmt(geom.frontOverhang2) + " m"} accent={COL.front} />
            <ReadCell label={isRigid ? "Tail swing vs #3" : "Tail swing vs #7"} value={geom.isStraight ? "0.0 m" : fmt(geom.tailSwing7) + " m"} accent={COL.tailSwing} />
            <ReadCell label={isRigid ? "Tail swing vs #6" : "Tail swing vs #8"} value={geom.isStraight ? "0.0 m" : fmt(geom.tailSwing8) + " m"} accent={COL.tailSwing} />
          </div>

          <Collapsible title="Driver controls" open={driverControlsOpen} onToggle={() => setDriverControlsOpen((v) => !v)}>
            <div style={{ fontSize: 14, color: COL.textDim, lineHeight: 1.7, marginBottom: 10 }}>
              <div>↑ / ↓ — Accelerate / brake. Braking starts gentle and firms up the longer it's held.</div>
              <div>Page Up / Page Down — Accelerate to top speed / brake to a stop, hands-free — keeps going after release until it gets there or the other one is pressed</div>
              <div>← / → — Nudge the steering lock 0.5° at a time (up to {LOCK_TO_LOCK_SECONDS}s lock-to-lock)</div>
              <div>Shift + ← / → — Quarter-turn of the wheel at a time ({QUARTER_TURN_STEER_DEG}°)</div>
              <div>End — Straight (centre the steering)</div>
              <div>Wheel &amp; pedals (USB, e.g. Moza R5) — map them once in the Input Tester (header); turning the wheel takes over steering from the keys/slider, pedals work alongside ↑ / ↓</div>
              <div>Space (or wheel button 19) — Horn</div>
              <div>A — Smoothly zoom to fit the recorded trail (resets zoom to 100%)</div>
              <div>M — Smoothly zoom to fit the mapped-area boundary (trail mode only, resets zoom to 100%)</div>
              <div>B — Close-up {CLOSE_RADIUS_M}m view, tracking the bus (biased toward what's ahead)</div>
              {FENCE_AUTOPILOT_FEATURE && <div>C — Cancel Autosteer (trail mode only) — turns Fence Autopilot off outright, even mid-turn</div>}
              {FENCE_AUTOPILOT_FEATURE && <div>R — Re-arm Autosteer after a 'C' cancel (on by default, so this only matters after 'C')</div>}
              <div>Automatic — handbrake sets {HANDBRAKE_ENGAGE_DELAY_MS / 1000}s after coming to rest, releases on pulling away</div>
            </div>
          </Collapsible>

          <SectionLabel>Steering &amp; throttle</SectionLabel>
          <div style={{ display: "flex", gap: 14, alignItems: "flex-start" }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <SteeringWheel angleDeg={appliedSteerInput} />
              <SteppedSlider label="Front steer input (+ = right / offside)" unit="°" value={steerInput} steps={STEER_STEPS} onChange={(v) => { if (fenceAutopilotPhaseRef.current === "turn") return; exitMlAutopilot(); cancelFenceAutopilot(); setSteerInput(v); }} accent={COL.front} large />
              <div style={{ display: "flex", gap: 8, justifyContent: "center", marginTop: 4 }}>
                {[["Lock ←", -50, "Full lock left"], ["Straight", 0, "Straight"], ["Lock →", 50, "Full lock right"]].map(([lbl, v, title]) => (
                  <button key={lbl} title={title} className="btn" style={{ flex: "1 1 0", fontSize: 12, padding: "4px 4px", whiteSpace: "nowrap" }} onClick={() => { if (fenceAutopilotPhaseRef.current === "turn") return; exitMlAutopilot(); cancelFenceAutopilot(); setSteerInput(v); }}>{lbl}</button>
                ))}
              </div>
              {/* Analog wheel/pedal status — only shown once a controller is detected, so the panel's
                  height (which also sizes the map) is unchanged for keyboard-only use. */}
              {wheelStatus.text && (
                <div
                  title={wheelStatus.mapped ? "Wheel/pedal mapping from the Input Tester" : "Open the Input Tester (header) to map and calibrate this device"}
                  style={{ marginTop: 6, fontSize: 12, color: wheelStatus.mapped ? COL.textDim : COL.amber, textAlign: "center", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
                >
                  {wheelStatus.text}
                  {wheelStatus.mapped && <span style={{ color: wheelOwnsSteer ? COL.front : COL.textDim }}> · {wheelOwnsSteer ? "wheel steering" : "turn wheel to take over"}</span>}
                </div>
              )}
            </div>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: 130 }}>
              <SpeedGauge label="Speed" unit="km/h" value={speed} max={MAX_SPEED_KMH} step={10} accent={COL.amber} />
              {/* Desired heading is the boundary auto-steer's frozen reflection target (see the
                  "boundary auto-steer" comment above) — each new engagement's target is itself the
                  reflection of wherever the bus was actually heading at that moment, which, right
                  after a previous bounce, is close to *that* bounce's own desired heading, hence one
                  bounce's target visibly following on from the last. Stays on screen (dimmed) between
                  engagements rather than dropping to a dash, so it reads as "last commanded target"
                  rather than disappearing; only ever shows "—" before the very first engagement of
                  the session, when there's no computed target yet at all. */}
              <div style={{ display: "flex", gap: 14, marginTop: 6 }}>
                {FENCE_AUTOPILOT_FEATURE && <HeadingReadout
                  label="Desired"
                  value={autoSteerEverEngaged ? fmt(headingDegDisplay(fenceLineRef.current.theta), 1) + "°" : "—"}
                  accent={fenceAutopilotPhase ? COL.trail : COL.textDim}
                />}
                <HeadingReadout label="Actual" value={fmt(headingDegDisplay(pose.theta), 1) + "°"} />
              </div>
            </div>
          </div>

          {/* reference photo: confirmed dimensions of the actual BCC Volvo/Scania tag-axle bus
              (fleet #5054) the geometry defaults above are modelled on. */}
          {vehiclePreset && vehiclePreset.photo ? (
            <div style={{ marginTop: 10, border: "1px solid rgba(200,225,245,0.16)", borderRadius: 4, background: "#fff", overflow: "hidden" }}>
              <img src={vehiclePreset.photo} alt={vehiclePreset.photoAlt} style={{ display: "block", width: "100%", height: "auto" }} />
            </div>
          ) : (
            // no photo for this vehicle (a preset without one yet, or Custom): show its live dimensions instead
            <div style={{ marginTop: 10, border: "1px solid rgba(200,225,245,0.16)", borderRadius: 4, background: COL.panelAlt, padding: "8px 10px", fontSize: 14, color: COL.textDim, lineHeight: 1.6 }}>
              <div style={{ color: COL.text, textTransform: "uppercase", letterSpacing: 0.5 }}>{vehiclePreset ? vehiclePreset.label : "Custom geometry"}</div>
              <div>
                {isRigid ? "Wheelbase" : "Front–drive"} {fmt(Lfd)} m
                {!isRigid && <> · Drive–tag {fmt(Ldt)} m</>} · Front overhang {fmt(Fo)} m · Rear overhang {fmt(Ro)} m
              </div>
              <div>Overall {(Lfd + Fo + geom.Ldt + Ro).toFixed(1)} m · {fmt(Wb)} m wide · track {fmt(Tw)} m</div>
              {vehiclePreset && <div style={{ opacity: 0.7 }}>No reference photo added yet.</div>}
            </div>
          )}
        </div>
      </div>

      {/* advanced settings + the caption below it: full window width, below both the map and side
          panel, collapsed by default. Wrapped in trailingRef (see its declaration above) purely so
          the map-height calc can measure and reserve space for it — no layout effect of its own. */}
      <div ref={trailingRef}>
      <div style={{ padding: "10px 10px 0" }}>
        <Collapsible title="Advanced settings" open={advancedOpen} onToggle={() => setAdvancedOpen((v) => !v)}>
          <SectionLabel>Trail mode</SectionLabel>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <span style={{ fontSize: 15, color: COL.textDim, textTransform: "uppercase", letterSpacing: 0.5 }}>
              Mapped area size — {boundaryAreaLabel(trailBoundHalf)} ({trailBoundHalf * 2}m)
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              {TRAIL_SIZE_PRESETS.map((p) => (
                <button
                  key={p.key}
                  className={"btn" + (trailBoundHalf === p.half ? " btnOn" : "")}
                  title={`${p.half * 2}m square — ${boundaryAreaLabel(p.half)}`}
                  onClick={() => {
                    // If 'M' (the "grid" view mode) is currently framing the boundary square, a
                    // changed size needs to visibly re-fit — computeEffectiveView("grid") already
                    // reads the live trailBoundHalf, so it recomputes correctly on the very next
                    // render, but with no transition triggered it just snaps instantly, which reads
                    // as "didn't update" for a change that (S<->M) can be a fairly subtle resize. Kick
                    // off the same recenter-style blend the Recenter button uses — frozen current
                    // view eased toward the live (about to reflect the new size) zoomedView.
                    if (viewMode === "grid") {
                      setRecenterTransition({ fromView: displayedView, startTime: performance.now() });
                      setRecenterT(0);
                    }
                    setTrailBoundHalf(p.half);
                  }}
                  style={{ minWidth: 32 }}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          {!isRigid && (<>
          <SectionLabel>Tag axle behaviour</SectionLabel>
          <Slider label="Tag axle sync ratio (1 = ideal Ackermann)" unit="×" value={tagRatio} min={0} max={1.3} step={0.05} onChange={setTagRatio} accent={COL.tag} />

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <span style={{ fontSize: 15, color: COL.textDim, textTransform: "uppercase", letterSpacing: 0.5 }}>Speed lockout above threshold</span>
            <button className={"btn" + (lockoutOn ? " btnOn" : "")} onClick={() => setLockoutOn((v) => !v)}>{lockoutOn ? "On" : "Off"}</button>
          </div>
          {lockoutOn && <Slider label="Lockout threshold" unit=" km/h" value={lockoutSpeed} min={10} max={40} step={1} onChange={setLockoutSpeed} />}
          </>)}

          <SectionLabel>Vehicle geometry (m)</SectionLabel>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", columnGap: 20, rowGap: 4 }}>
            <Slider label={isRigid ? "Wheelbase (front–rear axle)" : "Front–drive wheelbase"} unit="m" value={Lfd} min={4} max={8} step={0.1} onChange={customDim(setLfd)} />
            {!isRigid && <Slider label="Drive–tag wheelbase" unit="m" value={Ldt} min={1} max={3.5} step={0.1} onChange={customDim(setLdt)} />}
            <Slider label="Front overhang" unit="m" value={Fo} min={1.5} max={3.5} step={0.1} onChange={customDim(setFo)} />
            <Slider label="Rear overhang" unit="m" value={Ro} min={1} max={4} step={0.1} onChange={customDim(setRo)} />
            <Slider label="Body width" unit="m" value={Wb} min={2.3} max={2.6} step={0.01} onChange={customDim(setWb)} />
            <Slider label="Track width" unit="m" value={Tw} min={1.8} max={2.3} step={0.01} onChange={customDim(setTw)} />
          </div>
          <div style={{ fontSize: 15, color: COL.textDim, marginTop: 2, marginBottom: 4 }}>
            Overall length ≈ {(Lfd + Fo + geom.Ldt + Ro).toFixed(1)} m
          </div>
        </Collapsible>
      </div>

      <div style={{ padding: "10px 12px 0", fontSize: 15, color: COL.textDim, lineHeight: 1.5 }}>
        Wheels numbered 1–8: 1–2 front (nearside/offside), 3–4 drive-axle nearside pair (3 leftmost/outer, 4 inner), 5–6 drive-axle offside pair (5 inner, 6 rightmost/outer), 7–8 tag axle. Model: steady-state circular turn, no tyre slip. Tag axle angle set for zero-scrub rolling at the current ratio; when locked straight (ratio 0, or above the speed lockout), the dashed ghost outline shows the ideal angle it's deviating from — the "tag scrub angle" readout is that gap. The shaded band spans from the drive axle's inner wheel (3 or 6, whichever is tighter) out to the front axle's outer wheel (2 or 1) — the corridor the vehicle actually occupies through the turn. The outer tail-swing circle (rear corner) is shown as a plain dashed reference only.
      </div>
      </div>
    </div>
  );
}

function SectionLabel({ children }) {
  return (
    <div style={{ fontSize: 12, letterSpacing: 1.2, color: COL.tag, textTransform: "uppercase", margin: "2px 0 5px", borderBottom: "1px solid rgba(200,225,245,0.14)", paddingBottom: 2 }}>
      {children}
    </div>
  );
}

function Collapsible({ title, open, onToggle, children }) {
  return (
    <div style={{ marginBottom: 8 }}>
      <button
        onClick={onToggle}
        style={{
          display: "flex", justifyContent: "space-between", alignItems: "center", width: "100%",
          background: "transparent", border: "none", borderBottom: "1px solid rgba(200,225,245,0.14)",
          padding: "6px 0", cursor: "pointer", fontFamily: "'Barlow Condensed',sans-serif",
        }}
      >
        <span style={{ fontSize: 13, letterSpacing: 1.2, color: COL.tag, textTransform: "uppercase" }}>{title}</span>
        <span style={{ color: COL.textDim, fontFamily: "'Space Mono',monospace", fontSize: 14 }}>{open ? "▾ collapse" : "▸ expand"}</span>
      </button>
      {open && <div style={{ marginTop: 10 }}>{children}</div>}
    </div>
  );
}

function LegendDot({ color, label }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      <span style={{ width: 9, height: 9, borderRadius: 2, background: color, display: "inline-block" }} />
      {label}
    </span>
  );
}
