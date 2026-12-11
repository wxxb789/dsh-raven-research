import { runEolCheck } from './eol.mjs'
import { runPackaging } from './packaging.mjs'

const PNPM = 'pnpm'
const CHECK_TESTS = [
  '.harness/tests/runner.test.mjs',
  '.harness/tests/ci-parity.test.mjs',
  '.harness/tests/packaging.test.mjs',
  '.harness/tests/eol.test.mjs',
]

export const groups = Object.freeze({
  static: ['lint', 'typecheck', 'eol', 'eval-integrity'],
  build: ['build'],
  test: ['build', 'test'],
  harness: ['harness-self-test', 'packaging'],
})

// Declared order is the execution order. `build` must stay before `test`:
// the Vitest suite loads lib/client.js and fails when the browser build is absent.
export const checks = Object.freeze([
  {
    id: 'lint',
    title: 'Run Oxlint with warnings denied',
    command: { name: PNPM, args: ['run', 'lint'] },
    timeoutMs: 120_000,
    passDetail: 'oxlint clean',
  },
  {
    id: 'typecheck',
    title: 'Typecheck the repository with tsc',
    command: { name: PNPM, args: ['run', 'typecheck'] },
    timeoutMs: 180_000,
    passDetail: 'tsc clean',
  },
  {
    id: 'eol',
    title: 'Assert tracked text files use LF in the index',
    run: runEolCheck,
    timeoutMs: 120_000,
  },
  {
    id: 'eval-integrity',
    title: 'Validate evaluation scenarios and frozen fixtures',
    command: { name: PNPM, args: ['run', 'eval', '--', 'check'] },
    timeoutMs: 120_000,
    passDetail: 'suite integrity verified',
  },
  {
    id: 'build',
    title: 'Build Host and browser artifacts',
    command: { name: PNPM, args: ['run', 'build'] },
    timeoutMs: 180_000,
    passDetail: 'lib emitted',
  },
  {
    id: 'test',
    title: 'Run the Vitest suite after the build',
    command: { name: PNPM, args: ['run', 'test'] },
    timeoutMs: 300_000,
    passDetail: 'vitest green',
  },
  {
    id: 'harness-self-test',
    title: 'Exercise the harness runner with node --test',
    command: { name: process.execPath, args: ['--test', ...CHECK_TESTS] },
    timeoutMs: 120_000,
    passDetail: 'node --test green',
  },
  {
    id: 'packaging',
    title: 'Prove the tarball excludes .harness/',
    run: runPackaging,
    timeoutMs: 180_000,
  },
])
