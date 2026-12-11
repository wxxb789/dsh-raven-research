import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { checks, groups } from '../checks/registry.mjs'
import { resolveExecutable, resolveRepoRootFromHarnessEntry } from '../lib/paths.mjs'
import { runCommand } from '../lib/process.mjs'
import {
  exitCode,
  renderHuman,
  renderJson,
  runChecks,
} from '../lib/runner.mjs'

const testsDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(testsDir, '..', '..')
const checkPath = join(repoRoot, '.harness', 'check.mjs')
const canonicalRoot = realpathSync.native(repoRoot)

function runList(cwd) {
  return spawnSync(process.execPath, [checkPath, '--list'], {
    cwd,
    encoding: 'utf8',
    env: process.env,
    windowsHide: true,
  })
}

function samePath(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

test('resolves the repo root from the runner file, not from cwd', () => {
  assert.ok(samePath(
    resolveRepoRootFromHarnessEntry(pathToFileURL(checkPath).href),
    canonicalRoot,
  ))

  const tempRoot = mkdtempSync(join(tmpdir(), 'raven-harness-root-'))
  try {
    const fakeCheck = join(tempRoot, '.harness', 'check.mjs')
    mkdirSync(dirname(fakeCheck), { recursive: true })
    writeFileSync(fakeCheck, '')
    assert.ok(samePath(
      resolveRepoRootFromHarnessEntry(pathToFileURL(fakeCheck).href),
      realpathSync.native(tempRoot),
    ))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('--list reports the same absolute root from root, a subdirectory, and $TEMP', () => {
  const cwds = [repoRoot, testsDir, tmpdir()]
  for (const cwd of cwds) {
    const result = runList(cwd)
    assert.equal(result.status, 0, `--list failed from ${cwd}: ${result.stderr}`)
    assert.equal(result.stderr, '', `--list wrote stderr from ${cwd}`)

    const rootLine = result.stdout
      .split('\n')
      .find((line) => line.startsWith('root: '))
    assert.ok(rootLine !== undefined, `--list omitted the root line from ${cwd}`)
    assert.ok(
      samePath(rootLine.slice('root: '.length), canonicalRoot),
      `--list resolved ${rootLine} instead of ${canonicalRoot} from ${cwd}`,
    )
    for (const check of checks) {
      assert.ok(result.stdout.includes(check.id), `--list omitted ${check.id} from ${cwd}`)
    }
    assert.ok(!result.stdout.includes('GATE:'), '--list must not execute checks')
  }
})

test('unknown arguments and groups print usage and exit 2 without running checks', () => {
  const invocations = [
    ['--group', 'nope'],
    ['--bogus'],
    ['--group'],
  ]
  for (const args of invocations) {
    const result = spawnSync(process.execPath, [checkPath, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: process.env,
      windowsHide: true,
    })
    assert.equal(result.status, 2, `${args.join(' ')} exited ${result.status}`)
    assert.equal(result.stdout, '', `${args.join(' ')} wrote stdout`)
    assert.ok(result.stderr.includes('Usage:'), `${args.join(' ')} omitted usage`)
  }
})

test('a pnpm argument separator is accepted before flags', () => {
  const result = spawnSync(process.execPath, [checkPath, '--', '--list'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: process.env,
    windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes('root: '))
})

test('--json schema carries schema_version, ok, partial, and only the four result fields', async () => {
  const result = await runChecks([
    { id: 'alpha', title: 'Alpha', run: async () => ({ status: 'PASS', detail: 'ran' }) },
    { id: 'beta', title: 'Beta', run: async () => ({ status: 'FAIL', detail: 'broke', output: ['line'] }) },
  ], { cwd: repoRoot })

  const json = renderJson(result)
  assert.deepEqual(Object.keys(json), ['schema_version', 'ok', 'partial', 'checks'])
  assert.equal(json.schema_version, 1)
  assert.equal(json.ok, false)
  assert.deepEqual(json.partial, [])
  assert.deepEqual(json.checks.map((check) => check.id), ['alpha', 'beta'])
  for (const check of json.checks) {
    assert.deepEqual(Object.keys(check).sort(), ['detail', 'id', 'ms', 'status'])
    assert.equal(typeof check.detail, 'string')
    assert.equal(typeof check.ms, 'number')
    assert.ok(['PASS', 'FAIL', 'SKIP', 'BOUNDARY'].includes(check.status))
  }
  assert.equal(JSON.parse(JSON.stringify(json)).schema_version, 1)
})

test('executes checks in declared order and keeps build before test in the registry', async () => {
  const executed = []
  const result = await runChecks([
    {
      id: 'build',
      title: 'Build',
      run: async () => { executed.push('build'); return { status: 'FAIL', detail: 'build broke' } },
    },
    {
      id: 'test',
      title: 'Test',
      run: async () => { executed.push('test'); return { status: 'PASS', detail: 'tests passed' } },
    },
  ], { cwd: repoRoot })

  assert.deepEqual(executed, ['build', 'test'])
  assert.equal(result.ok, false)

  const ids = checks.map((check) => check.id)
  assert.ok(ids.includes('build'))
  assert.ok(ids.indexOf('build') < ids.indexOf('test'))
  const testGroup = checks.filter((check) => groups.test.includes(check.id)).map((check) => check.id)
  assert.deepEqual(testGroup, ['build', 'test'])
})

test('a failing check fails the gate with exit code 1 and bounded output', async () => {
  const output = Array.from({ length: 200 }, (_, index) => `diagnostic line ${index}`)
  const result = await runChecks([
    { id: 'must-fail', title: 'Must fail', run: async () => ({ status: 'FAIL', detail: 'expected failure', output }) },
  ], { cwd: repoRoot })

  assert.equal(result.ok, false)
  assert.equal(exitCode(result), 1)
  const human = renderHuman(result)
  assert.ok(human.includes('GATE: FAIL'))
  assert.ok(human.includes('output truncated'))
  assert.ok(human.split('\n').length < 100)
})

test('zero executed checks and required skips fail closed', async () => {
  const empty = await runChecks([], { cwd: repoRoot })
  assert.equal(empty.ok, false)
  assert.equal(empty.executed, 0)
  assert.ok(renderHuman(empty).includes('GATE: FAIL'))

  const skipped = await runChecks([
    { id: 'skip', title: 'Skip', run: async () => ({ status: 'SKIP', detail: 'missing tool' }) },
  ], { cwd: repoRoot })
  assert.equal(skipped.checks[0].status, 'FAIL')
  assert.match(skipped.checks[0].detail, /missing tool \(required\)/)
  assert.equal(skipped.executed, 0)
  assert.equal(skipped.ok, false)
})

test('optional SKIP/BOUNDARY are disclosed as a partial pass', async () => {
  const result = await runChecks([
    { id: 'required', title: 'Required', run: async () => ({ status: 'PASS', detail: 'ok' }) },
    { id: 'linux-only', title: 'Linux only', run: async () => ({ status: 'BOUNDARY', detail: 'not available here' }) },
  ], { cwd: repoRoot, requiredIds: ['required'] })

  assert.equal(result.ok, true)
  assert.deepEqual(result.partial, ['linux-only'])
  assert.ok(renderHuman(result).includes('GATE: PASS (partial: linux-only)'))
})

test('missing executables become required failures, not silent passes', async () => {
  const result = await runChecks([
    {
      id: 'missing',
      title: 'Missing tool',
      command: { name: 'definitely-not-an-installed-raven-tool', args: [] },
      timeoutMs: 5_000,
    },
  ], { cwd: repoRoot })

  assert.equal(result.checks[0].status, 'FAIL')
  assert.match(result.checks[0].detail, /missing executable/)
  assert.equal(result.executed, 0)
})

test('a timed-out child is killed and reported as FAIL', async () => {
  const started = Date.now()
  const result = await runChecks([
    {
      id: 'timeout',
      title: 'Timeout',
      command: { name: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'] },
      timeoutMs: 300,
    },
  ], { cwd: repoRoot })

  assert.ok(Date.now() - started < 15_000, 'timeout cleanup did not return promptly')
  assert.equal(result.checks[0].status, 'FAIL')
  assert.match(result.checks[0].detail, /timed out/)
})

test('captured child output is CRLF-normalized', async () => {
  const result = await runChecks([
    {
      id: 'crlf',
      title: 'CRLF',
      command: {
        name: process.execPath,
        args: ['-e', "process.stdout.write('a\\r\\nb\\r\\n'); process.exitCode = 3"],
      },
      timeoutMs: 10_000,
    },
  ], { cwd: repoRoot })

  assert.equal(result.checks[0].status, 'FAIL')
  assert.ok(result.checks[0].output.length > 0)
  for (const line of result.checks[0].output) {
    assert.ok(!line.includes('\r'), `line retained a CR: ${JSON.stringify(line)}`)
  }
})

test('Windows resolves PATHEXT shims and runs .cmd files without shell:true', {
  skip: process.platform !== 'win32',
}, async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'raven-harness-cmd-'))
  try {
    const binDir = join(tempRoot, 'node_modules', '.bin')
    mkdirSync(binDir, { recursive: true })
    const cmdPath = join(binDir, 'raven-probe.cmd')
    writeFileSync(cmdPath, '@echo off\r\necho raven-probe-ok\r\n')

    const resolved = resolveExecutable('raven-probe', tempRoot)
    assert.ok(resolved !== undefined)
    assert.ok(resolved.toLowerCase().endsWith('.cmd'))

    const result = await runCommand({
      command: cmdPath,
      args: ['argument with spaces'],
      cwd: tempRoot,
      timeoutMs: 10_000,
    })
    assert.equal(result.code, 0)
    assert.match(result.stdout, /raven-probe-ok/)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
