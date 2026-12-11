import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'

import {
  assertPackagingAllowlist,
  harnessEntries,
  parsePackJson,
  type PackageManifest,
} from '../checks/packaging.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as PackageManifest

test('the real package.json files allowlist passes', () => {
  assertPackagingAllowlist(manifest)
  assert.ok(Array.isArray(manifest.files) && manifest.files.includes('lib'))
})

test('a .harness entry in the allowlist fails closed', () => {
  assert.throws(
    () => assertPackagingAllowlist({ files: ['lib', '.harness'] }),
    /publishes harness sources/,
  )
  assert.throws(
    () => assertPackagingAllowlist({ files: ['lib', '.harness/check.ts'] }),
    /publishes harness sources/,
  )
  assert.throws(
    () => assertPackagingAllowlist({ files: ['lib', './.harness/'] }),
    /publishes harness sources/,
  )
  assert.throws(
    () => assertPackagingAllowlist({ files: ['lib', '.harness\\check.ts'] }),
    /publishes harness sources/,
  )
  assert.throws(
    () => assertPackagingAllowlist({ files: ['lib', 'lib/.harness/leak.ts'] }),
    /publishes harness sources/,
  )
})

test('a broad allowlist entry fails closed', () => {
  assert.throws(() => assertPackagingAllowlist({ files: ['**'] }), /broad or escaping/)
  assert.throws(() => assertPackagingAllowlist({ files: ['**/*'] }), /broad or escaping/)
  assert.throws(() => assertPackagingAllowlist({ files: ['lib', '!scripts'] }), /negation entry/)
  assert.throws(() => assertPackagingAllowlist({ files: ['lib', '../outside'] }), /broad or escaping/)
})

test('allowlist normalization accepts ./ and trailing slashes for lib', () => {
  assert.doesNotThrow(() => assertPackagingAllowlist({ files: ['./lib/'] }))
})

test('a missing or empty allowlist fails closed', () => {
  assert.throws(() => assertPackagingAllowlist({}), /non-empty publication allowlist/)
  assert.throws(() => assertPackagingAllowlist({ files: [] }), /non-empty publication allowlist/)
})

test('pnpm pack JSON is parsed from real lifecycle noise', () => {
  const payload = {
    name: 'dsh-raven-research',
    version: '0.1.0',
    files: [{ path: 'lib/index.js' }, { path: 'LICENSE' }],
  }
  const stdout = `ℹ tsdown build output\n✔ build complete\n\n${JSON.stringify(payload, null, 2)}\n`
  const parsed = parsePackJson(stdout)
  assert.equal(parsed.packages, 1)
  assert.deepEqual(parsed.files.map((file) => file.path), ['lib/index.js', 'LICENSE'])
})

test('pnpm pack JSON accepts an array and compact output after lifecycle noise', () => {
  const arrayPayload = [
    { files: [{ path: 'lib/a.js' }] },
    { files: [{ path: 'lib/b.js' }, { path: 'LICENSE' }] },
  ]
  const parsedArray = parsePackJson(`noise\n${JSON.stringify(arrayPayload, null, 2)}\n`)
  assert.equal(parsedArray.packages, 2)
  assert.deepEqual(parsedArray.files.map((file) => file.path), ['lib/a.js', 'lib/b.js', 'LICENSE'])

  const parsedCompact = parsePackJson(`noise\n${JSON.stringify({ files: [{ path: 'lib/index.js' }] })}`)
  assert.equal(parsedCompact.packages, 1)
  assert.deepEqual(parsedCompact.files.map((file) => file.path), ['lib/index.js'])
})

test('pnpm pack JSON parser rejects missing or invalid output', () => {
  assert.throws(() => parsePackJson('no json here'), /no parseable JSON value/)
  assert.throws(() => parsePackJson('{\n  "files": "nope"\n}'), /no files array/)
})

test('only paths under the literal .harness/ directory are leaks', () => {
  const leaked = harnessEntries([
    { path: 'lib/index.js' },
    { path: '.harness/check.ts' },
    { path: '.harness' },
    { path: './.harness/check.ts' },
    { path: '.harness\\check.ts' },
    { path: 'package/.harness/leak.ts' },
    { path: '.harness-under-test/fixture.txt' },
    { path: 'lib/.harness.js' },
  ])
  assert.deepEqual(leaked, [
    '.harness/check.ts',
    '.harness',
    '.harness/check.ts',
    '.harness/check.ts',
    'package/.harness/leak.ts',
  ])
})
