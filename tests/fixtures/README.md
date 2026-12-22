# Real footage for the MediaPipe integration test (M3)

Put one or more short sprint clips here (`.mp4`, `.mov`, `.m4v`, `.webm`). **They are git-ignored and
never leave this machine** (the repository is public and athletes may be minors).

`npm run test:e2e` then runs `tests/e2e/fixture.spec.ts` in Google Chrome (Playwright's own Chromium has
no H.264 decoder). Without footage, or without the model files in `public/models/`, the test is skipped
with a message saying which.

What it checks, per clip:

1. **Detection:** at 25%, 50% and 75% of the clip, MediaPipe (in the app's worker) finds at least one
   person with a pose-derived torso point, on GPU or CPU.
2. **Full tracking (optional):** if a sidecar `<clip name>.json` exists next to the clip, the whole M3
   pipeline runs on it (real video seeking, PTS timing, detection, pan estimation, measurement):

```json
{
  "distanceM": 60,
  "startType": "blocks",
  "cameraKind": "tripod",
  "slowMoFactor": 1,
  "startFrame": 61,
  "finishFrame": 482,
  "seed": { "frame": 61, "x": 412, "y": 530 },
  "athleteHeightM": 1.8,
  "expectedTimeS": 7.02
}
```

`seed` is a point on the runner in video pixels. `expectedTimeS` (e.g. from hand timing or the app's
marks) is optional: when present, the tracked total must be within the reported ± of it.
