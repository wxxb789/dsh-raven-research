import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'bun:test'

import { isDirectRun, main } from '../check.js'
import { checks, groups } from '../checks/registry.js'
import {
  buildLaunchSpec,
  quoteForCmd,
  resolveExecutable,
  resolveRepoRootFromHarnessEntry,
  runCommand,
} from '../lib/process.js'
import {
  exitCode,
  renderHuman,
  renderJson,
  runChecks,
  type Check,
  type CheckOutcome,
  type RunResult,
} from '../lib/runner.js'

const testsDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(testsDir, '..', '..')
const checkPath = join(repoRoot, '.harness', 'check.ts')
const canonicalRoot = realpathSync.native(repoRoot)

function runList(cwd: string) {
  return spawnSync(process.execPath, [checkPath, '--list'], {
    cwd,
    encoding: 'utf8',
    env: process.env,
    windowsHide: true,
  })
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

function firstCheck(result: RunResult) {
  const [check] = result.checks
  if (check === undefined) throw new Error('expected at least one check result')
  return check
}

function directoryLinksAvailable(): boolean {
  const probeRoot = mkdtempSync(join(tmpdir(), 'raven-harness-link-probe-'))
  try {
    const target = join(probeRoot, 'target')
    mkdirSync(target)
    symlinkSync(target, join(probeRoot, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  } finally {
    rmSync(probeRoot, { recursive: true, force: true })
  }
}

const directoryLinks = directoryLinksAvailable()

test('resolves the repo root from the runner file, not from cwd', () => {
  assert.ok(samePath(
    resolveRepoRootFromHarnessEntry(pathToFileURL(checkPath).href),
    canonicalRoot,
  ))

  const tempRoot = mkdtempSync(join(tmpdir(), 'raven-harness-root-'))
  try {
    const fakeCheck = join(tempRoot, '.harness', 'check.ts')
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

test('harness modules are not hidden by gitignore patterns', () => {
  const libDir = join(repoRoot, '.harness', 'lib')
  for (const file of readdirSync(libDir)) {
    const result = spawnSync('git', ['check-ignore', '--quiet', '--', `.harness/lib/${file}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: process.env,
      windowsHide: true,
    })
    assert.equal(result.status, 1, `.harness/lib/${file} is git-ignored: ${result.stdout}`)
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

test('unknown arguments and groups return exit code 2 without running checks', async () => {
  const invocations = [
    ['--group', 'nope'],
    ['--bogus'],
    ['--group'],
    ['--list', '--json'],
    ['--list', '--group', 'static'],
    ['--group', 'static', '--group', 'build'],
  ]
  for (const args of invocations) {
    let err = ''
    const origErr = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      err += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    }) as typeof process.stderr.write
    try {
      const code = await main(args)
      assert.equal(code, 2, `${args.join(' ')} returned ${code}`)
      assert.ok(err.includes('Usage:'), `${args.join(' ')} omitted usage`)
    } finally {
      process.stderr.write = origErr
    }
  }
  const cli = spawnSync(process.execPath, [checkPath, '--group', 'nope'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: process.env,
    windowsHide: true,
  })
  assert.equal(cli.status, 2)
  assert.equal(cli.stdout, '')
  assert.ok(cli.stderr.includes('Usage:'))
})

test.skipIf(!directoryLinks)('the direct-run guard canonicalizes symlinks and junctions', () => {
  assert.equal(isDirectRun(checkPath, pathToFileURL(checkPath).href), true)
  assert.equal(isDirectRun(join(testsDir, 'runner.test.ts'), pathToFileURL(checkPath).href), false)

  const tempRoot = mkdtempSync(join(tmpdir(), 'raven-harness-link-'))
  const linkRoot = join(tempRoot, 'repo-link')
  try {
    symlinkSync(repoRoot, linkRoot, process.platform === 'win32' ? 'junction' : 'dir')

    const linkedCheck = join(linkRoot, '.harness', 'check.ts')
    assert.equal(isDirectRun(linkedCheck, pathToFileURL(checkPath).href), true)

    const result = spawnSync(process.execPath, [linkedCheck, '--list'], {
      cwd: tempRoot,
      encoding: 'utf8',
      env: process.env,
      windowsHide: true,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.includes('root: '))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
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
  const registered: Check[] = [
    { id: 'alpha', title: 'Alpha', run: async (): Promise<CheckOutcome> => ({ status: 'PASS', detail: 'ran' }) },
    { id: 'beta', title: 'Beta', run: async (): Promise<CheckOutcome> => ({ status: 'FAIL', detail: 'broke', output: ['line'] }) },
  ]
  const result = await runChecks(registered, { cwd: repoRoot })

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
  const executed: string[] = []
  const result = await runChecks([
    {
      id: 'build',
      title: 'Build',
      run: async (): Promise<CheckOutcome> => { executed.push('build'); return { status: 'FAIL', detail: 'build broke' } },
    },
    {
      id: 'test',
      title: 'Test',
      run: async (): Promise<CheckOutcome> => { executed.push('test'); return { status: 'PASS', detail: 'tests passed' } },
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
    { id: 'must-fail', title: 'Must fail', run: async (): Promise<CheckOutcome> => ({ status: 'FAIL', detail: 'expected failure', output }) },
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
    { id: 'skip', title: 'Skip', run: async (): Promise<CheckOutcome> => ({ status: 'SKIP', detail: 'missing tool' }) },
  ], { cwd: repoRoot })
  assert.equal(firstCheck(skipped).status, 'FAIL')
  assert.match(firstCheck(skipped).detail, /missing tool \(required\)/)
  assert.equal(skipped.executed, 0)
  assert.equal(skipped.ok, false)
})

test('optional SKIP/BOUNDARY are disclosed as a partial pass', async () => {
  const result = await runChecks([
    { id: 'required', title: 'Required', run: async (): Promise<CheckOutcome> => ({ status: 'PASS', detail: 'ok' }) },
    { id: 'linux-only', title: 'Linux only', run: async (): Promise<CheckOutcome> => ({ status: 'BOUNDARY', detail: 'not available here' }) },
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

  assert.equal(firstCheck(result).status, 'FAIL')
  assert.match(firstCheck(result).detail, /missing executable/)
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
  assert.equal(firstCheck(result).status, 'FAIL')
  assert.match(firstCheck(result).detail, /timed out/)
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

  const check = firstCheck(result)
  assert.equal(check.status, 'FAIL')
  assert.ok(check.output.length > 0)
  for (const line of check.output) {
    assert.ok(!line.includes('\r'), `line retained a CR: ${JSON.stringify(line)}`)
  }
})

test.skipIf(process.platform !== 'win32')('Windows resolves PATHEXT shims and runs .cmd files without shell:true', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'raven harness cmd '))
  try {
    const binDir = join(tempRoot, 'dir with spaces', 'node_modules', '.bin')
    mkdirSync(binDir, { recursive: true })
    const cmdPath = join(binDir, 'raven probe.cmd')
    writeFileSync(cmdPath, '@echo off\r\necho 1=[%~1]\r\necho 2=[%~2]\r\necho 3=[%~3]\r\n')

    const resolved = resolveExecutable('raven probe', join(tempRoot, 'dir with spaces'))
    assert.ok(resolved !== undefined)
    assert.ok(resolved.toLowerCase().endsWith('.cmd'))

    const result = await runCommand({
      command: cmdPath,
      args: ['argument with spaces', '--config.ignore-scripts=true', 'a,b;c'],
      cwd: tempRoot,
      timeoutMs: 10_000,
    })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /1=\[argument with spaces\]/)
    assert.match(result.stdout, /2=\[--config\.ignore-scripts=true\]/)
    assert.match(result.stdout, /3=\[a,b;c\]/)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('quoteForCmd and buildLaunchSpec quote Windows batch delimiters (=, ,, ;, whitespace)', () => {
  assert.equal(quoteForCmd('plain'), 'plain')
  assert.equal(quoteForCmd(''), '""')
  assert.equal(quoteForCmd('--config.ignore-scripts=true'), '"--config.ignore-scripts=true"')
  assert.equal(quoteForCmd('a,b'), '"a,b"')
  assert.equal(quoteForCmd('a;b'), '"a;b"')
  assert.equal(quoteForCmd('with space'), '"with space"')

  const spec = buildLaunchSpec(
    'C:\\Program Files\\pnpm\\pnpm.cmd',
    ['--config.ignore-scripts=true', 'pack', 'with space'],
    { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    'win32',
  )
  assert.equal(spec.windowsVerbatimArguments, true)
  assert.deepEqual(spec.argv, [
    'C:\\Windows\\System32\\cmd.exe',
    '/d',
    '/s',
    '/c',
    '""C:\\Program Files\\pnpm\\pnpm.cmd" "--config.ignore-scripts=true" pack "with space""',
  ])
})

test.skipIf(process.platform !== 'win32')('Windows resolution honors env, Path casing, quotes, and PATHEXT order', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'raven-harness-path-'))
  try {
    const posixDir = join(tempRoot, 'posix-shims')
    const cmdDir = join(tempRoot, 'cmd-shims')
    mkdirSync(posixDir, { recursive: true })
    mkdirSync(cmdDir, { recursive: true })
    writeFileSync(join(posixDir, 'raven-probe'), '#!/bin/sh\nexit 0\n')
    writeFileSync(join(cmdDir, 'raven-probe.cmd'), '@echo off\r\n')
    writeFileSync(join(cmdDir, 'raven-probe.exe'), '')

    const env = {
      Path: `"${posixDir}"${delimiter}"${cmdDir}"`,
      PATHEXT: '.CMD',
    }
    const resolved = resolveExecutable('raven-probe', tempRoot, env)
    assert.ok(resolved !== undefined)
    assert.ok(samePath(resolved, realpathSync.native(join(cmdDir, 'raven-probe.cmd'))))
    assert.equal(resolveExecutable(join(posixDir, 'raven-probe'), tempRoot, env), undefined)

    const direct = resolveExecutable(join(cmdDir, 'raven-probe'), tempRoot, env)
    assert.ok(samePath(direct ?? '', realpathSync.native(join(cmdDir, 'raven-probe.cmd'))))

    const explicit = resolveExecutable('raven-probe.cmd', tempRoot, {
      Path: cmdDir,
      PATHEXT: '.CMD',
    })
    assert.ok(samePath(explicit ?? '', realpathSync.native(join(cmdDir, 'raven-probe.cmd'))))

    const preferExe = resolveExecutable('raven-probe', tempRoot, {
      Path: cmdDir,
      PATHEXT: '.EXE;.CMD',
    })
    assert.ok(preferExe !== undefined)
    assert.ok(preferExe.toLowerCase().endsWith('.exe'))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'win32')('Windows .cmd launches reject shell metacharacters before spawn', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'raven-harness-inject-'))
  try {
    const cmdPath = join(tempRoot, 'echo-probe.cmd')
    writeFileSync(cmdPath, '@echo off\r\necho raven-probe-ok\r\n')

    for (const argument of ['a & echo INJECTED', '100%PATH%', 'quote"inside']) {
      const result = await runCommand({
        command: cmdPath,
        args: [argument],
        cwd: tempRoot,
        timeoutMs: 10_000,
      })
      assert.match(String(result.launchError), /metacharacters/)
      assert.ok(!result.stdout.includes('INJECTED'))
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
