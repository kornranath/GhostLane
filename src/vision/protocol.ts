// Messages between the app and the vision worker. Everything stays on the device: the worker loads the
// bundled WASM and models from this app's own origin.

import type { Box, Detection } from '../engine/tracker';
import type { GrayImage } from '../engine/motion';

export interface VisionAssets {
  wasmBase: string;
  detectorModel: string;
  poseModel: string;
}

export type VisionRequest =
  | { id: number; type: 'init'; assets: VisionAssets; preferGpu: boolean }
  | { id: number; type: 'detect'; frame: number; bitmap: ImageBitmap; grayDownscale: number; tiles: boolean; rois?: Box[]; pack?: boolean; bystanders?: Box[] }
  | { id: number; type: 'dispose' };

export type VisionErrorCode = 'models-missing' | 'init-failed' | 'detect-failed';

export type VisionResponse =
  | { id: number; type: 'ready'; delegate: 'GPU' | 'CPU' }
  | { id: number; type: 'result'; frame: number; dets: Detection[]; gray: GrayImage | null; ms: number }
  | { id: number; type: 'error'; code: VisionErrorCode; message: string };

export const DEFAULT_ASSETS: VisionAssets = {
  wasmBase: `${import.meta.env.BASE_URL}mediapipe/wasm`,
  detectorModel: `${import.meta.env.BASE_URL}models/efficientdet_lite0.tflite`,
  poseModel: `${import.meta.env.BASE_URL}models/pose_landmarker_lite.task`,
};
