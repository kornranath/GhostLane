# Tracking models (bundled, loaded from this origin only)

| File | Task | Source |
|---|---|---|
| `efficientdet_lite0.tflite` | MediaPipe ObjectDetector (person boxes) | Google MediaPipe model card, float16 |
| `pose_landmarker_lite.task` | MediaPipe PoseLandmarker (torso point, feet) | Google MediaPipe model card, float16 |

Both are Apache-2.0. If they are missing the app still works: tracking reports
"Tracking models are not installed" and every measurement can be made by hand.

Downloaded 2026-12-22 from `https://storage.googleapis.com/mediapipe-models/`:

| File | Path | SHA-256 |
|---|---|---|
| `efficientdet_lite0.tflite` | `object_detector/efficientdet_lite0/float16/1/` | `4b59100025bea1235a84c1038879a6cccc9f6c49f5e41144e91e74d99e780993` |
| `pose_landmarker_lite.task` | `pose_landmarker/pose_landmarker_lite/float16/1/` | `59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a` |
