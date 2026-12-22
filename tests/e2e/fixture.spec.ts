// MediaPipe integration on the user's own footage (brief §11, M3). Runs in Google Chrome against the
// Vite dev server (H.264 decoding; app modules importable). Skips with a clear message when footage or
// the bundled model files are missing.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

const FIXTURES = join(process.cwd(), 'tests', 'fixtures');
const clips = existsSync(FIXTURES) ? readdirSync(FIXTURES).filter((f) => /\.(mp4|mov|m4v|webm)$/i.test(f)) : [];
const modelsPresent = ['efficientdet_lite0.tflite', 'pose_landmarker_lite.task'].every((m) => existsSync(join(process.cwd(), 'public', 'models', m)));

// Always report something, so a missing clip or model shows up as a skip with its reason.
test('footage and models are present', () => {
  test.skip(clips.length === 0, 'No footage in tests/fixtures/: add a short sprint clip (see tests/fixtures/README.md).');
  test.skip(!modelsPresent, 'Tracking models missing from public/models/ (efficientdet_lite0.tflite, pose_landmarker_lite.task).');
});

test.describe('MediaPipe on real footage', () => {
  test.skip(!modelsPresent, 'Tracking models missing from public/models/ (efficientdet_lite0.tflite, pose_landmarker_lite.task).');
  test.setTimeout(300_000);

  for (const clip of clips) {
    test(`detects a person with a torso point: ${clip}`, async ({ page }) => {
      await page.goto('/');
      const res = await page.evaluate(async (url) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const load = (m: string): Promise<any> => import(/* @vite-ignore */ m);
        const { VisionClient } = await load('/src/vision/visionClient.ts');
        const client = await VisionClient.create();
        const v = document.createElement('video');
        v.muted = true;
        v.src = url;
        await new Promise((r, j) => {
          v.onloadeddata = r;
          v.onerror = () => j(new Error('video failed to load'));
        });
        const out = [];
        for (const f of [0.25, 0.5, 0.75]) {
          v.currentTime = v.duration * f;
          await new Promise((r) => (v.onseeked = r));
          const { dets, ms } = await client.detect(0, await createImageBitmap(v), Math.max(1, Math.round(v.videoWidth / 320)));
          out.push({ at: f, n: dets.length, withTorso: dets.filter((d: { torso?: unknown }) => d.torso).length, ms: Math.round(ms) });
        }
        client.dispose();
        return { delegate: client.delegate, width: v.videoWidth, height: v.videoHeight, out };
      }, `/tests/fixtures/${encodeURIComponent(clip)}`);
      test.info().annotations.push({ type: 'vision', description: JSON.stringify(res) });
      expect(res.out.filter((o) => o.withTorso > 0).length, JSON.stringify(res)).toBeGreaterThanOrEqual(2);
    });

    const sidecar = join(FIXTURES, clip.replace(/\.[^.]+$/, '.json'));
    if (!existsSync(sidecar)) continue;
    test(`full tracking pipeline: ${clip}`, async ({ page }) => {
      const spec = JSON.parse(readFileSync(sidecar, 'utf8'));
      await page.goto('/');
      const res = await page.evaluate(
        async ({ url, name, spec }) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const load = (m: string): Promise<any> => import(/* @vite-ignore */ m);
          const [{ VideoFileSource }, { VisionClient }, { videoProvider, grayDownscaleFor }, { runTracking }, { measureRun }, { focalFromHfov }] = await Promise.all(
            ['/src/sources/VideoFileSource.ts', '/src/vision/visionClient.ts', '/src/vision/providers.ts', '/src/engine/trackingPipeline.ts', '/src/engine/measure.ts', '/src/engine/cameraModel.ts'].map(load),
          );
          const blob = await (await fetch(url)).blob();
          const source = await VideoFileSource.open(new File([blob], name, { type: blob.type || 'video/mp4' }), () => undefined);
          document.body.appendChild(source.element);
          const client = await VisionClient.create();
          const setup = { event: { distanceM: spec.distanceM, startType: spec.startType }, slowMoFactor: spec.slowMoFactor ?? 1, captureFps: source.fileFps, cameraPosition: 'middle', cameraKind: spec.cameraKind, slowMoAnswered: true };
          const t0 = performance.now();
          const tracking = await runTracking({
            pts: source.pts,
            slowMo: setup.slowMoFactor,
            startFrame: spec.startFrame,
            finishFrame: spec.finishFrame,
            anchorFrames: [],
            seed: spec.seed,
            provider: videoProvider(source, client),
            fFull: focalFromHfov(source.width),
            widthFull: source.width,
            grayDownscale: grayDownscaleFor(source.width),
            cameraKind: spec.cameraKind,
            startType: spec.startType,
          });
          const run = measureRun({
            pts: source.pts,
            frameTime: (n: number) => source.frameTime(n),
            setup,
            tracking,
            edits: { manual: [], deleted: [] },
            startFrame: spec.startFrame,
            finishFrame: spec.finishFrame,
            anchors: [],
            lines: spec.lines ?? [],
            athleteHeightM: spec.athleteHeightM ?? 1.75,
            f: focalFromHfov(source.width),
            cx: source.width / 2,
          });
          client.dispose();
          return {
            seconds: Math.round((performance.now() - t0) / 100) / 10,
            delegate: client.delegate,
            frames: tracking.framesAnalysed.length,
            points: tracking.points.length,
            panStatus: tracking.panStatus,
            startSuggestion: tracking.startSuggestion,
            total: run?.totalTimeS ?? null,
            unc: run?.uncertaintyS ?? null,
            mapping: run?.mapping ?? null,
            confidence: run?.confidence ?? null,
            coverage: run?.trackCoverage ?? null,
            peak: run?.stats.peakSpeedMps ?? null,
            warnings: run?.warnings ?? [],
          };
        },
        { url: `/tests/fixtures/${encodeURIComponent(clip)}`, name: clip, spec },
      );
      test.info().annotations.push({ type: 'tracking', description: JSON.stringify(res) });
      expect(res.total, JSON.stringify(res)).not.toBeNull();
      expect(res.coverage!, JSON.stringify(res)).toBeGreaterThan(0.6);
      expect(res.panStatus).toBe(spec.cameraKind === 'tripod' ? 'tripod' : 'pan');
      if (typeof spec.expectedTimeS === 'number') expect(Math.abs(res.total! - spec.expectedTimeS), JSON.stringify(res)).toBeLessThanOrEqual(res.unc! + 1e-9);
    });
  }
});
