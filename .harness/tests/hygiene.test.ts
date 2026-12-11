import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'

import {
  GITLEAKS_VERSION,
  installGitleaks,
  probeGitleaksVersion,
  resolveGitleaksAsset,
  sha256Hex,
  verifyChecksum,
} from '../../.github/scripts/install-gitleaks.js'
import { runLockfileHygieneCheck, runSecretsCheck, scanLockfileContent } from '../checks/hygiene.js'
import { runCommand } from '../lib/process.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

test('the real repository lockfile passes lockfile hygiene', () => {
  const result = runLockfileHygieneCheck({ cwd: repoRoot, env: process.env })
  assert.equal(result.status, 'PASS', result.detail)
})

test('lockfile hygiene catches corporate mirrors and sha1- hashes', () => {
  const dirty = [
    'lockfileVersion: "9.0"',
    '  tarball: https://contoso.visualstudio.com/_packaging/feed/npm/a.tgz',
    '  tarball: https://pkgs.dev.azure.com/org/_packaging/feed/npm/b.tgz',
    '  tarball: https://dev.azure.com/org/_packaging/feed/npm/c.tgz',
    '  tarball: https://packagefeedproxy.internal/pkg.tgz',
    '  integrity: sha1-tbcaJaTRavokglkt36YvzMYLx9E=',
  ].join('\n')
  const violations = scanLockfileContent('pnpm-lock.yaml', dirty)
  assert.equal(violations.length, 5)
  assert.deepEqual(
    violations.map((v) => v.line),
    [2, 3, 4, 5, 6],
  )
})

test('lockfile hygiene fails closed when no lockfile exists', () => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'raven-lockfile-empty-'))
  try {
    const result = runLockfileHygieneCheck({ cwd: emptyDir, env: process.env })
    assert.equal(result.status, 'FAIL')
    assert.match(String(result.detail), /no committed lockfile/)

    writeFileSync(join(emptyDir, 'pnpm-lock.yaml'), 'integrity: sha1-abc123=\n')
    const dirtyResult = runLockfileHygieneCheck({ cwd: emptyDir, env: process.env })
    assert.equal(dirtyResult.status, 'FAIL')
    assert.equal(dirtyResult.output?.length, 1)
  } finally {
    rmSync(emptyDir, { recursive: true, force: true })
  }
})

test('secrets check returns SKIP locally and FAIL under CI=true when gitleaks is absent', async () => {
  const emptyPath = mkdtempSync(join(tmpdir(), 'raven-gitleaks-missing-'))
  try {
    const localResult = await runSecretsCheck({
      cwd: repoRoot,
      env: { PATH: emptyPath, Path: emptyPath },
    })
    assert.equal(localResult.status, 'SKIP')
    assert.match(String(localResult.detail), /missing executable: gitleaks/)

    const ciResult = await runSecretsCheck({
      cwd: repoRoot,
      env: { PATH: emptyPath, Path: emptyPath, CI: 'true' },
    })
    assert.equal(ciResult.status, 'FAIL')
    assert.match(String(ciResult.detail), /required in CI/)
  } finally {
    rmSync(emptyPath, { recursive: true, force: true })
  }
})

test('secrets check fails closed when .gitleaks.toml is missing', async () => {
  const noConfigDir = mkdtempSync(join(tmpdir(), 'raven-gitleaks-noconfig-'))
  try {
    const result = await runSecretsCheck({ cwd: noConfigDir, env: process.env })
    assert.equal(result.status, 'FAIL')
    assert.match(String(result.detail), /missing required gitleaks config/)
  } finally {
    rmSync(noConfigDir, { recursive: true, force: true })
  }
})

test('secrets check scans tracked working-tree files and ignores gitignored artifacts', async () => {
  if (Bun.which('gitleaks') === null || Bun.which('git') === null) return
  const repo = mkdtempSync(join(tmpdir(), 'raven-gitleaks-scope-'))
  try {
    await runCommand({ command: 'git', args: ['init', '-q'], cwd: repo })
    // Define a deterministic custom rule so the fixture triggers reliably without real-key entropy.
    writeFileSync(
      join(repo, '.gitleaks.toml'),
      [
        'title = "test"',
        '[extend]',
        'useDefault = true',
        '[[rules]]',
        'id = "test-fixture-token"',
        'description = "Fixture secret"',
        'regex = \'\'\'TEST_FIXTURE_SECRET_[0-9]{12}\'\'\'',
      ].join('\n') + '\n',
    )
    writeFileSync(join(repo, '.gitignore'), 'lib/\n')
    writeFileSync(join(repo, 'clean.txt'), 'hello world\n')
    mkdirSync(join(repo, 'lib'), { recursive: true })
    // Place a detectable token inside gitignored lib/ — must be ignored.
    const fakeToken = ['TEST_FIXTURE', '_SECRET_', '123456789012'].join('')
    writeFileSync(join(repo, 'lib', 'ignored-secret.txt'), `token=${fakeToken}\n`)

    const cleanResult = await runSecretsCheck({ cwd: repo, env: process.env })
    assert.equal(cleanResult.status, 'PASS', cleanResult.detail)

    // Place the same token in a non-ignored working-tree file — must fail.
    writeFileSync(join(repo, 'leaked.txt'), `token=${fakeToken}\n`)
    const leakResult = await runSecretsCheck({ cwd: repo, env: process.env })
    assert.equal(leakResult.status, 'FAIL', leakResult.detail)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}, 20_000)

test('install-gitleaks resolves pinned Linux assets, verifies SHA-256, and handles absent binaries', async () => {
  const x64 = resolveGitleaksAsset('linux', 'x64')
  assert.equal(x64.archive, `gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz`)
  assert.match(x64.checksum, /^[a-f0-9]{64}$/)
  assert.throws(() => resolveGitleaksAsset('win32', 'x64'), /Linux runners only/)
  assert.throws(() => resolveGitleaksAsset('linux', 'riscv64'), /architecture/)

  const payload = new TextEncoder().encode('fake-gitleaks-tarball')
  const digest = sha256Hex(payload)
  assert.doesNotThrow(() => verifyChecksum(payload, digest, 'test.tar.gz'))
  assert.throws(() => verifyChecksum(payload, '0'.repeat(64), 'test.tar.gz'), /SHA-256 mismatch/)

  const tempRoot = mkdtempSync(join(tmpdir(), 'raven-install-gitleaks-'))
  try {
    // Probing an absent binary must return undefined without throwing ENOENT.
    assert.equal(probeGitleaksVersion(join(tempRoot, 'does-not-exist')), undefined)

    const githubPath = join(tempRoot, 'GITHUB_PATH')
    writeFileSync(githubPath, '')
    let extracted = false
    let failed = false
    try {
      await installGitleaks({
        platform: 'linux',
        arch: 'x64',
        env: { RUNNER_TEMP: tempRoot, GITHUB_PATH: githubPath },
        download: async () => payload,
        extract: () => { extracted = true },
        probe: () => undefined,
      })
    } catch (error) {
      failed = true
      assert.match(error instanceof Error ? error.message : String(error), /SHA-256 mismatch/)
    }
    assert.equal(failed, true)
    assert.equal(extracted, false)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }

  // Happy path when cached binary already matches GITLEAKS_VERSION (zero download).
  const cacheRoot = mkdtempSync(join(tmpdir(), 'raven-install-gitleaks-ok-'))
  try {
    const githubPath = join(cacheRoot, 'GITHUB_PATH')
    writeFileSync(githubPath, '')
    let downloaded = false
    const dest = await installGitleaks({
      platform: 'linux',
      arch: 'arm64',
      env: { RUNNER_TEMP: cacheRoot, GITHUB_PATH: githubPath },
      download: async () => {
        downloaded = true
        return new Uint8Array()
      },
      probe: () => GITLEAKS_VERSION,
    })
    assert.equal(downloaded, false)
    assert.equal(readFileSync(githubPath, 'utf8').trim(), dest)
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true })
  }
})
