import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

const typescriptFiles = ['**/*.ts', '**/*.mts', '**/*.cts'];
const toTypeCheckedConfiguration = (config) => ({ ...config, files: typescriptFiles });

export default [
  {
    ignores: [
      '.tools/**',
      '.venv/**',
      '.pnpm-store/**',
      '**/dist/**',
      'build/**',
      'coverage/**',
      'node_modules/**',
      'pnpm-lock.yaml',
    ],
  },
  js.configs.recommended,
  {
    name: 'safepulse/node-script-globals',
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
      },
    },
  },
  ...tseslint.configs.strictTypeChecked.map(toTypeCheckedConfiguration),
  ...tseslint.configs.stylisticTypeChecked.map(toTypeCheckedConfiguration),
  {
    name: 'safepulse/typescript-project',
    files: typescriptFiles,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    name: 'safepulse/project-rules',
    rules: {
      'no-console': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TSAnyKeyword',
          message: 'Use unknown and validate domain input at trust boundaries.',
        },
        {
          selector: 'TSAsExpression > TSAnyKeyword',
          message:
            'Never cast to any. It erases the boundary type that the surrounding validation depends on.',
        },
        {
          selector: 'TSTypeAssertion > TSAnyKeyword',
          message: 'Never assert to any. Validate the value instead.',
        },
        {
          selector: 'Identifier[name="require"]',
          message: 'Use ESM imports instead of CommonJS require.',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'node:child_process',
              importNames: ['exec', 'execSync', 'spawn', 'spawnSync'],
              message:
                'Use spawn/execFile argument arrays provided by the future IPC adapter; never shell execution.',
            },
          ],
        },
      ],
      'no-process-env': 'off',
    },
  },
  {
    // `ledger-v1.md` states that a thrown exception escaping the storage adapter
    // is a defect, because engine text can carry a path, a statement, or a value.
    // Failures are values: every port method returns `LedgerResult`. That rule was
    // previously only prose, and read paths violated it for a whole release.
    name: 'safepulse/ledger-adapter-must-not-throw',
    files: ['packages/ledger/src/node/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ThrowStatement',
          message:
            'The storage adapter must never throw: return a bounded LedgerResult instead. Engine errors are mapped by mapEngineError.',
        },
        {
          selector: 'Identifier[name="require"]',
          message: 'Use ESM imports instead of CommonJS require.',
        },
      ],
    },
  },
  prettier,
];
