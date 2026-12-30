# GhostLane — milestone plan

Each milestone ends with `npm test` passing, `npm run build` with zero errors, and a report.

## M1 — Engine (no UI)
- [x] `timing`: PTS table from samples + edit list, VFR, slow-mo factor + auto-detect, uncertainty, decimals, sub-frame crossing, rVFC offset correction, frame-step seek time
- [x] `kinematics`: PCHIP, monotone enforcement, 100 Hz resample, Savitzky–Golay, velocity, splits, stats, plausibility flags
- [x] `sprintModel`: models (+fatigue, flying), LM fit, target-time solver (1 mm), PR time-scaling
- [x] `cameraModel`: pan model, projection round-trip (<1 cm), LM solver (L, s0, θ0, k), 1D projective map, runner-relative fallback
- [x] `motion`: angle-based block-matching pan estimate; edge-bias test vs raw pixel median
- [x] `ghost`: sampling, pre-start/post-finish, distance and time gaps
- [x] Tests for every acceptance item in brief §11 M1

## M2 — Vertical slice (desktop and phone)
- [x] FrameSource interface; VideoFileSource (incremental mp4box, PTS, rVFC check, fallback); SyntheticSource (tripod 60 m, panning 100 m; 30/60/240 fps)
- [x] Frame-accurate stepping, transport, keyboard shortcuts
- [x] Clip setup (event, start type, slow-mo, athletes, camera position)
- [x] Mark start and finish; time ± uncertainty; model-est. splits
- [x] Squad basics: add athlete (height), delete athlete + all data
- [x] Save run, NEW PR banner, approve PR / save as normal run
- [x] Tripod pace-line ghost via 1D projective calibration (2 or 3 lines), live gap labelled "model est."
- [x] Draft autosave per video fingerprint
- [x] Load demo: demo squad + pre-approved PR, removable in one click
- [x] Desktop / phone portrait / phone landscape layouts
- [x] Playwright smoke test (desktop + mobile)
- [x] **STOP: report and ask for real-track-video testing**

M2 notes: the chart deck came with M4. Pinch/wheel zoom and the loupe are in.
Ghost: one at a time, pace-line mode only (3 ghosts and other modes are M4).

## M3 — Tracking and camera
- [x] Worker tracking (ObjectDetector + PoseLandmarker, GPU→CPU), per-runner seed tap, multiple runners, torso keyframe editing
- [x] Pan estimation (keyframe graph), least-squares solver with posture factor + distance σ, fallbacks, confidence labels
- [x] Speed curve (chart vs PR), tracked splits; synthetic end-to-end targets (tripod 60 m, pan 100 m) met
- [x] MediaPipe fixture test (Google Chrome; skips with reason if footage or models missing)
- [x] Tracking cache (DB v2), cascade deletes; first-movement and finish-crossing suggestions
- [x] Model files in `public/models/`; both start and run in the built worker (GPU and CPU), outside requests blocked
- [x] Real footage (two panning 100 m clips): exact timing of fragmented MP4s, camera pass (pan, tilt, zoom, lens),
      lane-aware runner following, 3D track camera, two-tap lines, pace-line ghost on panning clips
- [x] Follow the whole pack instead of one runner (fixes tracks jumping to a neighbour); tap anybody, at any moment
- [x] Picture and overlay drawn together from the same video frame (fixes the trembling ghost)
- [x] Smooth ghost: steady curve and marks, camera path measured from all patches, painted lanes recognised, warning when the
      finish mark contradicts the track
- [x] **STOP: report** (done; tested since on three real clips)

M3 notes: results and limits on real footage are in CLAUDE.md. Tracking a 10 s race takes 1–3 minutes on a laptop
(more with a crowd in the picture), other runners of the same clip are then instant;
speed on phones is untested.

## M4 — Ghost studio and HUD
- [x] Up to 3 ghosts: PR, any saved run, teammate, fastest in the squad, target time
- [x] Chart in step with the video (press to seek), time gap along the race, comparison of splits
- [x] Ghost in the painted lane, one lane wide, still on repeated pictures
- [ ] Silhouette and skeleton ghosts; radar

## M5 — Squad and records
- [x] Roster, athlete pages with progress chart, leaderboards, PR history, tags, wind, notes
- [x] Backup export/import with merge, reminder when the last one is old, asking the browser to keep the data
- [x] Not in the brief: steps and foot contacts, estimated time from the gun, CSV, result picture

## M6 — PWA, export and polish
- [x] Sunlight mode, start page, redesign
- [ ] Offline install, video export, performance, edge-case list
