import { defineConfig } from 'vitest/config';
import { loadEnv } from 'vite';

export default defineConfig(({ mode }) => ({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 30000, // 30 second timeout for network calls
    hookTimeout: 30000,
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules', 'dist'],
    // Public sources (EF registry, Sourcify) and the AI fallback stay off unless a test
    // opts in with a mocked fetcher, so results never depend on third-party services.
    env: { KAISIGN_PUBLIC_SOURCES: 'off', KAISIGN_AI: 'off', ...loadEnv(mode ?? 'test', process.cwd(), '') }
  }
}));
