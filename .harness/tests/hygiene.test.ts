import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'

import { runLockfileHygieneCheck, runSecretsCheck, scanLockfileContent } from '../checks/hygiene.js'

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
