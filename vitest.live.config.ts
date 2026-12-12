import { defineConfig } from 'vitest/config'

// Live integration tests against real services. Opt-in: they skip without credentials.
//   ANKII_LIVE_GH_TOKEN=... ANKII_LIVE_GH_REPO=owner/repo npx vitest run -c vitest.live.config.ts
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/live/**/*.test.ts'],
    setupFiles: ['tests/unit/setup.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
