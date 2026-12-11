import { runEolCheck } from './eol.js'
import { isCiEnvironment, runLockfileHygieneCheck, runSecretsCheck } from './hygiene.js'
import { runPackaging } from './packaging.js'
import type { Check } from '../lib/runner.js'

const PNPM = 'pnpm'

export const GROUP_NAMES = Object.freeze(['static', 'build', 'test', 'harness'] as const)

export type GroupName = (typeof GROUP_NAMES)[number]

// Local developer subset groups (ci.yml runs the full default registry via `pnpm run check`).
export const groups: Readonly<Record<GroupName, readonly string[]>> = Object.freeze({
  static: ['lint', 'typecheck', 'eol', 'lockfile-hygiene', 'secrets', 'eval-integrity'],
  build: ['build'],
  test: ['build', 'test'],
  harness: ['harness-self-test', 'packaging'],
})

export function isGroupName(value: string): value is GroupName {
  return (GROUP_NAMES as readonly string[]).includes(value)
}

export function requiredCheckIds(selected: readonly Check[], env: NodeJS.ProcessEnv = process.env): string[] {
  const ci = isCiEnvironment(env)
  return selected
    .filter((check) => ci || check.id !== 'secrets')
    .map((check) => check.id)
}

// Declared order is the execution order. `build` must stay before `test`:
// the Vitest suite loads lib/client.js and fails when the browser build is absent.
export const checks: readonly Check[] = Object.freeze([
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
    id: 'lockfile-hygiene',
    title: 'Guard lockfiles against corporate mirrors and sha1- hashes',
    run: runLockfileHygieneCheck,
    timeoutMs: 60_000,
  },
  {
    id: 'secrets',
    title: 'Scan repository for leaked secrets with gitleaks',
    run: runSecretsCheck,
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
    title: 'Exercise the harness under bun test',
    command: { name: process.execPath, args: ['test'] },
    timeoutMs: 120_000,
    passDetail: 'bun test green',
  },
  {
    id: 'packaging',
    title: 'Prove the tarball excludes .harness/',
    run: runPackaging,
    timeoutMs: 180_000,
  },
])
