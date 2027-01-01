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
| `npm run test:e2e` | Playwright smoke tests (desktop + Pixel 7 viewports) against a preview of `dist` on port 4183, plus the footage project (Google Chrome) when `training vids/` has clips. Run `npm run build` first. First-time setup: `npx playwright install chromium`. |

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
    egoMotion.ts  background motion between two frames: corners → pyramidal LK → RANSAC similarity; masks on-screen
                  graphics, does not lock onto followed runners; bootstrapMotion for a clip that starts mid-pan;
                  refineMatches measures neighbouring frames once more from all patches together (each knows only the
                  directions it has detail in) on slightly blurred copies: thin lane lines alias after downscaling and
                  made the path slip up to 7 px along the lanes. The path is judged against such a measurement, never by
                  following corners one by one: a corner on a lane line stays where it is looked for and reports no slip.
                  settleMotion has the last word on a pair of frames: refined from the first look and, on a moving camera, from
                  the motion carrying on as before. A pair with too few corners is measured too: left out, it let the solve invent a
                  2 % zoom step. Dim pictures are stretched first (contrastGain in trackingPipeline)
    cameraPath.ts whole-clip bundle adjustment: rotation + focal length per frame, one radial lens term k1; the last
                  stage uses the refined matches with their own precision
    trackCamera.ts 3D camera on the track (s along, y sideways, z up) from tapped line segments + the runner's
                  straight lane; project / groundAt / distanceOf / sigmaS; poseAt. Then recognises the painted lanes among the
                  stripes and refits on them: bodies tell the ground's height only to ~10 cm, which is ~30 cm sideways. Lanes
                  are 1.22 m or 1.067 m (42 in) wide; which line is whose is settled by all runners together (laneCost). When
                  two answers are nearly as good the lines are not used at all (laneWidthM null)
    laneLines.ts  thin bright lines in a grey frame, one frame in 0.3 s (kept in TrackingData.stripes)
    motion.ts     older block-matching pan estimate (GrayImage, toGray; the 1D fallback path)
    ghost.ts      ghost sampling incl. pre-start/post-finish behaviour, distance and time gaps
    compare.ts    this run against another: splits, gap along the race, phases, time from the gun (est.), steps
    pack.ts       follows EVERYBODY who runs, all at once (panning and still cameras). With the camera path every viewing
                  direction lies in one fixed frame; around the track's direction (found from the runners, no lines
                  needed; seen from low down only the constant body size tells it) a runner keeps one angle (the lane) and
                  advances smoothly along the other. Safe fragments → joined by lane, position, kit, size (longer
                  claims are weighed before a short gap is closed; a tie stays a gap) → every frame reassigned with
                  two-sided predictions. A track whose lane level jumps is cut; boxes that fuse two bodies are ignored.
                  Zoom errors of the camera path (everybody grows and the lanes spread at once: up to 1.4× near the
                  finish of the broadcast clip) are estimated from all runners and divided out
    packSearch.ts where to look: the pack's shared speed against the background, windows across the whole picture
    follower.ts   (fallback when the camera path fails, and for the demo) follows one runner: robust motion fit in background-stabilised coordinates, position + colour +
                  size + lane; tracker.ts wraps it for offline association
    laneGuide.ts  the runner's lane as a plane through the camera: rejects neighbours in the same kit
    secondLook.ts a zoomed second look at every planned frame the chosen runner was not found in; a reading counts only
                  where the neighbouring frames put them. Boxes without body points are shown but not measured (boxOnly). Extra window
                  sizes only while under 90 % of the race is read: on well-read clips the few readings they add are poor ones
    sampling.ts   adaptive frame plan (30 Hz real time as called by the pipeline; every frame ±0.25 s around start/finish/anchors; 1 s margins)
    steadyTrack.ts the chosen runner's box and torso as drawn: smoothed from both sides in time, in directions fixed to the
                  ground; fades into gaps. Measurement does not use it
    keyframes.ts  tracked points + coach edits (manual / deleted) → PCHIP torso series
    colour.ts     kit colour signature from RGBA pixels
    firstMovement.ts first movement in the blocks from the pictures inside the runner's box (still to 1-2 grey levels, then
                  tenfold within 3 frames); the boxes themselves tremble too much. suggestStart checks it against the whole field
    trackingPipeline.ts two passes: camera over the whole range in time order, then the whole pack outwards from the tap
                  (~15 Hz mid-race; every frame in the first second, the last 0.8 s and around the tap) → TrackingData (poses, k1, points of the
                  chosen runner, `pack` = everybody). trackAt picks the tapped one; another runner of the same clip
                  needs no new tracking, unless the slow-motion or camera answer has changed (`sameAnswers`). First-movement suggestion
    measure.ts    TrackingData + lines + marks → distance map (projective / camera tripod / camera pan / runner-relative),
                  events, curve, splits, confidence
  vision/       vision.worker.ts (MediaPipe ObjectDetector + PoseLandmarker, GPU→CPU, tiles, per-person pose crops,
                gray frames; pack mode keeps overlapping people), visionClient (promise API; a second worker on strong
                machines), providers (video via worker; synthetic demo), protocol
  sources/      FrameSource interface; mp4Pts (incremental mp4box read; fragmented MP4 read directly from moof/trun); VideoFileSource (PTS table, rVFC
                offset check, observed-timing fallback, cannotShow); syntheticScene (pure geometry + ground truth);
                syntheticRender (DOM-free canvas drawing, also used in Node tests via @napi-rs/canvas): renderSyntheticFrame is
                the reference picture (tests, demo tracking), SyntheticPainter the same one fast enough to play (still
                background painted once; panning crowd by syntheticCrowd, pixel by pixel). Change one, change both:
                tests/engine/syntheticPlayback.test.ts compares them;
                syntheticDetections (true boxes + detector-like noise); SyntheticSource (virtual clock).
                Demo fingerprints carry DEMO_SCENE_VERSION.
  storage/      IndexedDB via idb: schema v2 (v2 adds `tracks`: per-clip tracking cache), migrations,
                delete-athlete cascade (runs, PRs, tracks, seeds/keyframes), demo cleanup
  render/       paceLineGeometry, groundGhost, trackOverlay (pure); ghostRig (canvas: pace line, calibration handles, loupe, tracking overlay).
                VideoStage draws the picture itself (FrameSource.grab) and the overlay for that very frame in one go
  state/        analysis (pure: marks → time, ±, model curve; tracked results via measure; PR comparison; Run record);
                lines (two-tap line placement, "what next" prompt); regrid (drafts made on a guessed frame grid);
                demo (seed squad + PRs, demo drafts); height (a typed height: m or cm); testReport; ghosts (who may be raced, target times, up to 3); backup (JSON file,
                merge: the newest updatedAt wins, nothing is deleted); exportRun (CSV, result picture); useSquad (IndexedDB-backed squad hook)
  components/   UI: VideoStage (zoom/pan/handles/loupe/seed tap/torso edit), Transport, AnalysePanel, TrackPanel,
                LinesEditor, GhostPanel, ResultsPanel (+ RunDetails: tags, wind, notes), SquadDialog (+ AthletePage: runs, progress,
                leaderboard; backup), StartPage, HelpDialog (filming + shortcuts), theme (sunlight mode), ui primitives.
                SpeedChart is plain SVG; TelemetryDeck shows it under the video on large screens (then not in Results).
                live.ts: LiveContext carries the playhead to the charts, so that the panels are not redrawn while playing
                App.tsx orchestrates session state, tracking runs + keyboard.
scripts/        copy-mediapipe-wasm.mjs (predev/prebuild: node_modules → public/mediapipe/wasm, git-ignored)
public/models/  efficientdet_lite0.tflite, pose_landmarker_lite.task (bundled; see README there)
tests/engine/   Vitest; tests/e2e/ Playwright; training vids/ user-supplied footage and sidecars (git-ignored)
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
- Frame → race time goes through App's `realTimeAt` only: a tracked run counts from its measured start (`t0VideoS`: half a
  frame before the marked one, or the fly-line crossing), an untracked one from the marked frame.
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

## Playback and overlays

The picture and everything drawn on it must come from the same frame. A `<video>` element updates on its own schedule and
React state one or more refreshes later, so an overlay drawn from state trembles against a panning picture. VideoStage
therefore copies the current video frame to a canvas (`grab()`, WebCodecs VideoFrame: carries its own timestamp) and calls
`overlayAt(thatFrame)`. Never position anything on the picture from the React `frame` state.
- **25 fps footage stored at 30 fps repeats every sixth picture.** Whatever moves over the picture must pause with it: use
  `shownClock` (engine/sampling.ts), never the frame's own time, for the ghost, the runner's mark and the lane. On the file's
  times the ghost jumped 3.6 px (median) to 8 px against the runner; on the picture clock 0.2 to 0.6 px.
- The ghost stands in the runner's lane and is exactly one lane wide (`laneOnGround` in measure.ts): the lane tapped at the
  start and finish, the painted one in between, gliding from one to the other within 1.5 s.
- Everything drawn is a pure function of the frame, smoothed over time beforehand, never from draw to draw: scrubbing
  back shows what playing showed. Raw detector boxes tremble by tens of pixels, so playback draws `steadyTrack`; editing
  shows the points themselves.
- The ghost's upright stands over y = 0 and leans with the camera (`LaneMark.lean`), the line distanceOf measures along, so a
  ghost level with the runner runs through their torso. Only the line across the lane follows the painted lane.
- The ghost figure is turned by the camera: forward is one metre along the lane as seen (`LaneMark.forward`), shoulder and hip
  width lie across it. Never draw it facing a fixed screen direction: from the blocks to the finish the lane turns by ~20°.
- The finished demo opens playing with the stage following the runner and ghosts (render/followView.ts). The followed view is
  worked out inside VideoStage's draw for the frame shown, never from React state. Zooming or panning ends it. Playwright helpers
  pause and rewind after loading the demo.
- Ghosts and live gaps use `steadyCurve` (engine/ghost.ts): a tracked record's distances carry box noise, and a ghost
  that follows them surges between 7 and 14 m/s. Records, splits and results keep the measured curve.
- Things that come and go fade: the mark hands over to the edge arrow (`leaving`), the ghost at the ends of the
  measured range (`rangeOpacity`), the torso mark at gaps (`seen`) and the box away from detections (`boxSeen`: a coach's
  keyframe has no box). The live gap changes 5 times a second (`gapMoment`, at most 0.1 s from the frame shown, exact at
  the finish and unchanged after it).
- Browsers put canvas text on whole pixels: labels that move are drawn as small pictures (`drawSprite`).
- Mid-seek there is no picture to copy (`readyState` 1) although the frame callback has already announced the new frame.
  `grab()` then returns null, the old picture and its overlay stay, and the `seeked` event triggers the redraw.
- Everything App derives must keep its identity between frames. `useSquad` once returned a new object per render, which
  solved the camera and the speed curve again on every frame (27 instead of 120 refreshes a second).
- `requestVideoFrameCallback` announces a frame at random one refresh early or exactly when due (`expectedDisplayTime`). Drawing on the
  announcement gave 3, 4 or 5 refreshes per frame where the bare `<video>` has 4 every time. VideoFileSource keeps the picture and shows it
  on the refresh it is due; `currentFrame()` and `onFrame` follow the picture shown, which on a busy page can be one later than announced.
- During playback App follows only ~10 times a second, as a transition; `LiveFrame` runs the clock and the scrubber. Whatever stores a
  frame (marks, taps) must use `frameNow()`, not the `frame` state.
- Smoothness is judged from pixels, not from numbers inside the app: they were fine three times while the ghost still
  jumped. Record the playing page, find the ghost in the pictures, compare with the ground. Also look WHERE things are:
  a mark can glide very smoothly to the wrong runner. When testing the camera path, include copies of a clip with
  invisible noise: a path that is right by luck shows there.
- Frames Chrome cannot show (`cannotShow`) appear as the next one; the overlay is then drawn for that next one, as it should.

## Known modelling gaps

- **Lane not recognised:** when two readings of the lanes are within 2σ (`LANE_CLEAR`) the ghost stands on the foot-based ground,
  up to 0.9 m to the side of its runner. A foot reading trusted less (`FOOT_Z_SIGMA_M` 0.1) halves that but costs up to 0.16 s in the splits.
- **Short taps:** a start or finish line tapped over one lane only (instead of as far as it can be seen) moves the time by up to 1.3
  frames and bends the speed near the finish. Tap the two ends far apart.
- **A shared camera error of up to 15 cm** shows as a false dip of about 5 % in everybody's speed (final broadcast clip, at 8 s).
- **First second:** the ghost can be 0.3–0.6 m off a runner who is hard to see in the blocks.
- **Results take about 1 s** (two full camera solves) after tracking, moving a line or a mark; the page stands still meanwhile.
- **Runners who cannot be told apart:** a tap on someone hidden behind a neighbour can pick the neighbour; same-kit
  runners bunched at the finish, and runners still in the blocks, are often not found at all (gap or "nobody").

- **Camera tilt moves screen x.** The brief's model is yaw-only. A camera tilted down by p sees a point at
  height Z with `x = cx + f·xc / (zc·cos p + (h_cam − Z)·sin p)`. M3 estimates pitch per keyframe but the
  projection does not use it: measured on the pan demo (1.6 m camera, p ≈ 0.06) the effect on the torso
  point is ~0.15%, below the other error sources. Revisit if real footage from high stands shows bias.
- **Broadcast lenses:** on the 25 fps broadcast clip the camera path alone leaves the focal length uncertain (the
  track solve corrects it by ~1.6×), so with only start and finish lines the mid-race distance carries ±1.3 m (1σ).
- **Chrome cannot show the last frame of each fragment** of a fragmented MP4 (it shows the next one). Tracking skips
  such frames (`cannotShow`); a coach marking exactly there is one frame late.
- **Bending lanes:** the lane guide and trackCamera assume a straight lane (100 m / 60 m).
- **Runner-relative fallback on a following pan** under-measures distance (runner stays centred); the anchor
  rescale then carries the result. Confidence is capped (medium with ≥3 lines, else low).
- **Pan with start and finish lines only:** the lines do not fully pin down the middle of the race. Totals are
  unaffected. A weak typical-sprint-shape prior fills in; if it moves any 10 m split by more than its limit
  (measure.ts), splits and speeds are labelled `model est.`, low confidence. One more tapped line fixes it.

## Design tokens

**Rule (from the user): no AI slop.** No generic gradients, glows, glass panels, emoji or filler copy, and no decoration or
animation that serves nothing. Every visual element says something about the timing or the race, in the broadcast and
telemetry style the app already has. When in doubt, leave it out. Anyone who reviews or changes the design gets this rule.

| Token | Value |
|---|---|
| bg | `#080A0F` |
| panel / border | `#11151E` / `#1E2534` |
| text / muted | `#F3F6FC` / `#8B95A9` (uppercase tracked micro-labels) |
| ghost 1 / 2 / 3 | `#00E5FF` / `#FFB800` / `#B388FF` |
| ahead / behind | `#00E676` / `#FF3B5C` |

Fonts are bundled (@fontsource, OFL; no request leaves the app): Inter for text, Barlow Condensed italic (`.head`) for titles,
JetBrains Mono for every number (`.num`, `tabular-nums`). Text on a ghost-1 surface is `text-on1`, hover is `bg-tint`.
Sunlight mode = `data-theme="sun"` on `<html>`, remembered in localStorage; whatever lies on the video stays dark (`.on-video`).
The three sunlight ghost colours pass the colour-blindness and contrast checks. The dark ones are the brief's: they pass those
checks too but are lighter than the chart guideline likes, so ghosts are always named and dashed as well.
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
16. **Panning clips need both ends of each painted line** (two taps). A single x is not enough from a stand: the torso
   is ~1 m above the paint, which shifts it by metres on the ground. The pace-line ghost now works on panning
   clips through the solved camera (earlier than M4), with an edge arrow when it is out of shot.
17. **MediaPipe's usage metrics are blocked.** MediaPipe Tasks 1.5.0 posts performance/usage metrics (not images)
   to `odml.pa.googleapis.com` every minute and on task close, with no option to turn it off. That breaks
   invariant 1, so `vision.worker.ts` replaces `fetch` with one that refuses anything but this app's origin.
   Only run MediaPipe inside that worker, and re-check with `tests/e2e/vision.spec.ts` when upgrading it.

18. **The brief's yaw-only, fixed 67° camera (§4.4) is replaced for panning clips** by a full rotation + zoom + lens
   model. Real clips pan, tilt and zoom (8°→28° and 11°→25° field of view); the yaw model could not follow them.
   The yaw-only solver stays as the fallback and for tripods.
19. **Identity uses the lane, not only IoU + size + colour** (§4.2): neighbours wear the same kit and overlap.
20. **The coach's finish frame softly constrains the camera solve** (about half a frame of running).
21. **All runners are followed, not one** (§4.2 describes associating detections with the seeded runner). Following one
   person jumps to a neighbour whenever two overlap: whoever is easier to see wins. Explained together, a neighbour's
   detection belongs to the neighbour. Where a runner is hidden the track has a gap (interpolated), never a guess.
22. **Painted lanes are recognised in the picture** and place the runner sideways (not in the brief). Lanes may be 1.22 m or 1.067 m wide.
23. **A finish mark that contradicts the track is reported** (`finishMarkShortM`): the solve without the sprint prior is asked, because
   the prior bends the camera until a wrong mark fits. It stays quiet within 1 m or 2σ.
24. **A start mark well before the runner moves is reported** (`startMarkEarly`, from 0.4 s), next to the time. Marks that are off by
   less are left to the first-movement suggestion.
25. **A runner lost just before the finish is carried on to the line** at the speed of their last 0.5 s (`carriedOn`, at most 0.3 s;
   a tenth of the unseen time is added to the ±). Without it the time silently fell back to the coach's frame.
26. **|a| > 10 m/s² is not flagged in the first 0.5 s of a start** (limit there 15): the best really push that hard, and the warning
   appeared on nearly every good run.
27. **The ± uses the captured frame rate**: 25 fps footage stored at 30 fps repeats every sixth frame, one mark is then ±0.040, not ±0.033.
28. **Time from the gun is an estimate** (Results): first-movement time plus the reaction the coach enters, or else a typical 0.16 s ±0.04.
   Labelled est. and "not an official time"; never stored as the time of the run.
29. **Steps** (not in the brief): the coach counts them or marks foot contacts (K); no automatic detection. Contacts stay in the draft.
30. **The chart is our own SVG, not uPlot or canvas** (§ charts): playhead, pressing to seek and the gap plot needed little code.
31. **A run approved as PR goes on racing the PR it beat** ("OLD PR"): against itself every gap is zero.
32. **Several ghosts: the gaps are listed in the corner**, only the names stand on the track; full labels covered the runners.
33. **Demo records are left out of backups.**
34. **Test reports** (not in the brief): "Save a test report" writes one JSON file into a folder the coach picks once
    (`training/`, git-ignored), or downloads it where the browser has no folder access: (marks, lines, taps, tracking, results,
    frame times, the coach's note) to check code changes against. No video, pictures or athlete names; nothing is sent. The app
    does not learn from it by itself.

39. **No glow on the ghost line and no beam behind the figure**, though the brief asks for a glow: the user's no-slop rule is newer.
35. **The default ghost is a runner's figure** (render/ghostFigure.ts; brief's silhouette mode): torso on the ghost distance, stride from
    distance covered. The stride is drawn, not measured. No skeleton mode and no mode switch yet.
36. **A typed target time counts from the gun** unless unticked: the reaction (the coach's, else 0.16 s) is taken off the ghost's time.
37. **The finish can be timed to the coach's mark** where the tracked crossing differs by more than 0.12 s (`finishByMark`); a start whose
    first 10 m take under 1.55 s is reported as late.
38. **A new clip takes the last distance chosen**; on first use it must be chosen before tracking.

40. **A start position measured too far forward is corrected** (measure.ts): from rest the torso is taken to be at -0.2 m at t = 0, the
    difference fading to nothing at the finish. It brought the broadcast clip's splits from within 0.085 s of the official ones to 0.036 s
    (one reference clip only). Ghosts drawn on that clip's picture add it back (`startShiftM`), so they stay on the torso.
41. **The second look also carries on up to 0.15 s past both ends of a track**, body points only.

42. **A start mark one frame off the detected first movement is timed from the detected frame** (measure.ts, at most 0.045 s
    apart; off with "time to my mark"). The finish already follows the tracked crossing.

## Real-footage results (start and finish lines only; clips are git-ignored)

| Clip | Coverage | Total | Reference | 10 m splits | Taps on any runner |
|---|---|---|---|---|---|
| Broadcast 100 m A, 25 fps | 0.93 | 9.43 ±0.06 | 9.434 (official 9.58 − 0.146 reaction) | within 0.036 s of the official laser splits | 2 of 40 wrong, 3 lost |
| Broadcast 100 m B, 25 fps stored at 30 | 0.93 | 9.72 ±0.06 | official 9.90; times count from first movement, so they read lower | no reference; gaps to other lanes match official results within about 0.01 s with full-width lines | 62 of 62 right |
| Stand video 100 m, 29.97 fps | 0.97 | 10.82 ±0.05 (the lane-3 runner; the winner reads 10.66 ±0.05) | winner 10.63 ±0.3 by eye | no reference | 1 of 38 wrong |

Coverage is the share of analysed frames with a reading. The second look (secondLook.ts) raised it: the broadcast clip
now reads 0.93 (0.81 before, target 0.85), and what is still unread is interpolated.

Both clips were used during development, so this is not a blind test. Detections vary slightly between runs (GPU), and with
tiny changes of the camera path, which moves the search windows: settleMotion cost the broadcast clip 6% of all readings.

## Testing notes

- Changing `pack.ts`: one clip proves nothing, results flip on tiny changes. Score many versions of the same detections
  (all / even / odd frames, 10% dropped at random) and count tracks that touch two runners before anything else.

- Engine + analysis + mp4 parsing: `tests/engine/*.test.ts` (Vitest, Node). `mp4Pts.test.ts` builds a
  phone-shaped MP4 by hand (moov at end, VFR, ctts, elst) because there is no ffmpeg here.
- Playwright Chromium has no H.264 decoder, so the desktop/mobile e2e projects use the synthetic demo only.
  The `footage` project runs `tests/e2e/fixture.spec.ts` in installed Google Chrome against a second dev
  server (port 5198, own Vite cache) started only when `tests/fixtures/` has a clip; it skips with a reason
  when footage or models are missing.
- `tests/e2e/vision.spec.ts` starts both real models in the built worker (GPU preferred, and CPU), runs one
  frame, closes them and asserts no request leaves the origin. It makes no accuracy claim.
- `fixture.spec.ts` also plays the coach on each clip: opens the file, marks, taps the runner and the lines with real
  mouse clicks, tracks, reads the result, then plays the clip with a ghost and checks that every sampled picture is the frame the ghost
  was drawn for. With `runners` in the sidecar it also taps everybody at several moments: at most 1 in 10 may go wrong. Run it after touching VideoStage or layout: the demo is a canvas and
  hid a CSS bug that made taps on real videos miss.
- E2E uses its own preview port (4183, never reused): Vite's default 4173 may belong to another project.
- M3 accuracy targets: `tests/engine/m3Accuracy.test.ts` renders real frames with @napi-rs/canvas for pan
  estimation (~30 s). Do not loosen its bounds; report instead.
- `.claude/launch.json` runs the dev server on port 5199 for the in-app browser.
