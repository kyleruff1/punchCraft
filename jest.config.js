const expoPreset = require('jest-expo/jest-preset')

function engineTransformable(pattern) {
  const widened = pattern.replace('(?!(', '(?!(punchcraft-engine|')
  if (widened === pattern) throw new Error(`jest-expo's transformIgnorePatterns changed shape: ${pattern}`)
  return widened
}

/** @type {import('jest').Config} */
module.exports = {
  preset: 'jest-expo',
  // The preset only transforms `.[jt]sx?`, so `tools/voice/prosody.mjs` reaches
  // jest as raw ESM and fails on its first `export`. Spreading the preset's map
  // rather than replacing it keeps the asset transformers intact — a bare
  // `transform` key overrides the preset outright, which silently breaks every
  // image and audio import in the suite.
  transform: {
    ...expoPreset.transform,
    '^.+\\.mjs$': expoPreset.transform['\\.[jt]sx?$'],
  },
  // The engine ships TypeScript source, so jest must transform it like the
  // app's own: the preset's node_modules allow-list, with the engine added.
  transformIgnorePatterns: [
    engineTransformable(expoPreset.transformIgnorePatterns[0]),
    ...expoPreset.transformIgnorePatterns.slice(1),
  ],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'mjs', 'json', 'node'],
  // App logging is off in tests unless `JEST_LOGS=1` — see the file. Jest
  // appends this to the preset's own setup files rather than replacing them.
  setupFiles: ['<rootDir>/src/testing/silenceLogs.ts'],
  // Two exclusions, for different reasons:
  //
  // - `.claude/worktrees/**` holds git worktrees for parallel agent
  //   branches. Without this, jest discovers their suites too and reports a
  //   combined count for code that is not on this branch.
  //   Anchored at `<rootDir>` on purpose: unanchored, the pattern also
  //   matches a worktree's OWN path, so jest run from inside one — where
  //   agent sessions work by default — reported "No tests found" and nothing
  //   ran. Anchored, it still excludes worktrees nested under whichever
  //   checkout jest was started from.
  // - `__tests__/helpers/` holds shared fixtures and adapters, not suites —
  //   without this jest treats every helper module as an empty test file.
  testPathIgnorePatterns: [
    '/node_modules/',
    '/android/',
    '/ios/',
    '/dist/',
    '/.expo/',
    '<rootDir>/.claude/worktrees/',
    '/__tests__/helpers/',
    // PunchBridge is its own package with node:test suites — run them
    // with `npm test` in tools/punchbridge, not under the app's jest.
    '/tools/punchbridge/',
  ],
  modulePathIgnorePatterns: ['<rootDir>/.claude/worktrees/'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '^@ble/(.*)$': '<rootDir>/src/ble/$1',
    '^@protocol/(.*)$': '<rootDir>/src/protocol/$1',
    '^@capture/(.*)$': '<rootDir>/src/capture/$1',
    '^@domain/(.*)$': '<rootDir>/src/domain/$1',
    '^@spotify/(.*)$': '<rootDir>/src/spotify/$1',
    '^@storage/(.*)$': '<rootDir>/src/storage/$1',
    '^@state/(.*)$': '<rootDir>/src/state/$1',
    '^@components/(.*)$': '<rootDir>/src/components/$1',
    '^@diagnostics/(.*)$': '<rootDir>/src/diagnostics/$1',
    '^@simulation/(.*)$': '<rootDir>/src/simulation/$1',
    '^@testing/(.*)$': '<rootDir>/src/testing/$1',
    '^@audio/(.*)$': '<rootDir>/src/audio/$1',
    // The engine package (E8-01, ADR 0003): installed from git, reached by its
    // name. Its sources import nothing by alias, so this is the only mapping.
    '^@punchcraft/engine$': '<rootDir>/node_modules/punchcraft-engine/packages/engine/src/index.ts',
    '^@punchcraft/engine/(.*)$': '<rootDir>/node_modules/punchcraft-engine/packages/engine/src/$1',
  },
}
