# GhostLane: working notes for Claude Code

The source of truth is `BRIEF.md`. This file records architecture, the invariants that must
never break, design tokens, commands, and every place where the implementation deliberately
differs from the brief, with the reason.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server |
| `npm test` | Vitest engine tests (`tests/engine`) |
| `npm run build` | `tsc -b` (strict) + Vite production build. Must be zero errors. |
| `npm run test:e2e` | Playwright smoke tests (desktop + Pixel 7 viewports) against a preview of `dist` on port 4183, plus the footage project (Google Chrome) when `tests/fixtures/` has clips. Run `npm run build` first. First-time setup: `npx playwright install chromium`. |

## Architecture

```
src/
  types/        domain types (Athlete, Run, PersonalRecord, EventKey, drafts incl. seed + torso keyframes)
  engine/       pure TS, no DOM, sport-agnostic, fully unit-tested
    numeric.ts    shared helpers: bisection, interpolation, LM solver, median
    timing.ts     PTS table (+ edit list), VFR, slow-mo, uncertainty, decimals, sub-frame crossing
    kinematics.ts PCHIP, monotone enforcement, 100 Hz resample, Savitzky–Golay, splits, stats
    sprintModel.ts mono-exponential (+ fatigue, flying) models, LM fit, target solver, PR time-scaling
    cameraModel.ts pan-camera model, LM solver (+ per-clip posture factor, parameter covariance → distance σ),
                  s↔screen projection, 1D projective map, runner-relative fallback
    motion.ts     background pan estimation (block matching → angles → robust median; predicted search offset)
    ghost.ts      ghost sampling incl. pre-start/post-finish behaviour, distance and time gaps
    tracker.ts    detection association (IoU + size + kit colour, seed-anchored colour, ambiguity skip)
    sampling.ts   adaptive frame plan (≈18 Hz real time; every frame ±0.25 s around start/finish/anchors; 1 s margins)
    keyframes.ts  tracked points + coach edits (manual / deleted) → PCHIP torso series
    colour.ts     kit colour signature from RGBA pixels
    trackingPipeline.ts provider-driven tracking run (detections + pan keyframe graph) → TrackingData; first-movement suggestion
    measure.ts    TrackingData + lines + marks → distance map (projective / camera tripod / camera pan / runner-relative),
                  events, curve, splits, confidence
  vision/       vision.worker.ts (MediaPipe ObjectDetector + PoseLandmarker, GPU→CPU, tiles, per-person pose crops,
                gray frames), visionClient (promise API), providers (video via worker; synthetic demo), protocol
  sources/      FrameSource interface; mp4Pts (incremental mp4box read); VideoFileSource (PTS table, rVFC
                offset check, observed-timing fallback); syntheticScene (pure geometry + ground truth);
                syntheticRender (DOM-free canvas drawing, also used in Node tests via @napi-rs/canvas);
                syntheticDetections (true boxes + detector-like noise); SyntheticSource (virtual clock).
                Demo fingerprints carry DEMO_SCENE_VERSION.
  storage/      IndexedDB via idb: schema v2 (v2 adds `tracks`: per-clip tracking cache), migrations,
                delete-athlete cascade (runs, PRs, tracks, seeds/keyframes), demo cleanup
  render/       paceLineGeometry (pure); ghostRig (canvas: pace line, calibration handles, loupe, tracking overlay)
  state/        analysis (pure: marks → time, ±, model curve; tracked results via measure; PR comparison; Run record);
                demo (seed squad + PRs, demo drafts); useSquad (IndexedDB-backed squad hook)
  components/   UI: VideoStage (zoom/pan/handles/loupe/seed tap/torso edit), Transport, AnalysePanel, TrackPanel,
                LinesEditor, GhostPanel, ResultsPanel, SpeedChart, SquadDialog, FilmingGuide, ui primitives.
                App.tsx orchestrates session state, tracking runs + keyboard.
scripts/        copy-mediapipe-wasm.mjs (predev/prebuild: node_modules → public/mediapipe/wasm, git-ignored)
public/models/  efficientdet_lite0.tflite, pose_landmarker_lite.task (bundled; see README there)
tests/engine/   Vitest; tests/e2e/ Playwright; tests/fixtures/ user-supplied footage (git-ignored)
```

## Invariants (from brief §2–§3; never break these)

1. **Local and private.** No backend, accounts, analytics or runtime network requests. Videos never leave
   the device. "Delete athlete and all their data" must cascade to runs, PRs and drafts.
2. **Records are camera-agnostic.** A run is `curve: {t, d, v}[]` at 100 Hz plus metadata. Never store
   pixels or screen coordinates in a Run or PR. (Per-clip calibration taps live in the *draft*, keyed by
   video fingerprint, never in a record.)
3. **Honest timing.** Every time shows ± uncertainty. Decimals are limited by the uncertainty
   (`formatTimeWithUncertainty`). Anything derived from a model or estimate is labelled `est.` /
   `model est.` with a confidence level.
4. **CV proposes, coach decides.** Every automatic suggestion is editable; the whole app works with no tracking.
5. **Frame times are PTS, never `index / fps`.** Edit list applied. Step to frame n by seeking to
   `(PTS[n] + PTS[n+1]) / 2`. Never load a whole video into memory: mp4box gets `File.slice()` ranges
   it asks for.
6. **Real time = video time ÷ slowMoFactor.** Per-mark uncertainty = 1 frame at the true capture rate.
7. **Engine has no DOM access** and does not assume running (only the gait rig may).

## Timing conventions

- `t = 0`: first visible movement (blocks/standing, UI says "timed from first movement") or torso
  crossing the fly line (flying). Finish: torso crossing.
- Total-time uncertainty = RSS of the start and finish mark uncertainties: `√(σs² + σf²)`, each σ = one
  capture-frame interval. Displayed decimals = the decimal place of the uncertainty's first significant
  digit, max 3 (e.g. ±0.047 → `10.47 ±0.05`).

## Camera model conventions (engine/cameraModel.ts)

- Camera at a fixed point, rotation only. `dir = ±1` is the direction the track distance increases in
  screen x (+1 = L→R).
- Bearing from the lane perpendicular: `φ = θ(t) + atan((x − cx)/f)`, `θ(t) = θ0 + k·pan(t)`.
- Along-track: `s = s0 + dir·L·tan φ` (brief form, dir added for R→L).
- **Pixel height uses optical-axis depth, not range** (see Deviations): `z = L·cos(φ − θ)/cos φ`,
  `hPx = f·H·postureFactor / z`.

## Known modelling gaps

- **Camera tilt moves screen x.** The brief's model is yaw-only. A camera tilted down by p sees a point at
  height Z with `x = cx + f·xc / (zc·cos p + (h_cam − Z)·sin p)`. M3 estimates pitch per keyframe but the
  projection does not use it: measured on the pan demo (1.6 m camera, p ≈ 0.06) the effect on the torso
  point is ~0.15%, below the other error sources. Revisit if real footage from high stands shows bias.
- **Runner-relative fallback on a following pan** under-measures distance (runner stays centred); the anchor
  rescale then carries the result. Confidence is capped (medium with ≥3 lines, else low).
- **Pan with start and finish lines only:** the camera distance then rests on box heights, which swing
  ±7% with the stride. Totals stay within a frame, but distances carry ±~1 m (1σ, reported) and the run is
  labelled low confidence. Each extra visible mark fixes it (pan demo with 30/60 m marks: ±0.02 m).

## Design tokens

| Token | Value |
|---|---|
| bg | `#080A0F` |
| panel / border | `#11151E` / `#1E2534` |
| text / muted | `#F3F6FC` / `#8B95A9` (uppercase tracked micro-labels) |
| ghost 1 / 2 / 3 | `#00E5FF` / `#FFB800` / `#B388FF` |
| ahead / behind | `#00E676` / `#FF3B5C` |

Fonts: system-ui for UI; every number uses `.num` (ui-monospace / JetBrains Mono, `tabular-nums`).
Tokens live in `src/index.css` (`@theme`). Min tap target 44 px.

## Deviations from the brief (all reported to the user)

1. **Pixel height and foot line use optical-axis depth `z`, not range `r`.** A pinhole camera images a
   vertical object of height H at `f·H/z`. Using `r = L/cos φ` under-sizes anything off the optical
   axis by `cos(φ − θ)`: up to ~16% at the edge of a 67° lens. Affects the soft height constraint
   (§4.4), ghost size, and the foot-line `b·(1/z)` term (§6).
2. **Pan sign.** The brief's `Δθ = atan((x2−cx)/f) − atan((x1−cx)/f)` is the *image* motion angle; the
   camera pan is its negative. `motion.ts` returns camera pan (positive = camera turns towards +x).
3. **Uncertainty combination** is root-sum-square, not a linear sum (start and finish quantisation
   errors are independent). The brief's example "10.47 ±0.03" corresponds to a single mark; two marks
   at 30 fps give ±0.05.
4. **M2 calibration lines are two-handle segments** (tap, then drag the far end along the painted line)
   so the pace line can be drawn perspective-angled across the lane. One tap still works; the segment
   defaults to vertical.
5. **Toolchain versions** are current releases: TypeScript 7, Vite 8, Vitest 5, Tailwind 4, React 18.
6. **Whole-frame PTS offsets** cannot be detected from presented timestamps alone; the rVFC check is
   anchored on frame 0 (VideoFileSource steps to frame 1 and back to 0 after load).
7. **NEW PR within uncertainty:** the banner still appears (coach decides) but says when the improvement
   is smaller than the combined uncertainty of the two times.
8. **Gap signs:** both gaps follow the brief's definitions, so both are negative when the runner is ahead
   (F1-style deltas). The brief's radar example "+1.85 m (−0.21 s)" mixes signs and contradicts them.
9. **Clip setup asks Tripod / Panning** (M2 needs it to know whether calibration lines stay put). M3
   detects a still camera from the pan estimate even when "Panning" was chosen (then treats it as a
   tripod); a "Tripod" answer is trusted.
10. **M3 panning target is run with the lines visible in the clip** (start, 30 m, 60 m, finish), which is the
   workflow the camera model is built for. With start and finish only, total time still meets the target
   but 10 m splits ranged 0.03–0.18 s across tiny changes in height aggregation. Rather than tune until a
   test passes, the solver now propagates its parameter covariance into a reported distance ± and the run
   is labelled low confidence (tested).
11. **Posture factor is fitted per clip** (weak 6% prior around 0.9) instead of fixed: upright box height
   ÷ standing height varies with detector and stride, and a fixed value biased the camera distance by ~4%.
12. **Velocity smoothing:** Savitzky–Golay order 2 over 1.0 s (order 3 / 0.5 s inflated peak speed by
   4–7% from tracking noise). In the first 1.5 s of block/standing starts the speed blends from the sprint
   model fitted to the measured distances (v = 0 at t = 0); distances are never altered except a
   cm-level linear nudge so d(T) = D.
13. **Frame-marked events in measurement** use the midpoint of the frame interval before the first frame
   showing the event (unbiased when mixing with a sub-frame finish crossing). The ± stays one capture frame
   per mark.
14. **Demo tracking uses a detector stand-in** (true boxes with 1 px noise, 6% dropouts, 4% false
   positives) because MediaPipe does not detect drawn figures. Pan estimation on the demo is real (from
   rendered pixels). Real-footage detection is covered by the fixture test.
15. **Detection on small runners:** full frame + 6 overlapping tiles for frames ≥ 900 px wide, NMS-merged;
   pose runs on a crop around each person (MediaPipe's full-frame pose misses 40 px people).
16. **Ghost on panning clips moves to M4** (it needs the camera model in the renderer); gaps already work.
17. **MediaPipe's usage metrics are blocked.** MediaPipe Tasks 1.5.0 posts performance/usage metrics (not images)
   to `odml.pa.googleapis.com` every minute and on task close, with no option to turn it off. That breaks
   invariant 1, so `vision.worker.ts` replaces `fetch` with one that refuses anything but this app's origin.
   Only run MediaPipe inside that worker, and re-check with `tests/e2e/vision.spec.ts` when upgrading it.

## Testing notes

- Engine + analysis + mp4 parsing: `tests/engine/*.test.ts` (Vitest, Node). `mp4Pts.test.ts` builds a
  phone-shaped MP4 by hand (moov at end, VFR, ctts, elst) because there is no ffmpeg here.
- Playwright Chromium has no H.264 decoder, so the desktop/mobile e2e projects use the synthetic demo only.
  The `footage` project runs `tests/e2e/fixture.spec.ts` in installed Google Chrome against a second dev
  server (port 5198, own Vite cache) started only when `tests/fixtures/` has a clip; it skips with a reason
  when footage or models are missing.
- `tests/e2e/vision.spec.ts` starts both real models in the built worker (GPU preferred, and CPU), runs one
  frame, closes them and asserts no request leaves the origin. It makes no accuracy claim.
- E2E uses its own preview port (4183, never reused): Vite's default 4173 may belong to another project.
- M3 accuracy targets: `tests/engine/m3Accuracy.test.ts` renders real frames with @napi-rs/canvas for pan
  estimation (~30 s). Do not loosen its bounds; report instead.
- `.claude/launch.json` runs the dev server on port 5199 for the in-app browser.
