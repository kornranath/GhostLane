# GhostLane — milestone plan

Each milestone ends with `npm test` passing, `npm run build` with zero errors, and a report.

## M1 — Engine (no UI)
- [ ] `timing`: PTS table from samples + edit list, VFR, slow-mo factor + auto-detect, uncertainty, decimals, sub-frame crossing, rVFC offset correction, frame-step seek time
- [ ] `kinematics`: PCHIP, monotone enforcement, 100 Hz resample, Savitzky–Golay, velocity, splits, stats, plausibility flags
- [ ] `sprintModel`: models (+fatigue, flying), LM fit, target-time solver (1 mm), PR time-scaling
- [ ] `cameraModel`: pan model, projection round-trip (<1 cm), LM solver (L, s0, θ0, k), 1D projective map, runner-relative fallback
- [ ] `motion`: angle-based block-matching pan estimate; edge-bias test vs raw pixel median
- [ ] `ghost`: sampling, pre-start/post-finish, distance and time gaps
- [ ] Tests for every acceptance item in brief §11 M1

## M2 — Vertical slice (desktop and phone)
- [ ] FrameSource interface; VideoFileSource (incremental mp4box, PTS, rVFC check, fallback); SyntheticSource (tripod 60 m, panning 100 m; 30/60/240 fps)
- [ ] Frame-accurate stepping, transport, keyboard shortcuts
- [ ] Clip setup (event, start type, slow-mo, athletes, camera position)
- [ ] Mark start and finish; time ± uncertainty; model-est. splits
- [ ] Squad basics: add athlete (height), delete athlete + all data
- [ ] Save run, NEW PR banner, approve PR / save as normal run
- [ ] Tripod pace-line ghost via 1D projective calibration (2 or 3 lines), live gap labelled "model est."
- [ ] Draft autosave per video fingerprint
- [ ] Load demo: demo squad + pre-approved PR, removable in one click
- [ ] Desktop / phone portrait / phone landscape layouts
- [ ] Playwright smoke test (desktop + mobile)
- [ ] **STOP: report and ask for real-track-video testing**

## M3 — Tracking and camera
- [ ] Worker tracking (ObjectDetector + PoseLandmarker), multiple runners, keyframe editing
- [ ] Pan estimation in worker, least-squares solver, fallbacks, confidence labels
- [ ] Speed curve, splits; synthetic end-to-end targets; MediaPipe fixture test (skips if missing)

## M4 — Ghost studio and HUD
- [ ] Silhouette, skeleton; 3 ghosts; teammate / squad-best / target ghosts; radar; synced chart

## M5 — Squad and records
- [ ] Roster, athlete pages, leaderboards, PR history, tags; backup export/import with merge; persistence prompts

## M6 — PWA, export and polish
- [ ] Offline install, sunlight mode, video export, performance, edge-case list
