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
  prettier,
];
