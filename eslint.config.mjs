import { globalIgnores } from 'eslint/config';
import vitest from '@vitest/eslint-plugin';
import tsBaseConfig from '@map-colonies/eslint-config/ts-base';
import { config } from '@map-colonies/eslint-config/helpers';

const vitestConfig = {
  files: ['**/*.spec.ts', '**/*.test.ts'],
  plugins: { vitest },
  rules: vitest.configs.recommended.rules,
};

export default config(vitestConfig, tsBaseConfig, globalIgnores(['**/dist', '**/dataSource.ts', '**/reports', '**/coverage']));
