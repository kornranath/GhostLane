/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  // A separate cache lets the footage test's dev server run beside the normal one (see playwright.config.ts).
  cacheDir: process.env.GHOSTLANE_VITE_CACHE ?? 'node_modules/.vite',
  plugins: [react(), tailwindcss()],
  test: {
    include: ['tests/engine/**/*.test.ts'],
    environment: 'node',
  },
});
