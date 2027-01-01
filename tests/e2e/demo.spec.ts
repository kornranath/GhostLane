import { expect, test, type Page } from '@playwright/test';

async function loadDemo(page: Page) {
  await page.goto('/');
  await page.getByTestId('load-demo').click();
  await expect(page.getByTestId('result-time-0')).toBeVisible();
  await rewind(page);
}

/** The demo opens playing: stop it and go back to the first frame. */
async function rewind(page: Page) {
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.getByLabel('Scrub frames').fill('0');
  await expect(page.getByTestId('frame-label')).toContainText('frame 1/616');
}

test('demo opens playing, close on the runner, until the user asks for the whole picture', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('load-demo').click();
  await expect(page.getByTestId('frame-label')).not.toContainText('frame 1/616');
  const clip = page.getByTestId('stage').getByLabel('Clip');
  const zoomed = await clip.evaluate((el) => new DOMMatrix((el as HTMLElement).style.transform).a);
  await page.getByTestId('whole-picture').click();
  await expect(page.getByTestId('whole-picture')).toHaveCount(0);
  const whole = await clip.evaluate((el) => new DOMMatrix((el as HTMLElement).style.transform).a);
  expect(zoomed).toBeGreaterThan(1.8 * whole);
});

/** Number of non-transparent pixels on the overlay canvas. */
async function overlayInk(page: Page): Promise<number> {
  return page.getByTestId('overlay').evaluate((c: HTMLCanvasElement) => {
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
    return n;
  });
}

const frameLabel = (page: Page) => page.getByTestId('frame-label');

test('demo: time ± uncertainty, NEW PR banner and approval', async ({ page }) => {
  await loadDemo(page);
  const t = page.getByTestId('result-time-0');
  // 60 fps demo: two marks at ±1/60 s, RSS → ±0.03 s, two decimals.
  await expect(t).toContainText(/\d\.\d{2}/);
  await expect(t).toContainText('±0.03');
  await expect(t).not.toContainText(/\d\.\d{3}/);
  await expect(page.getByTestId('pr-banner')).toContainText('NEW PR');
  await expect(page.getByTestId('pr-banner')).toContainText(/−0\.\d{2} s vs 7\.20/);
  // Bea is slower than her PR: no banner, "PR stands".
  await expect(page.getByTestId('no-pr')).toContainText('PR stands');
  await page.getByTestId('approve-pr').click();
  await expect(page.getByTestId('saved')).toContainText('approved as PR');
});

test('demo: frame-accurate stepping and the pace-line ghost with a live gap', async ({ page }) => {
  await loadDemo(page);
  await expect(frameLabel(page)).toContainText('frame 1/616');
  await page.getByRole('button', { name: /Forward 1 frame/ }).click();
  await expect(frameLabel(page)).toContainText('frame 2/616 · 0.017 s');
  await page.getByRole('button', { name: /Back 1 frame/ }).click();
  await expect(frameLabel(page)).toContainText('frame 1/616 · 0.000 s');
  for (let i = 0; i < 25; i++) await page.getByRole('button', { name: /Forward 10 frames/ }).click();
  await expect(frameLabel(page)).toContainText('frame 251/616');
  const gap = page.getByTestId('hud-gap');
  await expect(gap).toBeVisible();
  await expect(gap).toContainText('PR 7.20');
  await expect(gap).toContainText(/[+−]\d\.\d{2} m · [+−]\d\.\d{2} s/);
  await expect(gap).toContainText('est.');
  await expect(page.getByTestId('hud-clock')).toContainText('RUNNING');
  expect(await overlayInk(page)).toBeGreaterThan(200);
  // Ghost off: overlay clears (G toggles on desktop; the Ghosts tab works everywhere).
  await page.getByRole('tab', { name: 'Ghosts' }).click();
  await page.getByRole('radiogroup', { name: 'Ghost visibility' }).getByRole('radio', { name: 'Off' }).click();
  await page.getByRole('tab', { name: 'Results' }).click();
  await expect.poll(() => overlayInk(page)).toBeLessThan(50);
});

test('marking: re-marking the finish updates the time', async ({ page }) => {
  await loadDemo(page);
  const before = await page.getByTestId('result-time-0').textContent();
  await page.getByRole('tab', { name: 'Analyse' }).click();
  await page.getByRole('button', { name: /Go to Finish/ }).click();
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: /Forward 1 frame/ }).click();
  await page.getByTestId('mark-finish').click();
  await page.getByRole('tab', { name: 'Results' }).click();
  const after = await page.getByTestId('result-time-0').textContent();
  expect(after).not.toEqual(before);
  // Three frames later at 60 fps = +0.05 s.
  const num = (s: string | null) => Number((s ?? '').match(/\d+\.\d+/)![0]);
  expect(num(after) - num(before)).toBeCloseTo(0.05, 2);
});

test('squad: add an athlete, then delete them and all their data', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Squad' }).first().click();
  await page.getByLabel('Athlete name').fill('Test Runner');
  await page.getByLabel('Height in metres').fill('1.82');
  await page.getByTestId('add-athlete').click();
  await expect(page.getByText('Test Runner')).toBeVisible();
  await page.getByRole('button', { name: 'Delete Test Runner and all their data' }).click();
  await page.getByTestId('confirm-delete').click();
  await expect(page.getByText('Test Runner')).toHaveCount(0);
});

test('demo data can be removed in one click', async ({ page }) => {
  await loadDemo(page);
  await page.getByRole('button', { name: 'Squad' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Squad' });
  await expect(dialog.getByText('Alex Rivera')).toBeVisible();
  await page.getByTestId('remove-demo').click();
  await expect(dialog.getByText('Alex Rivera')).toHaveCount(0);
});

test('no runtime network requests beyond the app itself', async ({ page }) => {
  const external: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (!['localhost', '127.0.0.1'].includes(u.hostname) && u.protocol.startsWith('http')) external.push(r.url());
  });
  await loadDemo(page);
  await page.getByRole('button', { name: /Forward 10 frames/ }).click();
  expect(external).toEqual([]);
});

test('layout: the page never scrolls sideways (phone and desktop)', async ({ page }) => {
  await page.goto('/');
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  expect(await fits()).toBe(true);
  await page.getByTestId('load-demo').click();
  await expect(page.getByTestId('result-time-0')).toBeVisible();
  expect(await fits()).toBe(true);
  await page.getByRole('button', { name: 'Squad' }).first().click();
  expect(await fits()).toBe(true);
});

test('layout: the gap makes room for the tapping prompt on a phone', async ({ page }) => {
  await loadDemo(page);
  for (let i = 0; i < 25; i++) await page.getByRole('button', { name: /Forward 10 frames/ }).click();
  const gap = page.getByTestId('hud-gap');
  await expect(gap).toBeVisible();
  await page.getByRole('tab', { name: 'Analyse' }).click();
  await page.getByTestId('pick-runner').click();
  const prompt = page.getByTestId('seed-prompt');
  await expect(prompt).toBeVisible();
  const a = await prompt.boundingBox();
  const b = await gap.boundingBox();
  if (b) expect(a!.y >= b.y + b.height || a!.y + a!.height <= b.y || a!.x >= b.x + b.width || a!.x + a!.width <= b.x).toBe(true);
  await page.getByTestId('pick-runner').click();
  await expect(prompt).toBeHidden();
  await expect(gap).toBeVisible();
});

test('tracking: the panning demo is tracked on-device and Results shows measured splits and the speed curve', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Load a demo clip').selectOption('pan100-60');
  await page.getByRole('tab', { name: 'Analyse' }).click().catch(() => undefined);
  await page.getByTestId('track-runner').click();
  await expect(page.getByTestId('track-summary')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('track-summary')).toContainText('camera model with measured pan');
  await page.getByText('Results', { exact: true }).click();
  const t = page.getByTestId('result-time-0');
  await expect(t).toContainText('±0.03');
  await expect(page.getByTestId('speed-chart').first()).toBeVisible();
  await expect(page.getByText('tracked · high').first()).toBeVisible();
});

test('tracking: torso edits are counted and can be undone; tracking can be cleared', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Load a demo clip').selectOption('tripod60-60');
  await page.getByText('Analyse', { exact: true }).click();
  await page.getByTestId('track-runner').click();
  await expect(page.getByTestId('track-summary')).toContainText('perspective-correct', { timeout: 60_000 });
  await page.getByTestId('edit-torso').click();
  const stage = page.getByTestId('stage');
  const box = (await stage.boundingBox())!;
  await stage.click({ position: { x: box.width * 0.2, y: box.height * 0.5 } });
  await expect(page.getByRole('button', { name: 'Undo all edits (1)' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo all edits (1)' }).click();
  await expect(page.getByRole('button', { name: 'Undo all edits (0)' })).toBeVisible();
  await page.getByRole('button', { name: 'Clear tracking' }).click();
  await expect(page.getByTestId('track-summary')).toHaveCount(0);
});
