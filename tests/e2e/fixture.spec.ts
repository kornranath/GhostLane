// MediaPipe integration on the user's own footage (brief §11, M3). Runs in Google Chrome against the
// Vite dev server (H.264 decoding; app modules importable). Skips with a clear message when footage or
// the bundled model files are missing.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const FIXTURES = join(process.cwd(), 'training vids');
const clips = existsSync(FIXTURES) ? readdirSync(FIXTURES).filter((f) => /\.(mp4|mov|m4v|webm)$/i.test(f)) : [];
const modelsPresent = ['efficientdet_lite0.tflite', 'pose_landmarker_lite.task'].every((m) => existsSync(join(process.cwd(), 'public', 'models', m)));

// Always report something, so a missing clip or model shows up as a skip with its reason.
test('footage and models are present', () => {
  test.skip(clips.length === 0, 'No footage in "training vids/": add a short sprint clip (see tests/fixtures/README.md).');
  test.skip(!modelsPresent, 'Tracking models missing from public/models/ (efficientdet_lite0.tflite, pose_landmarker_lite.task).');
});

test.describe('MediaPipe on real footage', () => {
  test.skip(!modelsPresent, 'Tracking models missing from public/models/ (efficientdet_lite0.tflite, pose_landmarker_lite.task).');
  test.setTimeout(300_000);

  for (const clip of clips) {
    test(`detects a person with a torso point: ${clip}`, async ({ page }) => {
      // A clip with marks is sampled inside its race: a long recording has nobody running at a quarter of its length.
      const marksFile = join(FIXTURES, clip.replace(/\.[^.]+$/, '.json'));
      const marks = existsSync(marksFile) ? (JSON.parse(readFileSync(marksFile, 'utf8')) as { startFrame?: number; finishFrame?: number }) : {};
      await page.goto('/');
      const res = await page.evaluate(async ({ url, startFrame, finishFrame }) => {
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
        let pts: number[] | null = null;
        if (startFrame !== undefined && finishFrame !== undefined) {
          const { readMp4Timing } = await load('/src/sources/mp4Pts.ts');
          pts = (await readMp4Timing(new File([await (await fetch(url)).blob()], 'clip.mp4'))).pts;
        }
        const out = [];
        for (const f of [0.25, 0.5, 0.75]) {
          const frame = pts ? Math.round(startFrame! + f * (finishFrame! - startFrame!)) : 0;
          v.currentTime = pts ? (pts[frame]! + pts[frame + 1]!) / 2 : v.duration * f;
          await new Promise((r) => (v.onseeked = r));
          const { dets, ms } = await client.detect(0, await createImageBitmap(v), Math.max(1, Math.round(v.videoWidth / 320)));
          out.push({ at: f, n: dets.length, withTorso: dets.filter((d: { torso?: unknown }) => d.torso).length, ms: Math.round(ms) });
        }
        client.dispose();
        return { delegate: client.delegate, width: v.videoWidth, height: v.videoHeight, out };
      }, { url: `/training%20vids/${encodeURIComponent(clip)}`, startFrame: marks.startFrame, finishFrame: marks.finishFrame });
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
          const [{ VideoFileSource }, { VisionClient }, { videoProvider, grayDownscaleFor }, { runTracking, trackAt }, { measureRun }, { focalFromHfov }] = await Promise.all(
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
            // Everybody in the race: torso points only.
            pack: ((tracking.pack ?? []) as { frame: number; torso: { x: number; y: number } }[][]).map((tr) => tr.map((p) => ({ frame: p.frame, x: p.torso.x, y: p.torso.y }))),
            taps: Object.entries((spec.runners ?? {}) as Record<string, Record<string, { x: number; y: number }>>).flatMap(([f, at]) =>
              Object.entries(at).map(([lane, q]) => ({ frame: Number(f), lane, track: (tracking.pack ?? []).indexOf(trackAt(tracking.pack ?? [], { frame: Number(f), ...q })) })),
            ),
          };
        },
        { url: `/training%20vids/${encodeURIComponent(clip)}`, name: clip, spec },
      );
      // Real errors against the sidecar's reference, always reported (also when the test passes).
      const splits: { distanceM: number; timeS: number }[] = res.splits;
      const ms = (x: number) => Math.round(x * 1000) / 1000;
      const splitErrors = ((spec.expectedSplits ?? []) as { distanceM: number; timeS: number }[]).map((want) => {
        const got = splits.find((s) => Math.abs(s.distanceM - want.distanceM) < 0.01);
        return { distanceM: want.distanceM, errorS: got ? ms(got.timeS - want.timeS) : null };
      });
      const totalErrorS = res.total !== null && typeof spec.expectedTimeS === 'number' ? ms(res.total - spec.expectedTimeS) : null;
      const { pack, taps, ...shown } = res;
      // Whoever is tapped, whenever: the track must stay on that runner at every moment checked by hand.
      const runners = (spec.runners ?? {}) as Record<string, Record<string, { x: number; y: number }>>;
      const lanesOf = (track: number) =>
        Object.entries(runners).flatMap(([f, at]) => {
          const p = pack[track].reduce((a, b) => (Math.abs(b.frame - Number(f)) < Math.abs(a.frame - Number(f)) ? b : a));
          if (Math.abs(p.frame - Number(f)) > 3) return [];
          const [lane, d] = Object.entries(at)
            .map(([l, q]) => [l, Math.hypot(q.x - p.x, q.y - p.y)] as const)
            .reduce((a, b) => (b[1] < a[1] ? b : a));
          return d < 30 ? [lane] : [];
        });
      const wrongTaps = taps.filter((t) => t.track >= 0 && lanesOf(t.track).some((l) => l !== t.lane)).map((t) => `lane ${t.lane} at ${t.frame}: ${lanesOf(t.track).join('')}`);
      const lostTaps = taps.filter((t) => t.track < 0).map((t) => `lane ${t.lane} at ${t.frame}`);
      const report = JSON.stringify({ ...shown, taps: taps.length, wrongTaps, lostTaps, totalErrorS, splitErrors });
      test.info().annotations.push({ type: 'tracking', description: report });
      console.log(`${clip}: ${report}`);

      expect(res.total, report).not.toBeNull();
      // Soft, so one run reports every target that is missed.
      expect.soft(res.panStatus, report).toBe(spec.cameraKind === 'tripod' ? 'tripod' : 'pan');
      expect.soft(res.coverage!, report).toBeGreaterThan(0.85);
      if (taps.length) {
        // Runners hidden behind somebody at the very moment of the tap cannot be told apart: allow one in ten.
        expect.soft(wrongTaps.length, `taps that end up on somebody else: ${report}`).toBeLessThanOrEqual(taps.length / 10);
        expect.soft(lostTaps.length, `taps on nobody: ${report}`).toBeLessThanOrEqual(taps.length / 10);
      }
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
      await savePR(page, spec);
      await page.reload();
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

      // ---------- The ghost, played back ----------
      await page.getByRole('tab', { name: 'Ghost' }).click();
      await page.getByTestId('ghost-source').selectOption({ index: 1 });
      await to(Math.round((spec.startFrame + spec.finishFrame) / 2));
      await page.screenshot({ path: test.info().outputPath('ghost.png') });
      await to(spec.startFrame);
      const played = await playAndWatch(page, 6000);
      const sync = `${clip}: ${played.refreshes} refreshes, ${played.shown} frames shown, ${played.backwards} backwards, ${played.shots.length} compared`;
      console.log(sync);
      expect(played.backwards, sync).toBe(0);
      expect(played.shown, sync).toBeGreaterThan(40);
      // The picture the ghost was drawn on must be the frame the ghost was worked out for: a frame off in a panning
      // shot makes it tremble by many pixels.
      for (const shot of played.shots) {
        const off: { frame: number; diff: number }[] = [];
        for (const f of [shot.frame - 1, shot.frame, shot.frame + 1]) {
          await to(f);
          off.push({ frame: f, diff: await pictureDiff(page, shot.pixels) });
        }
        // Chrome shows some frames as the next one (cannotShow): then two frames have the very same picture, and either is right.
        const least = Math.min(...off.map((o) => o.diff));
        expect.soft(off.find((o) => o.frame === shot.frame)?.diff, `ghost drawn for frame ${shot.frame}, picture: ${JSON.stringify(off)}`).toBe(least);
      }
    });
  }
});

/** An athlete with an approved PR for the clip's event, stored as the app stores it. */
async function savePR(page: Page, spec: { distanceM: number; startType: string; expectedTimeS: number }) {
  await page.evaluate(async (spec) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const load = (m: string): Promise<any> => import(/* @vite-ignore */ m);
    const [db, sprint, types] = await Promise.all(['/src/storage/db.ts', '/src/engine/sprintModel.ts', '/src/types/index.ts'].map(load));
    const model = { vmax: 11.4, tau: 1.25, c: 0 };
    const total = sprint.modelTimeAtDistance(model, spec.startType, spec.distanceM);
    const event = { distanceM: spec.distanceM, startType: spec.startType };
    const now = Date.now();
    await db.putAthlete({ id: 'e2e', name: 'Test runner', heightM: 1.8, heightSet: true, group: '', updatedAt: now });
    const run = {
      id: 'e2e-run', athleteId: 'e2e', event, recordedAt: now, totalTimeS: total, uncertaintyS: 0.05, confidence: 'high',
      curve: sprint.curveFromModel(model, spec.startType, total), model, anchors: [{ distanceM: spec.distanceM, tS: total }], method: 'tracked',
      source: { fileName: 'e2e', fingerprint: 'e2e', captureFps: 30, slowMoFactor: 1, cameraMode: 'pan' }, tags: [], schemaVersion: types.SCHEMA_VERSION, updatedAt: now,
    };
    await db.putRun(run);
    await db.approvePR(run);
  }, spec);
}

/** Play, and on every screen refresh note the frame the overlay was drawn for; now and then keep the picture as well. */
async function playAndWatch(page: Page, ms: number) {
  await page.evaluate(() => {
    const overlay = document.querySelector<HTMLCanvasElement>('[data-testid=overlay]')!;
    const picture = document.querySelector<HTMLCanvasElement>('[data-testid=picture]')!;
    const small = document.createElement('canvas');
    small.width = 160;
    small.height = 90;
    const g = small.getContext('2d', { willReadFrequently: true })!;
    const seen = { frames: [] as number[], shots: [] as { frame: number; pixels: number[] }[], stop: false };
    (window as unknown as { __seen: typeof seen }).__seen = seen;
    const tick = () => {
      const frame = Number(overlay.dataset.frame);
      if (frame !== seen.frames[seen.frames.length - 1] && frame % 20 === 0 && seen.shots.length < 8) {
        g.drawImage(picture, 0, 0, 160, 90);
        seen.shots.push({ frame, pixels: Array.from(g.getImageData(0, 0, 160, 90).data).filter((_, i) => i % 4 === 1) });
      }
      seen.frames.push(frame);
      if (!seen.stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.getByTestId('play').click();
  await page.waitForTimeout(ms);
  const seen = await page.evaluate(() => {
    const s = (window as unknown as { __seen: { frames: number[]; shots: { frame: number; pixels: number[] }[]; stop: boolean } }).__seen;
    s.stop = true;
    return s;
  });
  await page.getByTestId('play').click();
  const steps = seen.frames.slice(1).map((f, i) => f - seen.frames[i]);
  return { refreshes: seen.frames.length, shown: steps.filter((d) => d > 0).length, backwards: steps.filter((d) => d < 0).length, shots: seen.shots };
}

/** Mean difference between a kept picture and the one on screen now. */
async function pictureDiff(page: Page, pixels: number[]): Promise<number> {
  return page.evaluate((pixels) => {
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 90;
    const g = c.getContext('2d')!;
    g.drawImage(document.querySelector<HTMLCanvasElement>('[data-testid=picture]')!, 0, 0, 160, 90);
    const now = g.getImageData(0, 0, 160, 90).data;
    return pixels.reduce((a, v, i) => a + Math.abs(v - now[4 * i + 1]), 0) / pixels.length;
  }, pixels);
}
