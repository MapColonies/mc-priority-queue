module.exports = {
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
    // mc-utils imports ESM-only packages (concaveman and its dependencies), so jest compiles them to CommonJS.
    '^.+\\.js$': ['ts-jest', { tsconfig: { allowJs: true, isolatedModules: true } }],
  },
  transformIgnorePatterns: ['/node_modules/(?!(concaveman|rbush|quickselect|tinyqueue|robust-predicates)/)'],
  testMatch: ['<rootDir>/tests/integration/**/*.spec.ts'],
  collectCoverage: false,
  reporters: [
    'default',
    [
      'jest-html-reporters',
      { multipleReportsUnitePath: './reports', pageTitle: 'integration', publicPath: './reports', filename: 'integration.html' },
    ],
  ],
  rootDir: '../../../.',
  setupFiles: ['<rootDir>/tests/configurations/jest.setup.ts'],
  testEnvironment: 'node',
};
