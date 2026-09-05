import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';

// Tests run against TypeScript sources. Workspace packages are aliased to
// their src entry points so tests never require a prior build step.
// Convention: import workspace packages by root name only (@acrb/schemas),
// never via deep subpaths.
export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@acrb\/([a-z-]+)$/,
        replacement: fileURLToPath(new URL('./packages/$1/src/index.ts', import.meta.url)),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['apps/*/src/**/*.test.ts', 'packages/*/src/**/*.test.ts'],
  },
});
