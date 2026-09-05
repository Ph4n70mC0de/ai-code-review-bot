import js from '@eslint/js';
import prettierConfig from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/coverage/**', '**/node_modules/**', 'infrastructure/**'],
  },

  // Plain JS project config files.
  {
    files: ['**/*.js'],
    ...js.configs.recommended,
  },

  // TypeScript sources. no-undef is disabled because the type checker owns
  // undefined-global detection under typescript-eslint's recommended setup.
  {
    files: ['**/*.ts'],
    extends: [...tseslint.configs.recommended],
    rules: {
      'no-undef': 'off',
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },

  prettierConfig,
);
