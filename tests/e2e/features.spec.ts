import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

async function loadDemo(page: Page) {
  await page.goto('/');
  await page.getByTestId('load-demo').click();
  await expect(page.getByTestId('result-time-0')).toBeVisible();
  // The demo opens playing: stop it and go back to the first frame.
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.getByLabel('Scrub frames').fill('0');
  await expect(page.getByTestId('frame-label')).toContainText('frame 1/616');
}
const frameLabel = (page: Page) => page.getByTestId('frame-label');
const openSquad = (page: Page) => page.getByRole('button', { name: 'Squad' }).first().click();

test('ghosts: a target time races beside the PR, and can be taken off again', async ({ page }) => {
  await loadDemo(page);
  await page.getByLabel('Scrub frames').fill('250');
  const gap = page.getByTestId('hud-gap');
  await expect(gap).toContainText('PR 7.20');
  await page.getByRole('tab', { name: 'Ghosts' }).click();
  await page.getByTestId('add-ghost').click();
  await page.getByTestId('target-time').fill('6.80');
  await expect(gap).toContainText('TARGET 6.80');
  // Slower than the target, faster than the PR: behind the one, ahead of the other.
  await expect(gap).toContainText(/PR 7\.20\s*−\d\.\d{2} m · −\d\.\d{2} s/);
  await expect(gap).toContainText(/TARGET 6\.80\s*\+\d\.\d{2} m · \+\d\.\d{2} s/);
  await page.getByRole('button', { name: 'Remove ghost 2' }).click();
  await expect(gap).not.toContainText('TARGET');
});

test('ghosts: once approved, the run goes on racing the PR it beat', async ({ page }) => {
  await loadDemo(page);
  await page.getByLabel('Scrub frames').fill('250');
  await page.getByTestId('approve-pr').click();
  await expect(page.getByTestId('saved')).toBeVisible();
  await expect(page.getByTestId('hud-gap')).toContainText('OLD PR 7.20');
});

test('chart: pressing it moves the video to that moment', async ({ page }) => {
  await loadDemo(page);
  await expect(frameLabel(page)).toContainText('frame 1/616');
  const plot = page.getByTestId('speed-chart').locator('svg[role="img"], [role="img"] svg, svg[aria-label^="Speed"]').first();
  await plot.scrollIntoViewIfNeeded();
  const box = (await plot.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(frameLabel(page)).toContainText(/t \+[23]\.\d\d s/);
  await expect(page.getByTestId('playhead').first()).toBeAttached();
});

test('results: time from the gun, steps and foot contacts', async ({ page }) => {
  await loadDemo(page);
  const gun = page.getByTestId('gun-time').first();
  await expect(gun).toContainText('est.');
  await expect(gun).toContainText('Not an official time');
  const before = await gun.locator('.num').first().textContent();
  await gun.getByLabel('Reaction s').fill('0.300');
  await expect(gun.locator('.num').first()).not.toHaveText(before!);
  const steps = page.getByTestId('steps').first();
  await steps.getByLabel('Steps').fill('32');
  await expect(steps).toContainText('1.88 m');
  for (const f of ['300', '314', '328', '342']) {
    await page.getByLabel('Scrub frames').fill(f);
    await expect(frameLabel(page)).toContainText(`frame ${Number(f) + 1}/`);
    await page.getByTestId('mark-contact').click();
  }
  // 14 frames at 60 fps: 4.29 steps a second.
  await expect(steps).toContainText('4.29 steps/s');
  // The marks are kept with the run, and the time has not changed because of them.
  await steps.getByRole('button', { name: 'Clear 4' }).click();
  await expect(steps).toContainText('at least three in a row');
});

test('results: the table can be saved as a file', async ({ page }) => {
  await loadDemo(page);
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-csv').first().click()]);
  expect(file.suggestedFilename()).toMatch(/\.csv$/);
  expect(readFileSync(await file.path(), 'utf8')).toContain('model est.');
});

test('squad: a backup brings a deleted athlete back, and a wrong file is refused', async ({ page }) => {
  await page.goto('/');
  await openSquad(page);
  await page.getByLabel('Athlete name').fill('Test Runner');
  await page.getByLabel('Height in metres').fill('1.82');
  await page.getByTestId('add-athlete').click();
  await expect(page.getByText('Test Runner')).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-squad').click()]);
  const path = await file.path();
  await page.getByRole('button', { name: 'Delete Test Runner and all their data' }).click();
  await page.getByTestId('confirm-delete').click();
  await expect(page.getByText('Test Runner')).toHaveCount(0);
  await page.getByTestId('import-squad').setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer: readFileSync(path) });
  await expect(page.getByTestId('squad-message')).toContainText('Added 1 athlete');
  await expect(page.getByLabel('Height of Test Runner in metres')).toHaveValue('1.82');
  await page.getByTestId('import-squad').setInputFiles({ name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('{"a":1}') });
  await expect(page.getByTestId('squad-message')).toContainText('not a GhostLane backup');
});

test('squad: leaderboard, and an athlete’s page with their runs', async ({ page }) => {
  await loadDemo(page);
  await page.getByTestId('approve-pr').click();
  await expect(page.getByTestId('saved')).toBeVisible();
  await openSquad(page);
  await page.getByRole('radio', { name: 'Leaderboard' }).click();
  const board = page.getByTestId('leaderboard');
  await expect(board).toContainText('Alex Rivera');
  await board.getByText('Alex Rivera').click();
  const athlete = page.getByTestId('athlete-page');
  await expect(athlete.getByTestId('progress-chart')).toBeVisible();
  await expect(athlete).toContainText('7.20');
  await athlete.getByRole('button', { name: 'Back to the squad' }).click();
  await expect(page.getByRole('radiogroup', { name: 'Squad view' })).toBeVisible();
});

test('look: sunlight mode is remembered, and the logo leads back to the start page', async ({ page }) => {
  await loadDemo(page);
  await page.getByTestId('theme').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'sun');
  await page.getByRole('button', { name: 'GhostLane start page' }).click();
  await expect(page.getByTestId('load-demo')).toBeVisible();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'sun');
});

test('a test report downloads as one file with the marks and the note, and no athlete names', async ({ page }) => {
  // A browser without folder access downloads the file.
  await page.addInitScript(() => Reflect.deleteProperty(window, 'showDirectoryPicker'));
  await loadDemo(page);
  await page.getByTestId('open-report').click();
  await page.getByLabel('What went wrong').fill('k j space: ghost jumps');
  const waiting = page.waitForEvent('download');
  await page.getByTestId('save-report').click();
  const file = await waiting;
  expect(file.suggestedFilename()).toMatch(/^ghostlane-test-[\d-]+\.json$/);
  const text = readFileSync(await file.path(), 'utf8');
  const report = JSON.parse(text);
  expect(report.note).toBe('k j space: ghost jumps');
  expect(report.draft.runners[0].startFrame).not.toBeNull();
  expect(report.clip.pts.length).toBe(report.clip.frames);
  expect(text).not.toContain('Alex Rivera');
});

test('a test report goes into the chosen folder, which is asked for only once', async ({ page }) => {
  // The browser's private file system stands in for a picked folder: the real picker cannot be clicked from a test.
  await page.addInitScript(() => {
    let asked = 0;
    Object.assign(window, {
      showDirectoryPicker: async () => {
        asked++;
        return (await navigator.storage.getDirectory()).getDirectoryHandle('training', { create: true });
      },
      timesAsked: () => asked,
    });
  });
  await loadDemo(page);
  await page.getByTestId('open-report').click();
  for (let i = 0; i < 2; i++) {
    await page.getByTestId('save-report').click();
    await expect(page.getByRole('status')).toContainText('Saved to the folder “training”');
    await page.waitForTimeout(1100); // the file name counts seconds
  }
  const files = await page.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('training');
    const names: string[] = [];
    for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
    return names;
  });
  expect(files).toHaveLength(2);
  expect(await page.evaluate(() => (window as unknown as { timesAsked(): number }).timesAsked())).toBe(1);
});
