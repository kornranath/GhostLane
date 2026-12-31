# Real footage for the MediaPipe integration test (M3)

Put one or more short sprint clips and their sidecars in `training vids/` at the project root (`.mp4`, `.mov`, `.m4v`, `.webm`). **They are git-ignored and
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
  "lines": [
    { "role": "start", "distanceM": 0, "near": { "x": 310, "y": 640 }, "far": { "x": 402, "y": 471 }, "frame": 40 },
    { "role": "finish", "distanceM": 60, "near": { "x": 905, "y": 655 }, "far": { "x": 861, "y": 480 }, "frame": 480 }
  ],
  "expectedTimeS": 7.02,
  "expectedSplits": [{ "distanceM": 30, "timeS": 4.1 }],
  "splitToleranceS": 0.1
}
```

Coordinates are full-resolution video pixels. Frame numbers are positions in the clip's frame-time (PTS)
table, counted from 0.

| Key | Meaning |
|---|---|
| `startFrame` | First frame showing the runner's first visible movement (blocks/standing), or the fly-line crossing. |
| `finishFrame` | First frame where the torso has reached the finish line. |
| `seed` | A point on the runner's torso, ideally mid-race when they are clear of others. |
| `lines` | Painted marks at a known distance (`role`: `start`, `finish` or `mid`): two well-separated points on the centre of the line, `near` being the end closer to the camera, read on `frame`. Needed for a panning camera. Leave out any mark whose distance is not certain. |
| `expectedTimeS` | Optional reference total **from first movement**, not from the gun: subtract the reaction time from an official time. The tracked total must be within the app's reported ± of it. |
| `expectedSplits`, `splitToleranceS` | Optional reference split times, also from first movement. Tolerance defaults to 0.10 s. |

| `runners` | Optional: `{ "<frame>": { "<lane>": { "x": …, "y": … } } }`, the torso of every runner you can make out on a few frames across the race. Each of them is then tapped, and the track must stay on that runner at all the others (at most one tap in ten may fail: some are hidden behind a neighbour just then). |

The test does not read these keys; they are for checking by hand and for scripts: `earlySeed` (a second torso
point just after the start), `laneCheck` (`frame`, `line`, `points`: 4–6 points along one straight lane line,
which a solved camera must place at a constant distance across the track), `expectedTimeUncertaintyS` and
`notes` (where the reference came from and how sure it is).

The full test requires the runner to be tracked in more than 85% of the frames between start and finish, the
camera to be recognised as `cameraKind` says, and the time targets above. It prints the actual errors whether
it passes or not. If a target is missed, report why; do not loosen it.

Sidecars are git-ignored like the clips. Keep athletes' names out of this file and out of the test.
