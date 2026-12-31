import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const NODE_TEST_FILES = [
  'src/eslintGuardrails.test.ts',
  'src/test/prodBundle.test.ts',
  'src/test/viteProxy.test.ts',
  'src/api/contract.test.ts',
  'src/themeTokens.test.ts',
];

export default defineConfig({
  plugins: [react()],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          globals: true,
          environment: 'node',
          include: NODE_TEST_FILES,
          testTimeout: 15000,
          css: false,
        },
      },
      {
        extends: true,
        test: {
          name: 'jsdom',
          globals: true,
          environment: 'jsdom',
          setupFiles: ['./src/test/setup.ts'],
          include: ['src/**/*.test.{ts,tsx}'],
          exclude: NODE_TEST_FILES,
          testTimeout: 15000,
          css: false,
        },
      },
    ],
  },
});
