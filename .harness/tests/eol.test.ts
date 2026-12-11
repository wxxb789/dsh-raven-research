import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'

import { findEolViolations, parseEolRecords, runEolCheck } from '../checks/eol.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const CLEAN = [
  'i/lf    w/lf    attr/                  \tsrc/a.ts',
  'i/crlf    w/crlf    attr/                  \tdocs/b.md',
  'i/mixed    w/mixed    attr/                  \tdocs/c.md',
  'i/none    w/none    attr/                  \tassets/logo.png',
].join('\0') + '\0'

test('finds CRLF and mixed index EOL records', () => {
  const records = parseEolRecords(CLEAN)
  assert.equal(records.length, 4)
  assert.deepEqual(
    findEolViolations(CLEAN).map((record) => [record.path, record.index]),
    [['docs/b.md', 'crlf'], ['docs/c.md', 'mixed']],
  )
})

test('tolerates tracked files pending worktree deletion (empty w/ field)', () => {
  const deleted = 'i/lf    w/      attr/                 \t.harness/lib/old.ts\0'
  const records = parseEolRecords(deleted)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.index, 'lf')
  assert.equal(records[0]?.worktree, '')
  assert.equal(records[0]?.path, '.harness/lib/old.ts')
})
test('malformed git ls-files --eol output fails closed', () => {
  assert.throws(() => parseEolRecords('not-an-eol-record\0'), /unparseable/)
})

test('the real repository has zero CRLF or mixed index EOL files', async () => {
  const result = await runEolCheck({ cwd: repoRoot, env: process.env })
  assert.equal(result.status, 'PASS', result.detail)
  assert.match(String(result.detail), /zero CRLF or mixed index EOL/)
})
