# GhostLane — Project Brief

> Claude Code: read this entire file before writing any code. It is the source of truth for the project.

---

## 0. How to work

- Read the whole brief first. Then create:
  - `CLAUDE.md`: architecture, the invariants in §2–§3, design tokens, commands. Keep it current.
  - `PLAN.md`: the milestone checklist from §11. Tick items off as you go.
- Build in the milestones in §11. Every milestone ends with: `npm test` passing, `npm run build` with zero errors, and a short report covering what works, what doesn't, and what I should check on a real device.
- **Stop after Milestone 2** and ask me to test with real track videos before continuing.
- If anything in this brief is technically wrong, or there is a clearly better approach, say so and propose the change before building it. Don't deviate silently.
- No placeholder stubs or TODOs inside a finished milestone. If something has to be cut, list it explicitly in the report.

---

## 1. Product

GhostLane is a client-side web app for **sprint coaches and their squads**. The coach loads a video of a sprint rep. The app measures the time and speed curve of each athlete in the clip. When a run is faster, the coach can approve it as that athlete's **personal record (PR)** for the event.

In any later video, GhostLane draws a **ghost runner** that moves exactly like a chosen PR (or a target time, or a teammate's PR). The ghost is placed in the new video's perspective and shows live time and distance gaps, like the ghost car in a racing game.

**Users:** a coach managing a squad of many athletes. The app is used equally on a **phone at the track** and on a **laptop at home**.

**How videos are filmed:**
- Always **side-on**: the runner crosses the frame. Never filmed down the lane.
- Either from a **tripod**, or by someone **panning a phone from one spot** to follow the runner. Occasionally the camera moves alongside the runner.
- **Assume no cones or markers.** The start line and finish line are visible. Other lines at known distances (relay marks, other start lines) are only sometimes visible.

**Events:**
- 30 m fly, 40 m, 60 m, 100 m, and custom straight-line distances.
- 150 m, 200 m and 400 m: timing and records are supported. The ghost overlay works only on straight sections, because the bend is out of scope for v1. On the bend, show the off-screen radar and HUD gap instead.

---

## 2. Non-negotiable rules

1. **Local and private.**
   - No backend, accounts, analytics, or runtime network requests.
   - Bundle the MediaPipe WASM and model files with the app so it works offline at the track.
   - Videos never leave the device.
   - Athletes may be minors, so provide "Delete athlete and all their data".
2. **Records are camera-agnostic.**
   - Never store pixels or screen coordinates as a record.
   - A run is stored as a kinematic curve `(t_s, distance_m, velocity_mps)` plus metadata.
   - Any record must be renderable into any future video: any camera, aspect ratio, frame rate, direction (L→R or R→L), tripod or panning.
3. **Honest timing.**
   - Every time shows its uncertainty.
   - Never display more decimal places than the measurement supports. For example, at 30 fps show `10.47 ±0.03`, never `10.468`.
   - Splits and speeds derived from estimates, not direct line crossings, are labelled **"est."** with a confidence level (high / medium / low).
4. **Computer vision assists; the coach decides.**
   - Automatic tracking only ever *proposes* frames and positions.
   - Every proposal can be corrected by hand.
   - The whole app works with tracking disabled or failed.
5. **Testable against ground truth.** A synthetic demo with known true kinematics (§10) powers both the one-click demo and the automated accuracy tests.

---

## 3. Timing rules (invariants)

**When the clock starts and stops**
- **Block / standing start:** `t = 0` at the athlete's first visible movement. The coach marks the frame and the tracker may suggest one. Reaction time is not included, and the UI says "timed from first movement".
- **Flying start:** `t = 0` when the torso crosses the fly start line.
- **Finish:** when the **torso** crosses the finish line, following the athletics rule (not the head, arm or foot). When tracking data exists, interpolate between the last frame before the crossing and the first frame after it, using the torso's screen position, for sub-frame precision.

**Frame times**
- Frame times come from **actual presentation timestamps (PTS)**, never `frameIndex / fps`. Phone videos are often variable frame rate.
- On load, build a per-frame timestamp table from the container's sample tables with `mp4box.js`:
  - **Never load the whole file into memory.** Phone clips can be hundreds of MB and will crash a mobile tab. Read the file incrementally with `File.slice()`, feeding mp4box only the byte ranges it asks for, until the `moov` box is parsed. On phone files `moov` is often at the end, so follow the offset mp4box requests.
  - Apply the edit list (`elst`) when computing presentation times.
  - Check the table against the first few `requestVideoFrameCallback` `mediaTime` values and correct any constant offset. A constant offset cancels out of race times, but it makes stepping land on the wrong frame.
- **Fallback when demuxing fails** (for example WebM):
  - Do not pre-scan at a high `playbackRate`: browsers drop frames, so the table would have holes.
  - Use the frame intervals observed during normal-speed playback.
  - Near each mark, step frame by frame with `requestVideoFrameCallback` to get exact frame times.
- To step to frame *n* reliably, seek to the midpoint between PTS[n] and PTS[n+1].

**Slow motion**
- `slowMoFactor = captureFps / playbackFps`. For example, 240 fps capture played at 30 fps gives 8.
- Real time = video time ÷ slowMoFactor.
- Auto-detect: a file whose own frame rate is 100 fps or more is a real-time high-fps file (factor 1). Otherwise ask "Was this filmed in slow motion?" with presets 120→30 (4×), 240→30 (8×), and custom.
- Warn that iPhone "Slo-mo" exports can contain **speed ramps** (normal → slow → normal), which make a single factor wrong. Recommend sharing the original file.

**Uncertainty**
- Per mark: ± one frame at the true capture rate.
- Combine the start and finish uncertainties for the total time, and show the result.
- Respect video rotation metadata, because portrait phone clips are common.

---

## 4. Measuring each runner's curve d(t)

### 4.1 Select runners
- At the start frame, the coach taps a runner and assigns an athlete from the squad.
- Several runners per clip are allowed (adjacent lanes). Each is analysed separately.

### 4.2 Track
Run `@mediapipe/tasks-vision` in a **Web Worker**:
- Use **ObjectDetector** person boxes for robust tracking of small, distant runners.
- Run **PoseLandmarker** on the cropped box to get the torso point (hip and shoulder midpoint) when the runner is large enough.
- Associate detections across frames by IoU plus box size and colour, keeping the identity the coach tapped.
- Sample adaptively, only between the start and finish, with a progress bar:
  - About 15–20 Hz of real time across the run. That is enough for a smooth speed curve.
  - Every frame (up to 60 Hz of real time) within ±0.25 s of the start, the finish and each anchor, for sub-frame crossing times.
- Feature-detect WebGL inside the Worker (`OffscreenCanvas`). If it is unavailable or the context is lost, as can happen on some mobile browsers, fall back to MediaPipe's CPU delegate in the worker, or to chunked processing on the main thread. Show which mode is in use.
- Cache results per video fingerprint.
- The coach can drag, add or delete torso keyframes at any frame. Gaps are filled by monotone cubic (PCHIP) interpolation.

### 4.3 Anchors
- The start and finish crossings are always marked; the tracker suggests frames.
- The coach can add extra anchors: "torso crosses a line at X m" (relay marks, another event's start line, cones if present).

### 4.4 Camera model
One model covers both the tripod and the panning case.

**Model**
- The camera stays at one position and only rotates (pans). A tripod is the special case where the pan never changes.
- Unknowns:
  - `L`: perpendicular distance from the camera to the lane
  - `s0`: track distance of the point nearest the camera
  - `θ0`: initial pan angle
  - `k`: a pan-scale factor (≈ 1) that absorbs focal-length error and slow drift in the pan estimate
- `f` (focal length in pixels) is initialised from the lens and treated as known; `k` corrects its error.
- At frame *t*, the pan angle is `θ(t) = θ0 + k · accumulatedPanAngle(t)`, where the pan angle comes from the estimator below.
- The runner's bearing is `φ(t) = θ(t) + atan((xRunner(t) − cx) / f)`.
- Along-track position: `s(t) = s0 + L · tan(φ(t))`.
- Range to the runner: `r(t) = L / cos(φ(t))`.

**Estimating the pan**
- Downscale frames to grayscale.
- Mask out the runner boxes.
- Run block matching or phase correlation on several background regions, on strided keyframes (about 15–20 Hz) rather than every frame.
  - Match each keyframe against the previous one, and also against an older reference keyframe while they still overlap. This limits drift accumulating over a 10 s pan.
- **Convert every block match to an angle before combining:** `Δθ = atan((x2 − cx)/f) − atan((x1 − cx)/f)`.
  - Near the edge of a phone's main lens, one degree of pan moves the image about 40% more pixels than at the centre, so a median of raw pixel shifts is biased.
  - Take a robust median of the angles, then accumulate.
- Estimate vertical shift (camera pitch, `pitch(t)`) the same way, because handheld pans dip and rise.
- Ignore track-surface lane lines: they are horizontal and carry no horizontal-motion information. Prefer textured background such as fences, stands and trees.
- For a tripod clip, the estimated shift should stay near zero; snap it to zero when it does.

**Solving for the unknowns**
- Initialise `f` from a typical phone main-camera horizontal field of view (about 65–70° in landscape), with a user override.
- Use least squares (Gauss–Newton or Levenberg–Marquardt):
  - **Hard constraints:** the anchors must land at their known distances.
  - **Soft, low-weight constraint:** the runner's apparent height, `hPx ≈ f · H · postureFactor / r`, where `H` is the athlete's height and `postureFactor ≈ 0.9`. Use the median over short windows.
    - **Only use frames where the runner is upright.** For block and standing starts, exclude the drive phase: roughly the first 2 s, or until the box shape and pose torso angle show an upright posture. A crouched sprinter is only about 0.6–0.7 of standing height and would look much farther away, tilting the whole solution.
  - **Fix `k = 1` in tripod mode,** where the pan is zero and `k` has no effect. Otherwise give it a weak prior toward 1, so the solver's matrix never goes singular.
  - **Weak prior on `s0`:** in clip setup, ask "Where was the camera?" (Near start / Middle (default) / Near finish).
- With only the start and finish as anchors there are more unknowns than hard constraints, so the height constraint and the prior are what pin the solution. Report the fit residuals and lower the confidence label when they are large.

**Fallbacks**
- **Motion estimation fails** (low texture, shaky handheld, or the camera moves alongside): use the runner-relative method. Take distance increments from the runner's apparent motion, scaled by their pixel height, then rescale piecewise so the curve hits every anchor exactly. Set confidence to medium or low.
- **Only start and finish usable, no tracking:** fit the sprint model (§5) to the total time, using the athlete's τ from previous runs or the default. Label all splits **"model est."**.

### 4.5 Clean-up and outputs

**Clean-up**
- Enforce `d(t)` non-decreasing.
- Resample to a uniform 100 Hz.
- Compute a smoothed non-parametric curve (Savitzky–Golay) and a fitted sprint model (§5).
- Derive velocity from the smoothed curve.
- Flag physically implausible values (v > 13 m/s, |a| > 10 m/s²).

**Outputs**
- Total time ± uncertainty
- Average speed
- Peak speed, and the time and distance where it happened
- Splits: every 10 m up to 100 m, every 50 m beyond, plus every anchor. Include cumulative time and segment average speed.
- Confidence label
- Speeds in both m/s and km/h

---

## 5. Sprint model (`engine/sprintModel.ts`)

All formulas are written in plain text. Use them as given.

**Block or standing start** (mono-exponential model):
```
v(t) = vmax · (1 − e^(−t/τ))
d(t) = vmax · (t + τ·e^(−t/τ) − τ)
```

**With a fatigue term,** used only when the data supports it (runs of about 6 s or longer), with `c ≥ 0`:
```
v(t) = vmax · (1 − e^(−t/τ)) − c·t
d(t) = vmax · (t + τ·e^(−t/τ) − τ) − c·t²/2
```

**Flying start:** either a constant velocity, or
```
v(t) = vEntry + (vmax − vEntry) · (1 − e^(−t/τf))
```

**Fitting:** non-linear least squares of `d(t)` against measured points or anchors. Store the fitted `vmax`, `τ` and `c` with the run.

**Target-time ghost**
- **If the athlete has a PR for that event (default):** time-scale the PR curve with `dTarget(t) = dPR(t · T_PR / T_target)`. This keeps the athlete's own acceleration pattern.
- **Otherwise:**
  - Use `τ` = median of the athlete's fitted runs, or 1.2 s by default.
  - Use `c` from their history, or 0.
  - Solve `vmax` by bisection so that `d(T_target) = D` to within 1 mm.
  - Show the implied top speed and warn when it is unrealistic.

---

## 6. Ghosts

**Sources**
- The athlete's PR (default)
- Any saved run
- A teammate's PR ("race your teammate")
- The squad's best for the event
- A target time

Up to **3 ghosts at once**, each with its own colour and label (for example `PR 11.24`, `TARGET 10.95`, `SAM 11.02`).

**Synchronisation**
- The ghost's `t = 0` is the runner's `t = 0`.
- Before `t = 0`, a block-start ghost holds a set position at the line, and a fly ghost approaches at its entry speed.
- After the ghost's finish time, it does not freeze on the line. It keeps running past the finish, slowing gently from its finish speed, and fades out after about 2 s, so a runner who is behind can still see it.

**Gaps**
- Distance gap: `d_ghost(t) − d_runner(t)`
- Time gap: `t_runner(d) − t_ghost(d)` at the runner's current distance
- Show both. Use emerald when the runner is ahead and crimson when behind.

**Placement**
- Project the ghost's track distance through the same camera model (§4.4):
  - `φg = atan((s_g − s0) / L)`
  - `x = cx + f · tan(φg − θ(t))`
  - `range = L / cos(φg)`
  - Pixel height = `f · H_ghost · postureFactor / range`, where `H_ghost` is the height of the athlete the ghost belongs to.
- **Foot line:** reference the live runner, so camera tilt is absorbed automatically and the ghost never floats or sinks.
  - Take the runner's ground-contact baseline `yGround(t)`: the lowest foot point, smoothed over a stride so it doesn't bounce.
  - Add the depth difference: `yGhost(t) = yGround(t) + b · (1/range_ghost − 1/range_runner)`, with `b` fitted from the tracked data.
  - When the runner isn't tracked, use a fitted ground line `yFoot = a + b / range`, corrected by the estimated camera `pitch(t)`.
- Lane: the default is the same lane, drawn translucent. The option "adjacent lane" offsets the ghost by 1.22 m in depth.
- Direction: R→L and L→R are handled automatically from the anchors.

**Off-screen radar**
- When a ghost is outside the frame, pin a broadcast-style edge indicator to that side, e.g. `PR ▸ +1.85 m (−0.21 s)`.

**Render modes**
- **Pace line:** a perspective-angled glowing line across the lane at the ghost's distance, a translucent vertical light beam, and a floating pill showing the live gap.
- **Silhouette:** a translucent sprinter silhouette with a soft glow.
  - Gait phase integrates stride frequency from the current speed.
  - Arm swing, knee lift and leg extension follow the phase.
  - Forward lean follows acceleration: steep in the drive phase, upright at top speed.
- **Skeleton:** a neon joint-and-bone rig with a short afterimage trail.

**Controls:** mode, opacity, scale fine-tune (0.8–1.2×), and HUD on/off.

**Drawing:** a canvas overlay sized to the displayed video rectangle, using devicePixelRatio. Redraw on every presented frame (`requestVideoFrameCallback`, with a `requestAnimationFrame` fallback) and on seek, resize and orientation change.

---

## 7. Squad, records and storage

### 7.1 Data model (illustrative)
```ts
type StartType = 'blocks' | 'standing' | 'flying';
interface EventKey { distanceM: number; startType: StartType }   // PRs are per athlete per EventKey
interface Athlete { id: string; name: string; heightM: number; group?: string; notes?: string; updatedAt: number }
interface Run {
  id: string; athleteId: string; event: EventKey; recordedAt: number;
  totalTimeS: number; uncertaintyS: number; confidence: 'high' | 'medium' | 'low';
  curve: { t: number; d: number; v: number }[];        // 100 Hz, camera-agnostic
  model: { vmax: number; tau: number; c: number };
  anchors: { distanceM: number; tS: number }[];
  source: { fileName: string; fingerprint: string; captureFps: number; slowMoFactor: number; cameraMode: 'tripod' | 'pan' | 'fallback' };
  tags: string[]; windMps?: number; notes?: string; isDemo?: boolean;
  schemaVersion: number; updatedAt: number;
}
interface PersonalRecord { athleteId: string; event: EventKey; runId: string; approvedAt: number; previousRunIds: string[] }
```

### 7.2 PR approval
- When a run beats the athlete's PR for that exact event (distance **and** start type), or no PR exists yet, show a high-contrast **NEW PR** banner with the improvement (e.g. "−0.18 s vs 11.42").
- Offer two buttons: **Approve as PR** and **Save as normal run**. Never auto-approve.
- The coach can change which run is the PR, delete runs, and add tags: wind-aided, spikes, flats, training, competition. Wind speed is an optional field.

### 7.3 Squad screens
- **Roster:** groups, add or edit athletes. Height is required for ghost scaling; default 1.75 m, flagged until set.
- **Athlete page:** PRs per event, a progression chart, and run history.
- **Event leaderboard:** filter by group and date range.

### 7.4 Storage
- IndexedDB via `idb`, with `schemaVersion` and migrations. Stable UUIDs and `updatedAt` on everything.
- **Backup:** export and import a squad backup (`.json`) with merge: newest `updatedAt` wins, and nothing is ever silently deleted. Per-athlete export too.
  - In v1, this file is how data moves between phone and laptop (AirDrop, Drive and so on). Keep the structure ready for a future sync feature.
- **Persistence:**
  - Call `navigator.storage.persist()`.
  - Show storage status.
  - Remind the coach to back up regularly. Safari can clear a site's data after about 7 days without a visit unless the app is installed to the Home Screen, so prompt for installation on iOS.
- **Videos:**
  - Not stored by default. Save a fingerprint (name, size, duration, and a hash of the first MB) so reopening the same file restores its analysis.
  - Optional "Keep video in app", with a size warning.

---

## 8. UX and design

### 8.1 Visual style
A broadcast telemetry desk (Olympic or F1 graphics): sharp, purposeful, zero clutter.

| Token | Value |
|---|---|
| Background | `#080A0F` |
| Panels | `#11151E`, 1px `#1E2534` borders |
| Text / muted labels | `#F3F6FC` / `#8B95A9` (uppercase, tracked micro-labels) |
| Ghost 1 / 2 / 3 | Cyan `#00E5FF` / Gold `#FFB800` / Violet `#B388FF` |
| Ahead / behind | `#00E676` / `#FF3B5C` |

- **Fonts:** Inter or system-ui for interface text. Every clock, speed, split and delta uses `font-variant-numeric: tabular-nums` in a monospace font (JetBrains Mono or ui-monospace), so numbers never jitter.
- **Sunlight mode:** a high-contrast light theme for outdoor phone use at the track, switchable in one tap.

### 8.2 Layouts (all three are first-class)
- **Desktop:**
  - Video stage taking about 65–70% of the screen, with the on-video HUD:
    - top-left: event and race clock
    - top-right: live speed and gap pill
    - bottom: transport controls
  - Right rail with tabs: **Analyse**, **Ghosts**, **Results**.
  - Bottom chart deck.
- **Phone, portrait:** video at the top, controls in a bottom sheet with the same tabs, collapsible chart.
- **Phone, landscape:** full-bleed video with minimal transport and HUD.
- **Touch:**
  - Pinch-zoom and pan on the video while marking.
  - A magnifier loupe while placing any point.
  - 44 px minimum tap targets.

### 8.3 Transport and controls
- Play/pause, ±1 frame and ±10 frame steps, a scrubber, and playback speed from 0.1× to 1×.
- Desktop keys:
  - `Space`: play/pause
  - `←` / `→`: step 1 frame
  - `Shift+←` / `Shift+→`: step 10 frames
  - `S`: mark start
  - `F`: mark finish
  - `A`: add anchor
  - `G`: toggle ghosts

### 8.4 Guided analysis flow
1. **Clip setup:** event, start type, slow-mo factor, which athletes are in the clip, and where the camera was (near start / middle / near finish).
2. **Mark:** start and finish frames, plus optional anchors.
3. **Track and check:** the tracker runs and the coach reviews and corrects the curve.
4. **Results and approve:** time ± uncertainty, splits, speed curve, PR banner.

Autosave a draft at every step so no work is ever lost.

### 8.5 Chart
- Speed against time (toggle to against distance), plus the ghost-gap line.
- The playhead is synced with the video, and clicking or dragging the chart scrubs the video.
- Use uPlot or a custom canvas.

### 8.6 "How to film" card
Show this in the app, and link to it from empty states:
- Use the 1× lens (not ultra-wide), in landscape.
- Use the highest frame rate available: 120 or 240 fps, or at least 60.
- Don't zoom during the rep.
- When panning, stand in one spot roughly level with the middle of the run.
- Make sure the start and finish lines are in shot when the athlete crosses them.
- On a tripod, stand far enough back to see the whole segment.

### 8.7 States and errors
- Empty states that teach the next step.
- Clear errors for unsupported codecs, with a suggestion to re-export.
- Basic accessibility: focus states, labels, contrast.

---

## 9. Tech stack and structure

- **Core:** Vite + React 18 + TypeScript (strict), Tailwind CSS, `lucide-react`.
- **Libraries:**
  - `idb`
  - `@mediapipe/tasks-vision` (local assets, in a Worker)
  - `mp4box.js`
  - `vite-plugin-pwa` (offline, installable). The MediaPipe WASM and model files total roughly 20–25 MB, well above Workbox's default 2 MB per-file precache limit. Raise `maximumFileSizeToCacheInBytes`, or runtime-cache the model folder, so the build succeeds and the app works offline.
  - `uPlot`
- **Testing:** Vitest (engine), plus Playwright smoke tests on the demo in desktop and mobile viewports.
- **Engine rules:**
  - The engine is pure TypeScript with no DOM access, so it is unit-testable.
  - Keep it sport-agnostic. Timing, kinematics, the camera model and ghost sampling must not assume running. Only the gait rig is running-specific.
- **Video export (M6):**
  - Use WebCodecs `VideoEncoder` with an MP4 muxer (such as mediabunny or mp4-muxer).
  - Fall back to MediaRecorder. MediaRecorder's WebM output lacks a duration and seek index, so fix that or warn about it.

```text
src/
  types/              domain types (§7.1)
  engine/             pure TS, fully unit-tested
    timing.ts         PTS table, slow-mo factor, uncertainty, sub-frame crossing interpolation
    kinematics.ts     resampling, monotone enforcement, Savitzky–Golay, velocity, splits, stats
    sprintModel.ts    model, fitting, target-time solver, PR time-scaling
    cameraModel.ts    pan model, least-squares solver, projection s↔screen, runner-relative fallback
    motion.ts         background pan-shift estimation (called from the worker)
    ghost.ts          ghost sampling, sync, distance and time gaps
  sources/
    FrameSource.ts    shared interface: frame count, PTS table, seekToFrame, draw(ctx)
    VideoFileSource.ts
    SyntheticSource.ts  deterministic demo renderer with ground truth (§10)
  workers/
    vision.worker.ts  MediaPipe detection and pose, plus motion estimation
  render/
    ghostRig.ts       pace line, silhouette and skeleton renderers, radar, HUD
  storage/
    db.ts             IndexedDB schema, migrations, backup export/import and merge
  components/         VideoStage, Transport, AnalysisStepper, TelemetryHUD, SpeedChart,
                      SplitTable, GhostControls, PRBanner, Squad (Roster/Athlete/Leaderboard),
                      FilmingGuide, Settings
```

---

## 10. Synthetic demo (`SyntheticSource`)

- Implements the same `FrameSource` interface as real videos, rendering frames **deterministically from a virtual clock** onto a canvas.
  - Do **not** record it with MediaRecorder. The result would not be seekable.
- **Scene:**
  - A side-on track with lanes, start and finish lines, and a couple of extra marks.
  - A textured background (stands, fence) so pan estimation has something to lock onto.
  - One to three simple animated runners with known model parameters. For example, athlete A has vmax 10.2 m/s and τ 1.15 s; athlete B is slower.
- **Variants:**
  - Tripod 60 m
  - Panning 100 m: a virtual camera follows the runner with slight hand jitter
  - Frame rates of 30, 60 and 240 fps
- **Demo data:**
  - "Load demo" creates a demo squad and a pre-approved PR, so the ghost appears immediately.
  - All demo data is flagged `isDemo` and can be removed in one click.
- Ground truth (true `d(t)`, crossing times, camera parameters) is exposed for tests.
- **MediaPipe will not detect simple drawn figures.** So `SyntheticSource` also outputs per-frame ground-truth runner boxes and torso points.
  - The M3 accuracy tests feed these, with realistic pixel noise, jitter and occasional dropouts, into the tracker, pan estimator, camera solver and kinematics.
  - The background is still rendered as real pixels, so the pan estimator is tested on actual image data.
  - In the demo UI, the same ground-truth boxes stand in for detection.

---

## 11. Milestones and acceptance criteria

### M1 — Engine (no UI)
Build `timing`, `kinematics`, `sprintModel`, `cameraModel`, `ghost` and `motion`, with Vitest tests proving:
- The target-time solver hits D at T to within 1 mm. Time-scaled PR curves hit the target time exactly.
- The model fit recovers known `vmax` and `τ` from noisy samples to within 2%.
- The camera model round-trips `s → screen x → s` to within 1 cm, and the solver recovers `L`, `s0`, `θ0` and `k` from synthetic anchors, upright-only runner heights and the camera-position prior. Angle-based pan estimation is unbiased for features near the frame edge, where a raw pixel median is biased.
- Times come from PTS tables, not frame index: a variable-frame-rate test case.
- Slow-mo conversions, uncertainty maths and sub-frame crossing interpolation are correct.
- Distance gap, time gap, splits, peak speed and average speed are correct.

### M2 — Vertical slice (desktop and phone)
- Load a file or the demo.
- Frame-accurate stepping.
- Mark start and finish.
- Time ± uncertainty.
- Assign an athlete, save, and approve a PR.
- Open another clip and see a pace-line ghost with a live gap, for tripod clips. Tracking doesn't exist yet, so:
  - **Ghost placement:** the coach taps the start line and finish line on the frame, and optionally one line in between. Map distance to screen with a 1D projective mapping: linear with two points, perspective-correct with three.
  - **Runner position:** the runner's `d(t)` comes from the sprint model fitted to the start and finish times. One crossing time can't pin both `vmax` and `τ`, so use `τ` from the athlete's history, or 1.2 s. Label the gap **"model est."**.
- A Playwright smoke test on the demo.

**→ STOP. Report, and ask me to test with real track videos.**

### M3 — Tracking and camera
Worker tracking, multiple runners, pan estimation, the least-squares solver, fallbacks, confidence labels, speed curve and splits. End-to-end targets on synthetic clips:
- **Tripod 60 m @ 60 fps:** total time within 1 frame of the truth.
- **Panning 100 m @ 60 fps:**
  - Total time within 1 frame.
  - 10 m splits within 0.05 s.
  - Peak speed within 3%.

These run on ground-truth boxes with injected noise and dropouts (§10), not on MediaPipe detections of drawn figures.

Also add a **MediaPipe integration test** that uses a short clip or a few frames from my own footage in `tests/fixtures/`. I'll supply it; don't download photos of people. Check that the runner is detected and tracked across the clip. If the fixture is missing, skip the test with a clear message.

If a target can't be met, report why. Don't loosen the test.

### M4 — Ghost studio and HUD
- The three render modes, with up to three ghosts.
- PR, teammate, squad-best and target ghosts.
- Off-screen radar.
- The HUD and the synced chart.

### M5 — Squad and records
- Roster, athlete pages, leaderboards, PR history and tags.
- Backup export, and import with merge.
- Storage persistence prompts.

### M6 — PWA, export and polish
- Offline install.
- Sunlight mode.
- Video export with the ghost and HUD burned in, in 16:9 or 9:16.
- Performance on a mid-range phone.
- Pass the edge-case list:
  - empty squad, first-ever PR, slower than PR, beating PR
  - an R→L clip against an L→R PR
  - ghost off-screen on either side
  - runner briefly hidden, two runners crossing paths
  - rotated portrait video, very short clip, 30 fps clip
  - unsupported codec, storage full, orientation change and resize

---

## 12. Later roadmap (do not build now; keep the architecture ready)

- **Audio start detection:** detect a clap or gun in the audio track to include reaction time.
- **Sprint force–velocity profile:** F0, V0 and Pmax from the fitted `vmax`, `τ` and body mass.
- **Bends:** ghost overlay for 200 m and 400 m.
- **Stride metrics:** stride frequency and length, ground-contact estimates.
- **Form comparison:** side-by-side comparison of two runs.
- **Sync:** optional cloud sync between devices.
