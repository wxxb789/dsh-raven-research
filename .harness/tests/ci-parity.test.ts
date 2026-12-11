import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'
import { stringify } from 'yaml'

import { checks } from '../checks/registry.js'
import {
  assertCiParity,
  parseWorkflow,
  splitCommandSegments,
  type WorkflowDocument,
  type WorkflowJob,
  type WorkflowStep,
} from '../lib/ci-parity.js'
import type { Check } from '../lib/runner.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const ciPath = join(repoRoot, '.github', 'workflows', 'ci.yml')
const source = readFileSync(ciPath, 'utf8')

function pnpmCommand(check: Check): string[] {
  if (check.command === undefined || check.command.name !== 'pnpm') return []
  return [['pnpm', ...check.command.args].join(' ')]
}

const restated = checks.flatMap(pnpmCommand)

function reparsed(document: WorkflowDocument): WorkflowDocument {
  return parseWorkflow(stringify(document))
}

function jobsOf(document: WorkflowDocument): Record<string, WorkflowJob> {
  if (document.jobs === undefined) throw new Error('ci.yml has no jobs object')
  return document.jobs
}

function job(document: WorkflowDocument, name: string): WorkflowJob & { steps: WorkflowStep[] } {
  const value = document.jobs?.[name]
  if (value === undefined) throw new Error(`ci.yml has no "${name}" job`)
  if (!Array.isArray(value.steps)) throw new Error(`ci.yml job "${name}" has no steps array`)
  return value as WorkflowJob & { steps: WorkflowStep[] }
}

function stepAt(jobDefinition: WorkflowJob & { steps: WorkflowStep[] }, index: number): WorkflowStep {
  const step = jobDefinition.steps[index]
  if (step === undefined) throw new Error(`ci.yml job has no step at index ${index}`)
  return step
}

test('the real ci.yml invokes the alias once and never restates individual checks', () => {
  const document = parseWorkflow(source)

  assert.equal(job(document, 'check').name, 'check (node ${{ matrix.node }})')
  assert.ok(restated.includes('pnpm run lint'))
  assert.ok(restated.includes('pnpm run build'))
  assert.ok(restated.includes('pnpm run test'))
  assert.ok(restated.includes('pnpm run eval -- check'))

  const parsed = assertCiParity(document, { restated })
  assert.deepEqual(parsed.jobs.sort(), ['check', 'pack'])
})

test('a restated check step in the check job is rejected', () => {
  const document = parseWorkflow(source)
  const checkJob = job(document, 'check')
  const aliasIndex = checkJob.steps.findIndex((step) => step.run === 'pnpm run check')
  assert.ok(aliasIndex >= 0)
  checkJob.steps.splice(aliasIndex + 1, 0, { name: 'Lint again', run: 'pnpm run lint' })

  assert.throws(
    () => assertCiParity(reparsed(document), { restated }),
    /restates "pnpm run lint"/,
  )
})

test('a shell-chained check step is rejected before it can restate a check', () => {
  const document = parseWorkflow(source)
  const alias = job(document, 'check').steps.find((step) => step.run === 'pnpm run check')
  assert.ok(alias !== undefined)
  alias.run = 'pnpm run check && echo ok'

  assert.throws(
    () => assertCiParity(reparsed(document), { restated }),
    /exactly one command/,
  )
})

test('shell-chained and multi-line restated commands in any job are rejected', () => {
  const chained = parseWorkflow(source)
  jobsOf(chained).quality = {
    'runs-on': 'ubuntu-latest',
    steps: [{ run: 'echo before; pnpm run lint' }],
  }
  assert.throws(
    () => assertCiParity(reparsed(chained), { restated }),
    /restates "pnpm run lint"/,
  )

  const multiline = parseWorkflow(source)
  jobsOf(multiline).quality = {
    'runs-on': 'ubuntu-latest',
    steps: [{ run: 'echo before\npnpm run build\n' }],
  }
  assert.throws(
    () => assertCiParity(reparsed(multiline), { restated }),
    /restates "pnpm run build"/,
  )
})

test('command segmentation respects quoted operators', () => {
  assert.deepEqual(
    splitCommandSegments('echo "a && pnpm run lint" && pnpm run test'),
    ['echo "a && pnpm run lint"', 'pnpm run test'],
  )
  assert.deepEqual(splitCommandSegments('pnpm run lint || echo failed'), ['pnpm run lint', 'echo failed'])
})

test('disabled gate jobs and steps are rejected', () => {
  const disabledJob = parseWorkflow(source)
  job(disabledJob, 'check').if = '${{ false }}'
  assert.throws(
    () => assertCiParity(reparsed(disabledJob), { restated }),
    /disabled by if/,
  )

  const disabledStep = parseWorkflow(source)
  stepAt(job(disabledStep, 'check'), 0).if = false
  assert.throws(
    () => assertCiParity(reparsed(disabledStep), { restated }),
    /disabled by if/,
  )
})

test('continue-on-error on gate jobs and steps is rejected', () => {
  const jobLevel = parseWorkflow(source)
  job(jobLevel, 'check')['continue-on-error'] = 'true'
  assert.throws(
    () => assertCiParity(reparsed(jobLevel), { restated }),
    /continue-on-error/,
  )

  const booleanJobLevel = parseWorkflow(source)
  job(booleanJobLevel, 'check')['continue-on-error'] = true
  assert.throws(
    () => assertCiParity(reparsed(booleanJobLevel), { restated }),
    /continue-on-error/,
  )

  const stepLevel = parseWorkflow(source)
  const alias = job(stepLevel, 'check').steps.find((step) => step.run === 'pnpm run check')
  assert.ok(alias !== undefined)
  alias['continue-on-error'] = '${{ true }}'
  assert.throws(
    () => assertCiParity(reparsed(stepLevel), { restated }),
    /continue-on-error/,
  )

  const explicitlyFalse = parseWorkflow(source)
  const harmless = job(explicitlyFalse, 'check').steps.find((step) => step.run === 'pnpm run check')
  assert.ok(harmless !== undefined)
  harmless['continue-on-error'] = false
  assert.doesNotThrow(() => assertCiParity(reparsed(explicitlyFalse), { restated }))
})

test('a missing alias step is rejected', () => {
  const document = parseWorkflow(source)
  const checkJob = job(document, 'check')
  checkJob.steps = checkJob.steps.filter((step) => step.run !== 'pnpm run check')

  assert.throws(
    () => assertCiParity(reparsed(document), { restated }),
    /must invoke "pnpm run check" exactly once/,
  )
})

test('the separate pack job must keep pnpm run test:pack', () => {
  const document = parseWorkflow(source)
  const packJob = job(document, 'pack')
  packJob.steps = packJob.steps.filter((step) => step.run !== 'pnpm run test:pack')

  assert.throws(
    () => assertCiParity(reparsed(document), { restated }),
    /pack job must invoke "pnpm run test:pack"/,
  )
})

test('package.json check is one pointer, not a shell chain', () => {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>
  }
  assert.equal(manifest.scripts.check, 'bun run .harness/check.ts')
  assert.ok(!manifest.scripts.check.includes('&&'))
  assert.ok(manifest.scripts.lint?.includes('.harness') === true)
})
