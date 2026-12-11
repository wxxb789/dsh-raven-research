import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { stringify } from 'yaml'

import { checks } from '../checks/registry.mjs'
import { assertCiParity, parseWorkflow } from '../lib/ci-parity.mjs'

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
