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
            heightFull: source.height,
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
            height: source.height,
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
            splitLabel: run?.splitLabel ?? null,
            confidence: run?.confidence ?? null,
            coverage: run?.trackCoverage ?? null,
            peak: run?.stats.peakSpeedMps ?? null,
            splits: (run?.splits ?? []).map((s: { distanceM: number; timeS: number }) => ({ distanceM: s.distanceM, timeS: s.timeS })),
            warnings: run?.warnings ?? [],
          };
        },
        { url: `/tests/fixtures/${encodeURIComponent(clip)}`, name: clip, spec },
      );
      // Real errors against the sidecar's reference, always reported (also when the test passes).
      const splits: { distanceM: number; timeS: number }[] = res.splits;
      const ms = (x: number) => Math.round(x * 1000) / 1000;
      const splitErrors = ((spec.expectedSplits ?? []) as { distanceM: number; timeS: number }[]).map((want) => {
        const got = splits.find((s) => Math.abs(s.distanceM - want.distanceM) < 0.01);
        return { distanceM: want.distanceM, errorS: got ? ms(got.timeS - want.timeS) : null };
      });
      const totalErrorS = res.total !== null && typeof spec.expectedTimeS === 'number' ? ms(res.total - spec.expectedTimeS) : null;
      const report = JSON.stringify({ ...res, totalErrorS, splitErrors });
      test.info().annotations.push({ type: 'tracking', description: report });
      console.log(`${clip}: ${report}`);

      expect(res.total, report).not.toBeNull();
      // Soft, so one run reports every target that is missed.
      expect.soft(res.panStatus, report).toBe(spec.cameraKind === 'tripod' ? 'tripod' : 'pan');
      expect.soft(res.coverage!, report).toBeGreaterThan(0.85);
      if (totalErrorS !== null) expect.soft(Math.abs(res.total! - spec.expectedTimeS), `total vs expected: ${report}`).toBeLessThanOrEqual(res.unc! + 1e-9);
      const tolerance: number = spec.splitToleranceS ?? 0.1;
      for (const e of splitErrors) {
        expect.soft(e.errorS, `${e.distanceM} m split missing`).not.toBeNull();
        if (e.errorS !== null) expect.soft(Math.abs(e.errorS), `${e.distanceM} m split is off by ${e.errorS} s`).toBeLessThanOrEqual(tolerance + 1e-9);
      }
    });

    test(`coach flow with real taps: ${clip}`, async ({ page }) => {
      const spec = JSON.parse(readFileSync(sidecar, 'utf8'));
      test.skip(!spec.lines?.length || spec.cameraKind !== 'pan', 'Needs start and finish lines in the sidecar.');
      await page.goto('/');
      await page.locator('input[type=file][accept*="video"]').setInputFiles(join(FIXTURES, clip));
      await expect(page.getByTestId('frame-label')).toBeVisible();
      const to = async (frame: number) => {
        await page.getByLabel('Scrub frames').fill(String(frame));
        await expect(page.getByTestId('frame-label')).toContainText(`frame ${frame + 1}/`);
        await page.waitForTimeout(150);
      };
      /** Tap a video pixel where it really is on the screen. */
      const tap = async (q: { x: number; y: number }) => {
        const at = await page.locator('video').evaluate((v: HTMLVideoElement, q) => {
          const r = v.getBoundingClientRect();
          return { x: r.left + (q.x / v.videoWidth) * r.width, y: r.top + (q.y / v.videoHeight) * r.height };
        }, q);
        await page.mouse.click(at.x, at.y);
      };
      await page.getByRole('tab', { name: 'Analyse' }).click();
      await page.getByLabel('Event', { exact: true }).selectOption({ label: `${spec.distanceM} m` });
      const slow = page.getByRole('radiogroup', { name: 'Slow motion factor' });
      if (await slow.count()) await slow.getByRole('radio', { name: 'No', exact: true }).click();
      await page.getByRole('radiogroup', { name: 'Camera', exact: true }).getByRole('radio', { name: 'Panning', exact: true }).click();
      await to(spec.startFrame);
      await page.getByTestId('mark-start').click();
      await to(spec.finishFrame);
      await page.getByTestId('mark-finish').click();
      await to(spec.seed.frame);
      await page.getByTestId('pick-runner').click();
      await tap(spec.seed);
      for (const l of spec.lines) {
        const row = page.getByTestId(`line-${l.role}`);
        await row.getByRole('button', { name: 'Place' }).click();
        await to(l.frame);
        await tap(l.near);
        await tap(l.far);
        await expect(row).toHaveAttribute('data-state', 'placed');
      }
      await page.getByTestId('track-runner').click();
      await expect(page.getByTestId('track-summary')).toBeVisible({ timeout: 240_000 });
      await to(Math.round((spec.startFrame + spec.finishFrame) / 2));
      await page.screenshot({ path: test.info().outputPath('tracked.png') });
      await page.getByRole('tab', { name: 'Results' }).click();
      const shown = await page.getByTestId('result-time-0').innerText();
      console.log(`${clip} in the app: ${shown.replace(/\s+/g, ' ')}`);
      expect(Math.abs(parseFloat(shown) - spec.expectedTimeS), shown).toBeLessThanOrEqual(0.1);
      await expect(page.getByTestId('speed-chart')).toBeVisible();
      await page.screenshot({ path: test.info().outputPath('results.png') });
    });
  }
});
