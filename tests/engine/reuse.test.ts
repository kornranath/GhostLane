// When an earlier tracking of the clip may stand in for a new one.
import { describe, expect, it } from 'vitest';
import { SyntheticScene, makeSyntheticConfig } from '../../src/sources/syntheticScene';
import { syntheticDetections, REALISTIC_NOISE } from '../../src/sources/syntheticDetections';
import { runTracking, type TrackingData, type TrackingInput } from '../../src/engine/trackingPipeline';

const scene = new SyntheticScene(makeSyntheticConfig('tripod60', 60));
const A = scene.runners[0];
const torso = scene.truthAt(A.startFrame + 60)[0].torso;

async function track(change: Partial<TrackingInput>) {
  const looked = { crowd: 0, gray: 0 };
  const still = { width: 64, height: 36, data: new Float32Array(64 * 36) };
  const data = await runTracking({
    pts: scene.pts,
    slowMo: 1,
    startFrame: A.startFrame,
    finishFrame: A.finishFrame,
    anchorFrames: [],
    seed: { frame: A.startFrame + 60, x: torso.x, y: torso.y },
    provider: {
      detections: async (f) => syntheticDetections(scene, f, REALISTIC_NOISE),
      crowd: async (f) => (looked.crowd++, syntheticDetections(scene, f, REALISTIC_NOISE)),
      gray: async () => (looked.gray++, still),
    },
    fFull: scene.cfg.f,
    widthFull: scene.cfg.width,
    heightFull: scene.cfg.height,
    singleLook: true,
    grayDownscale: 2,
    cameraKind: 'tripod',
    startType: 'blocks',
    ...change,
  });
  return { data, looked };
}

describe('reusing an earlier tracking', () => {
  let first: TrackingData;
  it('needs no new look for another tap or marks moved a little', async () => {
    const a = await track({});
    first = a.data;
    expect(first.pack.length).toBeGreaterThan(0);
    expect(a.looked.crowd).toBeGreaterThan(50);
    expect((await track({ previous: first })).looked.crowd).toBe(0);
    expect((await track({ previous: first, finishFrame: A.finishFrame + 2 })).looked.crowd).toBe(0);
  });
  it('measures the camera when the coach now says that it moved', async () => {
    const r = await track({ previous: first, cameraKind: 'pan' });
    expect(r.looked.gray).toBeGreaterThan(0);
  });
  it('looks again when the clip turns out not to be slow motion after all', async () => {
    const slow = (await track({ slowMo: 4 })).data;
    expect(slow.pack.length).toBeGreaterThan(0);
    expect((await track({ slowMo: 1, previous: slow })).looked.crowd).toBeGreaterThan(0);
  });
  it('looks again when a mark is far outside', async () => {
    expect((await track({ previous: first, anchorFrames: [A.finishFrame + 20] })).looked.crowd).toBeGreaterThan(0);
  });
});
