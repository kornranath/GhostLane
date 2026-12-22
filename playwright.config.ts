import { existsSync, readdirSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

// The footage test needs a dev server; start it only when there is footage to test.
const hasFootage = existsSync('tests/fixtures') && readdirSync('tests/fixtures').some((f) => /\.(mp4|mov|m4v|webm)$/i.test(f));

// Own port, never reused: 4173 is Vite's default, so another project's preview may already be there and the
// tests would silently run against the wrong app.
const PREVIEW = 'http://localhost:4183';

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  use: { baseURL: PREVIEW, trace: 'retain-on-failure' },
  webServer: [
    { command: 'npx vite preview --port 4183 --strictPort', url: PREVIEW, reuseExistingServer: false, timeout: 60_000 },
    // Dev server for the footage test (app modules importable, fixtures served from the project). Its own
    // dependency cache, so it can run beside another dev server (Vite locks a cache to one server).
    ...(hasFootage
      ? [{ command: 'npm run dev -- --port 5198 --strictPort', url: 'http://localhost:5198', reuseExistingServer: true, timeout: 120_000, env: { GHOSTLANE_VITE_CACHE: 'node_modules/.vite-e2e' } }]
      : []),
  ],
  projects: [
    { name: 'desktop', testIgnore: /fixture\.spec/, use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', testIgnore: /fixture\.spec/, use: { ...devices['Pixel 7'] } },
    // Real footage needs H.264, which Playwright's Chromium lacks: use the installed Google Chrome.
    { name: 'footage', testMatch: /fixture\.spec/, use: { ...devices['Desktop Chrome'], channel: 'chrome', baseURL: 'http://localhost:5198' } },
  ],
});
