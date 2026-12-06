# Bus Steering Simulator — Project Notes

## What this is

An interactive plan-view (top-down) simulator of a 3-axle rigid bus: front axle
steers, drive axle is fixed (the pivot reference), tag axle counter-steers. It
visualises Ackermann-style steering geometry, swept turning paths, off-tracking,
tail swing, and front overhang for a tag-axle bus — modelled
loosely on Brisbane City Council's Volvo/Scania 6x2 tag-axle fleet.

The core is `tag-steering-simulator.jsx` — a React component (default
export, no required props), originally built and iterated as a Claude.ai
artifact, now ~4,000 lines and the bulk of the app. Around it:

- `src/main.jsx` — the Vite entry point; just renders the component.
- `src/simCore.js` — headless vehicle physics (`stepSim`), a deliberate fork
  of the component's drive-loop math for training/replay. Keep the two
  numerically identical (see its header comment).
- `src/wheelInput.js` — Gamepad API wheel/pedal input (see "Input tester").
- `src/course.js`, `src/env.js`, `src/policy.js`, `src/train.js`,
  `src/trainRun.js`, `src/trained-policy.json` — the single-corner ML
  training sandbox (`npm run train`); the component imports `env.js`,
  `policy.js` and the trained JSON for its ML Autopilot.
- `bcc-tag-bus-5054.png` — bus reference photo imported by the component.

**Read the relevant parts of the component before making changes** — it's
too big to skim, so grep for the feature you're touching and read its whole
state/effect/render path, plus the section of this file that covers it.

## Running it

This was built under claude.ai's artifact constraints (no React Router, no
external npm installs beyond a fixed allowlist, Tailwind core utilities only,
no `localStorage`/`sessionStorage`). None of those constraints apply here —
feel free to relax them (e.g. move inline styles to a proper Tailwind/CSS
setup, add localStorage persistence for the geometry sliders) if that's useful,
but be aware the current code deliberately avoids all of the above, so don't
assume it needs to stay that way.

This directory is its own Vite app: `npm install`, then `npm run dev` (or
`launch-dev.bat`, which also opens Chrome) serves it on port 5183
(`strictPort` — 5173 collides with other projects on this machine). Claude's
preview server uses 5184 (`--port 5184` in the repo's `.claude/launch.json`),
running against the same working tree. Pushes touching `TagSimSteer/` deploy to
GitHub Pages via `.github/workflows/deploy-tagsimsteer.yml`. It's no longer a
single-file drop-in: the component imports `./src/*` modules and
`bcc-tag-bus-5054.png` (a reference photo of the real bus, fleet #5054, with
its confirmed axle dimensions annotated — shown in the side panel below the
steering/throttle controls). The Google Fonts `@import` (Barlow Condensed,
Space Mono) is inlined via a `<style>` tag inside the component.

## Domain model — the physics

Standard 3-axle steady-state cornering kinematics (bicycle-model extended to a
third axle), **not** a dynamic/slip model — no tyre forces, no inertia, no
speed-dependent understeer. This is deliberate; the project is about geometry
and swept paths, not vehicle dynamics.

- **Chassis-local coordinate frame**: `x` = forward, `y` = left (nearside
  positive, offside negative). This convention is used *everywhere* — every
  geometry function takes/returns points in this frame unless explicitly
  transformed to world or screen space.
- **Drive axle is the pivot**: it's the only axle guaranteed not to steer, so
  the instantaneous turn centre `C` always lies on the line through it,
  perpendicular to the chassis centreline: `C = (0, R)` in chassis-local
  coordinates, where `R = Lfd / tan(deltaF)` (`Lfd` = front-to-drive
  wheelbase, `deltaF` = front steer angle in radians).
- **Tag axle steering**: computed from the same turn centre —
  `idealDeltaT = -atan(Ldt / R)`. A `tagRatio` slider scales this from ideal
  (1.0) down toward locked-straight (0), and a speed-based lockout forces it
  to 0 above a threshold speed (real tag axles lock out at speed for
  stability). The gap between ideal and applied angle is exposed as
  `scrubDeg` — how much the tyre would have to scrub sideways if not
  perfectly steered.
- **`isStraight` is `deltaFdeg === 0` exactly.** This was a real bug fixed
  during development — an earlier version treated anything under ~3° as
  "straight" and lost all curvature calculation for small angles. Don't
  reintroduce a tolerance here; the fine-grained steering slider (see below)
  exists specifically so users can dial in very small, very-large-radius
  turns without the model silently rounding them to infinite radius.
- **Straight-line equivalents**: every circular reference feature (swept
  paths, the off-tracking band, tail-swing line) degenerates into a straight
  line/band at `deltaFdeg === 0`, since a circle around a point at infinity
  *is* a straight line. This is handled as an explicit parallel code path in
  the render (see "straight-case" comments), not a special-cased absence of
  those features.

## Vehicle presets (tag vs rigid)

The header's **Vehicle** dropdown swaps the whole physical vehicle. `VEHICLE_PRESETS` (module-level,
above `computeGeometry`) holds, per preset: `axleConfig` (`"tag"` | `"rigid"`), the six geometry
values, and an optional `photo`/`photoAlt` for the side-panel reference image. Presets today: the
"Tag: Volvo/Scania 6x2 (14.5 m)" (id `bcc-tag`, default, with `bcc-tag-bus-5054.png`) and "Rigid: Volvo B7RLE 4x2 (12 m)".
Labels follow one pattern — `<Layout>: <make/model> <axles> (<length>)` — and the dropdown is
deliberately not upper-cased (unlike the other header buttons) so the closed select and the open list match.

- **Rigid = the tag model with the tag axle removed.** `Ldt` is forced to 0, so the rear axle *is* the
  drive axle and the pivot. In rigid mode the UI hides wheels 7/8, their legend entry, the tag-ratio
  and speed-lockout controls, the drive–tag wheelbase slider and the tag reference ring; the "Tag
  steer" readout becomes "Wheelbase" and the tail-swing readouts/dimension lines reference wheels 3/6.
- **Moving any geometry slider flips the dropdown to "Custom"** (`vehicleId` `"custom"`; `axleConfig`
  is unchanged, there is no in-app way to change layout other than picking a preset). Custom and any
  preset with `photo: null` show a live-dimensions caption in place of the photo. The rigid uses
  `rigid-bus-t2939.webp`, an AI-generated diagram (labelled B7RLE) whose numbers match the preset —
  it is *not* a measured vehicle. To change a preset's image, import it at the top of the file and
  set `photo` on the preset.
- Selecting a preset goes through the existing "dimensions changed" effect, so the pose and trail
  reset. The last chosen preset is remembered in `localStorage` (`tagsim.vehicle`); Save/Load
  round-trips `axleConfig` + `vehicleId` (older saves load as a tag/Custom).
- The rigid's numbers come from Volvo's B8R Low Entry data sheets (front track 2068, rear overhang
  3193, approved wheelbase 4500–6800); `Lfd`/`Fo` are chosen to make ~12 m. Body width and the 50°
  max steer are **assumed**, not sourced. Full lock gives a ~21.9 m turning circle.

## Wheel numbering convention (load-bearing — don't renumber)

```
1, 2   = front axle (nearside, offside) — steer
3, 4   = drive axle nearside dual pair — 3 is leftmost/outermost, 4 is inboard
5, 6   = drive axle offside dual pair  — 5 is inboard, 6 is rightmost/outermost
7, 8   = tag axle (nearside, offside) — counter-steer
```

**Odd = nearside = left. Even = offside = right.** This holds everywhere:
label placement, colour coding, dimension-line references. Wheels 3 and 6 are
treated as "hero" wheels throughout (bolder path circles, bigger badges) —
they're the outermost points of the drive axle and the ones most relevant to
off-tracking.

All 8 wheels render at the same physical size now (`WHEEL_HALF_LEN`/
`WHEEL_HALF_W`) — there was an earlier version with narrower dual-specific
tyre dimensions (`DUAL_HALF_LEN`/`DUAL_HALF_W`), which is now dead code left
in place (harmless, just unused). Feel free to remove it.

## Coordinate pipeline (chassis → world → screen)

1. **Chassis-local** (`{x, y}`): fixed geometry relative to the vehicle body,
   e.g. `geom.bodyCorners.FL`, `geom.wheelCenters.frontL`.
2. **World** via `poseTransform(point, pose)`: `pose = {x, y, theta}` is the
   vehicle's live position/heading, integrated continuously (dead-reckoning,
   Euler integration each animation frame — see the "Drive the turn" effect).
   This is the load-bearing design decision that makes steering changes feel
   continuous: **position is never reset when you change steering, tag ratio,
   or lockout** — only when the physical vehicle dimensions change (a
   different-size bus invalidates the old pose). Re-deriving position from
   "rotation about the current turn centre" was tried and abandoned — it broke
   continuity every time the turn centre moved (i.e. every steering input).
3. **Screen** via `toScreen(view, worldPoint)`, where `view = {scale,
   originX, originY}` is produced by `computeView()` / `computeEffectiveView()`.

## Two view modes + auto-blend + transition animation

- **Circle-centric**: auto-fits the whole swept circle, camera locked exactly
  on the turn centre every frame (no smoothing/lag — this was explicitly
  requested after an earlier version added continuous exponential smoothing
  that caused visible drift while turning).
- **Bus-centric**: fixed scale (vehicle length ≈ ⅓ × 1.2 of the map height),
  camera follows the vehicle position.
- **Auto-blend near straight-ahead**: below ±3° steering, the camera
  continuously blends toward bus-centric (a circle-centric view of a near-
  infinite radius isn't useful). This is a pure function of steering angle,
  not a time-based animation — see `computeEffectiveView()`.
- **Manual mode switch (the Bus/Circle toggle, bottom-left of the map)** is
  the *only* thing that gets an explicit animated pan: a 450ms eased
  (ease-in-out-cubic) blend between the old and new framing, recomputed live
  each frame from current pose/geom so it stays correct mid-turn or
  mid-animation. See `transition`/`transitionT` state and `TRANSITION_MS`.
  **Do not** reintroduce continuous per-frame smoothing for the steady state
  — that was tried and explicitly reverted because it breaks "circle centre
  stays exactly centred."

## Steering input resolution and rate limiting

`STEER_STEPS` (module-level, built once) is a uniform 0.5° step from −50° to
50° (the confirmed max front steer angle for this vehicle), built via integer
arithmetic (`Math.round(i * 5) / 10`) rather than repeated float addition to
avoid drift — same lesson as the fine-resolution version that used to live
here. An earlier version used non-uniform resolution (fine near
straight-ahead, coarse toward lock) to avoid collapsing small angles to
"straight"; that's no longer needed now that `isStraight` is still
`deltaFdeg === 0` exactly and steering changes are rate-limited/ramped anyway
(see below), so a uniform step is fine everywhere.

`SteppedSlider` maps a `<input type=range>`'s integer index onto
`STEER_STEPS` via `closestSteerIndex()`; the underlying app state
(`steerInput`) always stores the real angle value, not an index.

Keyboard steering has two speeds: plain ←/→ nudge one `STEER_STEPS` entry
(0.5°) at a time; Shift+←/→ jumps by `QUARTER_TURN_STEER_DEG` (5°) instead —
approximating a quarter *physical* turn of the wheel (90° of hand rotation),
for winding on a chunk of lock quickly without reaching for the mouse. Not
the naive `90 / STEERING_WHEEL_RATIO` (=6.25°): `STEERING_WHEEL_RATIO` is
only the *average* ratio across the full sweep, but the rack is deliberately
geared slower than that near dead-centre (`steerRampRate`, further up) —
exactly where this key mostly gets used — so the average-ratio figure
overshoots a real quarter turn there. 5° is a closer approximation for that
near-centre case. It's also, deliberately, a whole degree: a fractional value
like 6.25° sits exactly halfway between two `STEER_STEPS` entries, so
`closestSteerIndex()`'s tie-break (first-found-smallest, scanning the steps
ascending) picks a *different* neighbour depending on nudge direction —
+6.25 lands on 6.0°, -6.25 lands on -6.5° — making a left nudge and a right
nudge unequal. A whole-degree value is itself an exact `STEER_STEPS`
multiple, so added to any on-grid `steerInput` it lands exactly on-grid
again with no tie to break, left and right symmetric. `End` sets
`steerInput` straight to 0 — identical to clicking the "Straight" button,
just from the keyboard.

**Sign convention**: the UI-facing `steerInput` state is *inverted* relative
to the geometry angle — `deltaFdeg = -appliedSteerInput` — so that dragging
the slider right steers the bus right, which was a deliberate late fix (the
raw geometry angle has the opposite, more "mathematical" sign convention:
positive = steer toward nearside). Don't remove this indirection.

**`steerInput` is a target, not the applied angle.** The slider, arrow keys,
and the "Full lock left/right"/"Straight" buttons all just move `steerInput`;
a separate `appliedSteerInput` (state + `appliedSteerRef` for the imperative
loop) chases it every frame, capped by `steerRampRate()`, and it's
`appliedSteerInput` that feeds `deltaFdeg`/`computeGeometry` and the
`SteeringWheel` graphic. This models the time it physically takes to wind the
steering wheel — `LOCK_TO_LOCK_SECONDS` (4s) is the minimum time a full
lock-to-lock sweep takes at max input speed, deliberately independent of
vehicle speed (turning the wheel while parked still takes time).

The rate is **progressive, not constant**: `steerRampRate(absAngleDeg)`
returns a slower deg/s near dead-centre and a faster one near full lock
(`STEER_RATE_RATIO`, currently 2×), matching how a real variable-ratio rack is
geared slower near centre for stability and quicker near lock for
manoeuvrability. `STEER_MIN_RATE`/`STEER_MAX_RATE` are solved analytically
from `LOCK_TO_LOCK_SECONDS` and `STEER_RATE_RATIO` (see the comment above
`STEER_STEPS`), not hand-tuned, so changing either constant keeps the overall
lock-to-lock time correct. The ramp loop (a `useEffect` keyed on `steerInput`,
separate from the drive/pose loop) always uses the rate at the *current*
angle, not the target — so a sweep that passes through centre visibly slows
down there, same as the real thing.

The decorative `SteeringWheel` graphic's rotation (`wheelRotationDeg()`) is
derived from the same progressive rate profile via a closed-form integral,
rather than a flat multiplier — `STEERING_WHEEL_RATIO` (14.4, ~4 turns
lock-to-lock) is kept only as the *average* ratio, used to derive the assumed
constant physical hand-turning speed. Don't reintroduce a flat
`angleDeg * STEERING_WHEEL_RATIO` transform here; it would visually disagree
with the rate limit driving the actual front wheels.

## Driving controls: throttle, brake, horn, handbrake sounds

Speed is no longer a directly-set value (there used to be a draggable "Throttle" slider and a
"Drive the turn" button that just snapped speed to a flat 12km/h). It's now simulated every frame
from held-key state, via the same imperative drive loop that already did pose integration:

- **↑ / ↓ = throttle / brake**, tracked as plain refs (`throttleHeldRef`/`brakeHeldRef`), not React
  state — they change many times a second while held and never need to cause a render themselves,
  only the derived `speed` does. Handled in the same keydown/keyup effect as the existing ←/→
  steering-nudge keys (window-level listeners, ignored while an `INPUT`/`TEXTAREA` has focus).
- **Acceleration** (`throttleAccel`) is power-limited, not constant-force: strong low-speed pull
  tapering off toward `MAX_SPEED_KMH` (90), to a confirmed 0-90km/h in exactly `ZERO_TO_MAX_SECONDS`
  (25s). `THROTTLE_ACCEL_LOW`/`HIGH` aren't hand-tuned — they're solved analytically from that
  target and a chosen low/high ratio (`THROTTLE_ACCEL_RATIO`), the same closed-form technique
  `STEER_MIN_RATE`/`STEER_MAX_RATE` use for the steering ramp (see the comment above
  `THROTTLE_ACCEL_HIGH`). Changing `MAX_SPEED_KMH`, `ZERO_TO_MAX_SECONDS`, or the ratio keeps the
  0-90 time exact — don't hand-edit the accel constants directly.
- **Braking** (`brakeDecel`) ramps up the longer it's held — gentle service braking at first,
  firming to a hard-but-controlled stop over `BRAKE_RAMP_SECONDS`, via `brakeHeldSinceRef` (a
  timestamp reset every time the key transitions from up to down, not on OS key-repeat). Models a
  driver leaning harder on the pedal the longer a stop is taking, not a permanent soft brake or an
  instant panic stop.
- **No key held = coast at constant speed.** Rolling resistance/engine braking isn't modelled —
  consistent with the rest of the sim's steady-state-only physics (see "Domain model" above).
- **Space = horn**, played on loop while held (`hornAudioRef`) and stopped on keyup. `e.preventDefault()`
  on the Space keydown is load-bearing, not just for scroll: it also suppresses the browser's
  native "Space activates the focused button" behaviour, which would otherwise double as an
  unwanted click on whichever toggle button (Bus/Circle, Off-track, Construction, etc.) last had
  focus.
- **Handbrake sound effects** are driven by an effect keyed on `atRest` (`speed === 0`), not on
  `speed` directly — that boolean only flips on an actual rest/moving transition, so the effect
  doesn't re-run on every fractional-km/h change while driving. Coming to rest arms a
  `HANDBRAKE_ENGAGE_DELAY_MS` (2s) timer; if the bus pulls away again before it fires, the timer is
  cancelled (cleanup) and no sound plays at all — the handbrake was never actually set. If it does
  fire, `handbrakeEngagedRef` flips on and the engage sound plays; pulling away after that plays
  the release sound and clears the flag.
- **A window `blur` handler releases every held key/sound state.** Alt-tabbing away mid-keypress
  never delivers a `keyup`; without this the bus could keep silently accelerating, braking, or
  honking in the background.
- **The floating "Drive the turn"/"Stop" button is a convenience wrapper around the same physics,
  not a separate speed control.** Clicking it while stopped sets `driveToTargetRef.current =
  DRIVE_THE_TURN_TARGET_KMH` (10) — the drive loop then accelerates toward that target exactly as
  if ↑ were held, clamping to it and clearing the ref once reached, rather than snapping speed
  there instantly. Braking always clears `driveToTargetRef` (braking should win over any pending
  auto-ramp). While moving, the same button becomes an instant "■ Stop" (`setSpeed(0)`, no ramp —
  a deliberate asymmetry with the throttle side, since a one-click panic stop is the point) —
  **and Stop's onClick must also clear `driveToTargetRef.current` itself**, not just call
  `setSpeed(0)`. This was a real bug: clicking Stop before a "Drive the turn" ramp had reached its
  target zeroed `speed` but left the ref pointed at 10, so the very next drive-loop frame saw the
  still-pending target and immediately re-accelerated — the bus never actually reached a stable
  rest, so the handbrake sound effects (which only fire after 2s continuously at rest, see above)
  silently never triggered when driven from the buttons rather than the keyboard.

**The drive loop now runs continuously from mount, not just while `speed > 0`.** It used to bail
out entirely when not "animating"; now it has to keep watching for a throttle press even while
sitting at rest, so it can't stop. Two consequences, both load-bearing:
- It skips the `setPose`/trail-sampling work while genuinely idle (`speed === 0` and neither pedal
  held), so an idle bus doesn't force a render on every animation frame — only the cheap
  held-key/speed check runs.
- Anything that resets `pose` from *outside* the loop (Recenter, Load, the vehicle-dimension-change
  reset effect) must also reset `poseRef.current` directly, in the same place. Previously this
  didn't matter — the loop only started once "Drive the turn" was pressed, and resynced `poseRef`
  from `pose` at that point. Now the loop is always running, so if you add another spot that resets
  `pose` and forget `poseRef`, the very next animation frame will silently overwrite the reset with
  the loop's own stale last-known pose.

**Sound files aren't part of this repo.** `SOUND_HORN`/`SOUND_HANDBRAKE_ON`/`SOUND_HANDBRAKE_RELEASE`
point at `sounds/horn.mp3`, `sounds/handbrake-on.mp3`, `sounds/handbrake-release.mp3` under
`import.meta.env.BASE_URL` — plain runtime paths (not bundled ES imports, unlike the bus
photo/steering wheel image) so a missing file just 404s instead of breaking the build;
`playSound()`/`startHorn()` swallow the resulting rejected `play()` promise. Drop real recordings
into `public/sounds/` (see the README there) using those exact names. MP3 was picked as the
suggested format for short SFX like these — small, universally supported — but any browser-playable
format works since nothing transcodes them.

**The `BASE_URL` prefix is load-bearing, not decoration — don't go back to a bare
`"/sounds/..."`.** This app is deployed to GitHub Pages under a subpath (`vite.config.js` sets
`base` to `/TagSim/` when `GITHUB_ACTIONS` is set); a leading-slash path resolves against the
*domain* root regardless of that subpath, so it 404s on the deployed site even though the exact
same code works fine in local dev (where `base` is `/`, so the two happen to coincide) — this was a
real bug caught by testing the live deployment, not just local dev. `import.meta.env.BASE_URL` is
Vite's own always-correct-for-the-current-build answer to "what's the base path," and already ends
in a trailing slash, hence no leading slash on the `"sounds/..."` half.

## Input tester (`public/input-tester.html`)

A standalone, dependency-free page for checking a USB wheel + pedal set via the
browser Gamepad API — not part of the React app and not imported by it. Open it
directly in Chrome/Edge, or at `/input-tester.html` on the dev server / Pages
deploy (Vite copies `public/` verbatim). Per role (steering, throttle, brake):
"Detect" picks whichever axis moves, "Calibrate" records the real travel (pedal
rest/full, wheel min/centre/max), plus invert, deadzone and lock-to-lock degrees.
Mappings are saved to localStorage per device id and exportable as JSON.

**The sim consumes those mappings directly** (`src/wheelInput.js`): it reads
the same `tagsim.input.<gamepad id>` localStorage keys, so the tester must be
opened from the same origin as the sim (the header button does that), and it
reloads them on the `storage` event so recalibrating needs no refresh. Each
role is taken from the first connected device that maps it, so pedals that
enumerate as their own USB device work too. `steerValue`/`pedalValue` there
are copies of the tester's normalisation — keep the two in sync.

- **Steering**: the wheel's calibrated full range maps onto the sim wheel's
  full range (`SIM_WHEEL_HALF_RANGE_DEG`, 720°) through
  `roadAngleForWheelRotation`, the exact inverse of `wheelRotationDeg`, so the
  progressive rack applies and a device set to 1440° matches the on-screen
  wheel 1:1. The tester's `lockToLockDeg` is informational only. Last input
  wins: the wheel takes over only after moving `WHEEL_TAKEOVER_NORM` from
  where it sat when it last lost control, and releases when a key/slider/
  button writes a different `steerInput` or an autopilot engages. On takeover
  it chases the wheel at `steerRampRate` (no snap), then tracks it directly —
  no rate limit on top of real hands. While it owns steering the drive loop
  writes `appliedSteerRef` and keeps `steerInput`/`steerTargetRef` synced; the
  keyboard chase effect idles (not exits) meanwhile — see its comment for why.
  Fence Autopilot's "turn" phase still can't be interrupted.
- **Pedals**: throttle scales `throttleAccel` by pedal position; brake decel
  is `pedal × BRAKE_DECEL_MAX` (the pedal replaces the key's hold-time ramp),
  max'd with any key/auto-brake decel. Either pedal past
  `PEDAL_INPUT_THRESHOLD` exits ML Autopilot; throttle cancels Page Down.
- All analog input is ignored while the page is hidden/unfocused (frozen
  gamepad values would otherwise keep the bus accelerating).
- **Horn**: button 19 on the steering device (`DEFAULT_HORN_BUTTON`,
  overridable per device by a `hornButton` key in its saved config — the
  tester has no button-mapping UI yet). Space and the button are independent
  holds (`setHornHeld`), so releasing one doesn't cut the other off. Chrome
  doesn't count gamepad input as a user gesture, so the horn can't sound until
  the page has had one click/keypress.
- Not yet mapped: other wheel buttons, force feedback.

## Key metrics reported (all in `computeGeometry`'s return value)

- `R`, `turningDiameter`, `outerRadius` — basic turning-circle numbers.
- `offTracking` — the drive axle's own swept width, `|radii.w3 - radii.w6|`.
- `frontOverhang1` / `frontOverhang2` — **"front overhang"** (UI label; was "mowing the grass"
  until 2026-12, renamed at the user's request — the code identifiers stay
  `frontOverhang1`/`frontOverhang2` because `simCore.js` and the C# port share them): how far each
  front body corner (FL/FR) swings past its *own* wheel's path (wheel 1 or 2
  respectively). Positive means the nose cuts in beyond where that wheel tracks.
- `tailSwing7` / `tailSwing8` — how far each rear body corner (RL/RR) sits
  from its *own same-side* tag wheel's path (7 = nearside, 8 = offside).
  Whichever side is currently on the outside of the curve reads as the
  meaningful "swing" figure; the other reads the inside corner's tuck-in.
  This was iterated a few times (first against wheels 3/4, then corrected to
  7/8) — 7/8 (tag axle) is the current, intentional choice.
- `scrubDeg` — tag axle scrub angle when ratio < 1 or speed-locked.

Dimension lines for `frontOverhang1/frontOverhang2/tailSwing7/tailSwing8` are drawn radially
(perpendicular to each wheel's arc, since a circle's radius is perpendicular
to its tangent) via `radialDimWorldPoints()` + `<DimLine>`, gated behind the
**Dimensions** toggle (`showDims` state).

**Map button bar = two modes.** `Construction · Dimensions | Leave Trail · Look-ahead`, all
always visible, the inapplicable ones disabled (not hidden, so the bar doesn't jump). **Leave Trail
off** (`trailMode` false) is the teaching view — swept areas, hatching — where Construction and
Dimensions are enabled. **Leave Trail on** is the recording/driving view, where Look-ahead is
enabled and Construction/Dimensions are disabled (and not drawn, even if left toggled
on). The old Lines and Swept buttons were removed (2026-12): the trail always shows the body fill
plus the swept-wheelbase fill; the per-wheel track lines no longer exist. Turning Leave Trail off
hides the trail and pauses recording (it keeps the data) and eases the view back to the bus-centred
default (Bus mode, `DEFAULT_ZOOM` = 1.8, pan zero).

**Fence Autopilot parked; reset prompts instead.** The boundary auto-steer/governor ("Fence Autopilot")
is switched off and its UI hidden by `FENCE_AUTOPILOT_FEATURE = false` (top of the JSX) while the sim is
polished as a training tool; flip it to `true` to restore the state, C/R keys, banners, target markers and
Desired readout. In its place, in trail mode: (1) leaving the mapped area auto-brakes the bus to a normal
stop (Page Down ramp) and *then* shows a dialog — Reset / Keep going; (2) if the average frame time stays
over `SLOW_FRAME_MS` (50 ms) for 3 s (a long trail), a "Trail is slowing things down" dialog offers
Reset / Stop trail / Keep going (once per trail, re-armed by `clearTrail`). `resetAll()` (also the Reset
button) stops the bus, resets pose/zoom/pan and clears the trail.

**Reset / pan.** The bottom-left **Reset** button (always shown; replaces the old Recenter + Clear)
puts the bus back at `homePose()`, clears the trail, and resets zoom to `DEFAULT_ZOOM` (1.8) and pan to zero, easing the
camera via `recenterTransition`. **Pan** is mouse-drag on the map SVG (`pan` state, viewBox units,
added to `zoomedView`'s origin after zoom scaling; pointer capture on the svg). It complements
wheel-zoom, which still zooms about the viewBox centre.

## Visual language / colour coding

`COL` (module-level) is the single source of truth for the blueprint-style
dark theme. Notable mappings:
- `COL.front` (amber) = front axle / wheels 1,2 / front-overhang lines
- `COL.drive` (grey) = drive axle 3–6 (fixed, non-steering)
- `COL.tag` (coral) = tag axle 7,8
- `COL.w3` (lime) / `COL.w6` (violet) = the two "hero" drive-axle wheel path
  circles
- `COL.tailSwing` (amber/gold, `#ffd166`) = tail-swing reference line +
  tailSwing7/8 dimension lines
- `COL.pathOuter` (cyan) / `COL.pathInner` (coral, reused from `COL.tag`) =
  faint general reference rings (overall envelope, tag-inner path)

The shaded "pavement" band (off-tracking corridor) spans from the drive
axle's tighter wheel (3 or 6, whichever) out to the front axle's outer wheel
(1 or 2) — see the `showBand` toggle and the annulus/`longBandPoints` render
branches (circular vs straight-line versions).

**Default (non-trail) map = two swept areas, not a ring zoo.** As a teaching step before
"Drive the turn", outside trail mode the map shows only the *swept body* (annulus from the inner
body edge, `|R| − Wb/2`, out to the furthest body corner; `COL.bodyTrail`) under the *swept
wheelbase* (the off-tracking band; `COL.wheelTrail`) — the same two fills the trail records. The old
reference rings/lines (outer envelope, pivot, tag-inner, tail swing, wheel 3/6 paths) and their legend
entries now appear only with the **Construction** toggle (`showRefRings`; in trail mode they remain
the Look-ahead). Two crosshatched areas sit on top of the swept areas: red **tail swing** (rear
overhang outside the outer tag wheel's path) and green **front overhang** (front overhang
outside the outer front wheel's path), each an annulus clipped to its overhang rectangle. Straight
case: the two swept fills as parallel strips, no hatching.

Trail-mode look-aheads — the dash-dot-dash centreline, the dotted front wheel traces, the
wheel 3/6 lines and all the reference rings — end on **one shared line**: where the front-centre
of the bus would be after travelling `LOOKAHEAD_BEYOND_FRONT_M` (10 m), i.e. 10 m beyond the nose
(`lookAheadRotation`/`lookAheadTravel` in the component; a radial line round C when turning, a
cross-line when straight). Each path runs from its own current position to that line, so they all
end together and nothing wraps round at full lock. This replaced an earlier 40 m / 20 m window and a
45° cap. The outer envelope ring is the front outer *body corner's* path and must start at that
corner (`bodyCorners.F<side>`), not the front wheel (an earlier bug: it started ~2.75 m behind the
nose). Scale check: in the straight case the lines end exactly 10.00 m past the nose measured
against the 14.5 m body on screen.

## Layout structure

- Legend split into two overlay panels, top-left (nearside-associated) and
  top-right (offside-associated), directly on the map canvas.
- Floating "Drive the turn" / Stop button, bottom-right of the map.
- Bus/Circle toggle, bottom-left of the map.
- Side panel (beside the map, its rendered height also drives the map's
  height — see "Map sizing" in the component): always-visible "Radius grid"
  readouts, then a collapsible "Driver controls" (keyboard shortcut list,
  closed by default — collapsed on load so the panel fits a laptop screen
  without scrolling, and not needed at a glance on a touchscreen), then
  always-visible "Steering & throttle" and the bus reference photo. Below
  the map+panel row: a collapsible "Advanced settings" (tag ratio, lockout,
  vehicle geometry sliders, display toggles), closed by default.
- The header + map/side-panel row is deliberately sized to fit inside a
  touchscreen laptop's *browser viewport*, not its screen resolution —
  those aren't the same thing. A 2736×1824 Surface-class panel at Windows'
  default 200% scaling only gives the browser a ~1368×912 logical viewport,
  and the tab strip/address bar/taskbar eat a further ~150-180px of that
  before any page content is visible. Budget against the post-chrome
  number, not the raw viewport height, or a "fits on screen" layout will
  still scroll in practice. (Verified: current build measures ~730px for
  header+row, leaving headroom under a ~912px logical viewport even with
  chrome subtracted.)
- The whole map wrapper has `overflow: hidden` + CSS `contain: layout paint`,
  and the SVG content is wrapped in an actual `clipPath` (not just CSS
  `overflow: hidden` on the `<svg>`) — this was needed because the
  straight-road/band lines extend ±1000m in world space and were, at some
  zoom levels, affecting the *page's* scroll bounds, not just the SVG's
  visible area. If you add more far-extending geometry, make sure it stays
  inside the `<g clipPath="url(#mapClip)">` group.

## Imported site plans (map background)

"Upload Site Plan" (header toolbar, beside Save/Load) loads a **raster
image** (PNG/JPEG/WebP) as a scaled background layer under the
vehicle/trail, so a driver can rehearse against a real site layout (depot
lanes, a specific junction, etc.) instead of the abstract grid.

**Site plan library**: every image in `TagSimSteer/site-plans/` is also
offered in a "Site plan library…" dropdown beside it (hidden when the
folder is empty). To add one, commit a PNG/JPEG/WebP there and push — the
next Pages deploy lists it; no manifest to edit. Static hosting can't list
a directory at runtime, so `SITE_PLAN_LIBRARY` uses `import.meta.glob`
(eager, `?url`) to bundle each file as a hashed asset at build time, keyed
by its **original filename** (the `@25mm` scale tag is read from that,
not the hashed URL). A pick is fetched into a `File` and goes through the
same `loadSitePlan` pipeline as an upload — same markers, prompts and
start pose. The dropdown label is the filename without extension (and
without a trailing `=50m` marker-distance tag), so name
files for humans (`Waverly_Manchester.png`, `depot-exit@25mm.png`). Files
go into the JS bundle's asset set, so keep them to a sensible size (a few
MB each).

**This replaced an SVG + DXF vector importer** (inlined SVG markup, plus a
~720-line `src/dxfImport.js` handling LINE/ARC/LWPOLYLINE/HATCH, layer
colours, line weights/types, face polygonization, and a `BUS_START` layer
for the starting pose). That was dropped (2026-11) for simplicity: any
drawing tool, screenshot or aerial photo can export a PNG, and a high-ish
resolution raster looks fine at this app's zoom range. Recover it from git
history if vector import is ever needed again.

- **Scale**, in order of precedence (see `loadSitePlan`):
  1. **Marker pixels** painted by hand in an image editor (`SITE_MARKERS`,
     `findSiteMarkers`): exactly two **magenta** `#FF00FF` marks on
     features a known distance apart (kerb-gap ends, a bay length...).
     That distance comes from a **`=` filename tag** if there is one —
     `sherwood-depot=50m.png` = the marks are 50 m apart (`mm`, `cm` or
     `m`; `MARKER_DISTANCE_TAG_RE`) — so the plan loads with no prompt.
     Otherwise the user is prompted for it (last answer remembered in
     localStorage). One or 3+ magenta marks is an error and the import
     stops, rather than guessing; so is a `=` tag with no magenta marks.
     The sigil is deliberately not `@`: `@50m` already means 50 m *per
     pixel* (below), and a mix-up would mis-scale the plan silently.
  2. A **filename tag** — `depot-exit@25mm.png` = 25 mm of real ground per
     image pixel (`mm`, `cm` or `m`, optional `px`; `MAP_SCALE_TAG_RE`).
  3. A prompt for the image's real width in metres. Cancelling any prompt
     leaves the previous plan in place.
- **Start position (optional markers)**: one **cyan** `#00FFFF` mark = where
  the bus starts, one **yellow** `#FFFF00` mark = the direction it faces
  from there. The image is shifted so cyan lands at world (0,0)
  (`mapImage.centerX/centerY`), the bus is put there facing yellow, speed
  zeroed and the trail cleared (a new context, like a Load); Recenter and
  the vehicle-dimension reset return to that heading via `homePose()`. A
  mismatched pair (cyan without yellow, two cyans...) warns and loads the
  plan without a start position.
- **Marker detection**: a mark can be a single pixel or any small shape —
  dot, cross, ring, fiducial. Marker-coloured pixels within
  `SITE_MARKER_JOIN_PX` of each other (including a ring and its centre dot)
  form one mark, located at the **centre of its bounding box**, not the
  pixel average (a half-filled fiducial would bias that). Colour match is
  per-channel within `SITE_MARKER_TOLERANCE` (8), with pixels decoded via
  `createImageBitmap(..., {colorSpaceConversion: "none"})` so an embedded
  colour profile can't shift them. **Marked images must be PNG** — JPEG
  shifts the colours and the marks won't be found. Marks are left visible
  in the rendered plan (small enough not to matter).
- **Resolution guidance**: around 2–3 cm/px looks crisp at the default
  bus-view zoom (~3 cm per screen pixel) and goes soft, not jagged, at
  `MAX_ZOOM` (~1 cm per screen pixel). Keep the long side to roughly 8k px —
  a 200 × 150 m site at 25 mm/px is 8000 × 6000 px, ~190 MB decoded.
- **Placement**: one SVG `<image>`, centred on world (0,0) unless a start
  marker moved it, image-up = screen-up (world +x), no rotation, sized
  `widthM/heightM × view.scale` each render so it pans/zooms with
  everything else. Held as a `blob:` URL (no base64 copy in state), revoked
  when replaced or cleared.
- The grid pattern hides while a plan is loaded (`!mapImage` gate) — the
  two visually fight otherwise.
- Over a plan the palette switches for a light background: the bus body
  goes near-solid navy (`COL.mapBusFill`, was a near-transparent white
  that vanished) and the body swept area chocolate brown (`COL.mapBodyTrail`, `#7b3f00`
  at 0.7 group opacity — grey blended into asphalt, amber at 0.35 was too
  faint). The body-trail paths
  carry no fill of their own; they inherit it from the render group, so
  the cached trail elements don't need rebuilding when a plan loads.
- Not part of Save/Load, but the **last imported plan auto-reopens on page
  load**: the file blob plus its computed placement (scale, centre, start
  heading) is kept in IndexedDB (`saveLastSitePlan`/`loadLastSitePlan`, db
  `tagsim`, store `sitePlan` — too big for localStorage), so no scale
  re-prompt. The bus is put at the plan's start pose. "Clear Site Plan" forgets it.
- **No in-app click-and-measure calibration or image rotation**, and no
  geo-referenced basemap (tiles, lat/lon) — the world frame stays plain
  metres. An aerial photo works today: mark two points of known distance
  apart in an image editor, or enter its ground width.
- `src/course.js`'s single-corner course generator (used by the ML
  pipeline, see "Porting to 3D / C#") is unrelated to this.

`site-plans/depot-exit@25mm.png` (in the library) is a worked example: a depot
driveway meeting a public road, 70 × 50 m at 25 mm/px (2800 × 2000 px),
rendered from `depot-exit.svg` (1 unit = 1 mm) with headless Chrome. The
bus starts at the image centre. `depot-exit-marked=8m.png` is the same image
with markers: magenta single pixels on the two ends of the 8 m kerb gap
(the `=8m` tag supplies that distance, so there's no prompt), a cyan cross near the foot of the driveway, and a
yellow pixel up the driveway from it. Its source `depot-exit.svg` and the
other files in `docs/example-site-plans/` are SVG/DXF sources from the old
vector importer — export them
to PNG at a known mm/px to use them now.

## Porting to 3D / C#

`computeGeometry` (and its small helper functions — `wheelStaticCorners`,
`wheelLocalPts`, `rotatePt`, the `WHEEL_HALF_LEN`/`WHEEL_HALF_W`/`DUAL_GAP`
constants) has been ported to plain C# at
`TagSim3D/Geometry/TagBusGeometry.cs`. Rationale: this simulator was
originally built to visually confirm the steering geometry calculations, and
that job was done long ago — the geometry model itself has been stable for a
long time, while almost everything else in this file (view modes, trail
rendering, colour coding, dimension lines) is 2D-plan-view display sugar with
no 3D equivalent. So the geometry engine is the one thing worth extracting
now, ahead of any 3D engine decision, rather than waiting for a full 3D
project to exist first.

**This JS file stays the source of truth for the kinematic model.** If a bug
or a tweak to the geometry math turns up here (in `computeGeometry` or its
helpers) — record it in this section, even briefly, so it's a page any future
TagSim3D work reads before touching `TagBusGeometry.cs`. Don't assume the C#
port silently stays in sync; nothing currently automates that.

- **Rigid axle layout (2026-12):** `computeGeometry` takes an `axleConfig` param (`"tag"` default, or
  `"rigid"`). Rigid forces `Ldt = 0` (the returned `Ldt` is the *effective* one) and measures
  `tailSwing7`/`tailSwing8` against drive wheels 3/6 (`radii.w3`/`radii.w6`) instead of tag wheels
  7/8; it also returns `isRigid`. Mirrored in `src/simCore.js`. `TagBusGeometry.cs` has **not** been
  updated — port this before using a rigid in TagSim3D.

The dead-reckoning pose-integration loop (lives in the "Drive the turn"
effect, not in `computeGeometry` itself — see "Coordinate pipeline" above)
has also been ported, to `TagSim3D/Geometry/PoseIntegrator.cs`
(`Pose`/`PoseIntegrator.Step`, plus `Pose.Transform` for `poseTransform`).
Same rule applies: this JS effect stays the source of truth for the
integration math.

- **Sub-stepping (2026-10-05):** the drive loop now splits each frame's
  `dt` into Euler sub-steps of at most `POSE_SUBSTEP_MAX_HEADING` (1°) of
  heading change each, instead of one step per frame. At speed on full lock
  a single 30fps frame turned the bus 6-12°, so its own path (and the trail
  recording it) was a visible polygon. `PoseIntegrator.Step` is still one
  Euler step and needs no change — a TagSim3D caller should loop it the same
  way (or use a fixed small physics timestep) rather than one step per
  rendered frame.

Not ported: `innerDriveRadius` (already dead/unused here — see "Known rough
edges" below).

**Explicitly not intended for porting: `src/course.js`, `src/env.js`,
`src/train.js`, `src/policy.js`** (the corridor/course model, RL
observation/reward layer, and CEM training loop built on top of the geometry
engine above). These stay scoped to this sub-project as a self-contained 2D
training sandbox. TagSim3D's road/corridor geometry (centerline, width,
curbs, no-mow zones) will be authored freehand in the Unity editor (Splines/
ProBuilder/Path Creator), not generated from or synced with this JS course
model — so unlike `computeGeometry`/`PoseIntegrator`, there is no port to
keep in sync here, and no expectation that a future ML addon for TagSim3D
reuses this course/env/training code directly. If TagSim3D eventually gets
an ML addon, it will most likely be built against the Unity scene itself
(e.g. via Unity ML-Agents) rather than by porting this pipeline.

## Known rough edges / things not yet done

- `DUAL_HALF_LEN`/`DUAL_HALF_W` are now dead code (see wheel numbering
  section above).
- The `innerDriveRadius` local variable in `computeGeometry` is computed but
  unused (leftover from an earlier version of the off-tracking calc).
- No *automatic* persistence — refreshing the page still resets everything to
  defaults. There's now an explicit Save/Load pair (header toolbar, top
  right) that round-trips vehicle geometry, steering/tag/lockout/display
  settings, live pose, and the trail buffer through a downloaded JSON file —
  see `buildSaveData`/`applySaveData`/`handleSave`/`handleLoadFile`. Chosen
  over localStorage (which would auto-restore silently on refresh) so a save
  is an explicit, shareable/backup-able file instead of invisible browser
  state — localStorage remains a reasonable follow-up for "remember my last
  session" if that's ever wanted alongside this.
- Vehicle geometry defaults (`Lfd=7.0, Ldt=1.4, Fo=2.75, Ro=3.35, Wb=2.48,
  Tw=2.1`) reflect the confirmed dimensions of the person's actual BCC
  Volvo/Scania 6x2 tag-axle bus: overall length 14.5m (2.75 + 7.0 + 1.4 +
  3.35), body width 2.48m excluding mirrors. `Tw` (axle track width) still
  has no compliance-plate figure and remains an adjustable estimate — don't
  present it as authoritative like the others.
