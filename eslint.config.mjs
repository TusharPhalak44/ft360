import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/.next-build/**',
      '**/coverage/**',
      '**/playwright-report/**',
      '**/test-results/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    files: ['apps/api/src/platform/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/modules/**', '../modules/*', '../../modules/*'],
              message:
                'Shared platform infrastructure must not depend on business modules.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/api/src/modules/**/*.ts', 'apps/api/src/app.module.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/worker*',
                '**/platform/events/outbox-relay.worker*',
                '**/platform/events/platform-events-worker.module*',
              ],
              message:
                'HTTP API modules must not import background worker entrypoints or relay pollers.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/api/src/modules/tenant-audit/**/*.ts', 'apps/api/src/modules/organization-*/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../tenant-registration/*', '../auth/auth-audit.service'],
              message:
                'Use @ft360/shared-types or src/common/ instead of cross-module internal helpers/DTOs.',
            },
          ],
        },
      ],
    },
  },
);

