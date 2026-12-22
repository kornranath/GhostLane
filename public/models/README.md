# Tracking models (bundled, loaded from this origin only)

| File | Task | Source |
|---|---|---|
| `efficientdet_lite0.tflite` | MediaPipe ObjectDetector (person boxes) | Google MediaPipe model card, float16 |
| `pose_landmarker_lite.task` | MediaPipe PoseLandmarker (torso point, feet) | Google MediaPipe model card, float16 |

Both are Apache-2.0. If they are missing the app still works: tracking reports
"Tracking models are not installed" and every measurement can be made by hand.
