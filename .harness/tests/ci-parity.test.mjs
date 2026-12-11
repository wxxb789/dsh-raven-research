import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { stringify } from 'yaml'

import { checks } from '../checks/registry.mjs'
import { assertCiParity, parseWorkflow, splitCommandSegments } from '../lib/ci-parity.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const ciPath = join(repoRoot, '.github', 'workflows', 'ci.yml')
const source = readFileSync(ciPath, 'utf8')
const restated = checks
  .filter((check) => check.command?.name === 'pnpm')
  .map((check) => ['pnpm', ...check.command.args].join(' '))

function reparsed(document) {
  return parseWorkflow(stringify(document))
}

test('the real ci.yml invokes the alias once and never restates individual checks', () => {
  const document = parseWorkflow(source)

  assert.equal(typeof document.jobs, 'object')
  assert.equal(document.jobs.check.name, 'check (node ${{ matrix.node }})')
  assert.ok(restated.includes('pnpm run lint'))
  assert.ok(restated.includes('pnpm run build'))
  assert.ok(restated.includes('pnpm run test'))
  assert.ok(restated.includes('pnpm run eval -- check'))

  const parsed = assertCiParity(document, { restated })
  assert.deepEqual(parsed.jobs.sort(), ['check', 'pack'])
})

test('a restated check step in the check job is rejected', () => {
  const document = parseWorkflow(source)
  const steps = document.jobs.check.steps
  const aliasIndex = steps.findIndex((step) => step.run === 'pnpm run check')
  assert.ok(aliasIndex >= 0)
  steps.splice(aliasIndex + 1, 0, { name: 'Lint again', run: 'pnpm run lint' })

  assert.throws(
    () => assertCiParity(reparsed(document), { restated }),
    /restates "pnpm run lint"/,
  )
})

test('a shell-chained check step is rejected before it can restate a check', () => {
  const document = parseWorkflow(source)
  const alias = document.jobs.check.steps.find((step) => step.run === 'pnpm run check')
  assert.ok(alias !== undefined)
  alias.run = 'pnpm run check && echo ok'

  assert.throws(
    () => assertCiParity(reparsed(document), { restated }),
    /exactly one command/,
  )
})

test('shell-chained and multi-line restated commands in any job are rejected', () => {
  const chained = parseWorkflow(source)
  chained.jobs.quality = {
    'runs-on': 'ubuntu-latest',
    steps: [{ run: 'echo before; pnpm run lint' }],
  }
  assert.throws(
    () => assertCiParity(reparsed(chained), { restated }),
    /restates "pnpm run lint"/,
  )

  const multiline = parseWorkflow(source)
  multiline.jobs.quality = {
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
  disabledJob.jobs.check.if = '${{ false }}'
  assert.throws(
    () => assertCiParity(reparsed(disabledJob), { restated }),
    /disabled by if/,
  )

  const disabledStep = parseWorkflow(source)
  disabledStep.jobs.check.steps[0].if = false
  assert.throws(
    () => assertCiParity(reparsed(disabledStep), { restated }),
    /disabled by if/,
  )
})

test('continue-on-error on gate jobs and steps is rejected', () => {
  const jobLevel = parseWorkflow(source)
  jobLevel.jobs.check['continue-on-error'] = 'true'
  assert.throws(
    () => assertCiParity(reparsed(jobLevel), { restated }),
    /continue-on-error/,
  )

  const booleanJobLevel = parseWorkflow(source)
  booleanJobLevel.jobs.check['continue-on-error'] = true
  assert.throws(
    () => assertCiParity(reparsed(booleanJobLevel), { restated }),
    /continue-on-error/,
  )

  const stepLevel = parseWorkflow(source)
  const alias = stepLevel.jobs.check.steps.find((step) => step.run === 'pnpm run check')
  assert.ok(alias !== undefined)
  alias['continue-on-error'] = '${{ true }}'
  assert.throws(
    () => assertCiParity(reparsed(stepLevel), { restated }),
    /continue-on-error/,
  )

  const explicitlyFalse = parseWorkflow(source)
  const harmless = explicitlyFalse.jobs.check.steps.find((step) => step.run === 'pnpm run check')
  assert.ok(harmless !== undefined)
  harmless['continue-on-error'] = false
  assert.doesNotThrow(() => assertCiParity(reparsed(explicitlyFalse), { restated }))
})

test('a missing alias step is rejected', () => {
  const document = parseWorkflow(source)
  document.jobs.check.steps = document.jobs.check.steps
    .filter((step) => step.run !== 'pnpm run check')

  assert.throws(
    () => assertCiParity(reparsed(document), { restated }),
    /must invoke "pnpm run check" exactly once/,
  )
})

test('the separate pack job must keep pnpm run test:pack', () => {
  const document = parseWorkflow(source)
  document.jobs.pack.steps = document.jobs.pack.steps
    .filter((step) => step.run !== 'pnpm run test:pack')

  assert.throws(
    () => assertCiParity(reparsed(document), { restated }),
    /pack job must invoke "pnpm run test:pack"/,
  )
})

test('package.json check is one pointer, not a shell chain', () => {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(manifest.scripts.check, 'node .harness/check.mjs')
  assert.ok(!manifest.scripts.check.includes('&&'))
  assert.ok(manifest.scripts.lint.includes('.harness'))
})
