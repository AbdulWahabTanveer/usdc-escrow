import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './test/chain.ts',
    // One chain for all files, and some of them move its clock.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
