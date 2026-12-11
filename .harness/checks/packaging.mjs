import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { outputLines, runCommand } from '../lib/process.mjs'

export function assertPackagingAllowlist(manifest) {
  if (!Array.isArray(manifest?.files) || manifest.files.length === 0) {
    throw new Error('package.json "files" must be a non-empty publication allowlist')
  }

  for (const entry of manifest.files) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error('package.json "files" contains an empty or non-string entry')
    }
    if (entry === '.' || entry === '..' || entry === '*' || entry === '**' || entry.startsWith('!') || entry.startsWith('/') || entry.includes('..')) {
      throw new Error(`package.json "files" contains a broad or escaping entry: ${entry}`)
    }
    if (entry === '.harness' || entry.startsWith('.harness/') || entry.startsWith('.harness\\')) {
      throw new Error(`package.json "files" publishes harness sources: ${entry}`)
    }
  }

  if (!manifest.files.includes('lib')) {
    throw new Error('package.json "files" must include the built "lib" directory')
  }
}

export function parsePackJson(stdout) {
  const marker = '\n{\n'
  const markerIndex = stdout.lastIndexOf(marker)
  const text = markerIndex >= 0 ? stdout.slice(markerIndex + 1) : stdout.trimStart()
  if (!text.startsWith('{')) throw new Error('pnpm pack --json produced no JSON object')

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`pnpm pack --json emitted invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!Array.isArray(parsed?.files)) throw new Error('pnpm pack --json result has no files array')
  return parsed
}

export function harnessEntries(files) {
  return files
    .map((file) => file?.path)
    .filter((path) => typeof path === 'string')
    .filter((path) => path === '.harness' || path.startsWith('.harness/'))
}

export async function runPackaging({ cwd, env }) {
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  assertPackagingAllowlist(manifest)

  const result = await runCommand({
    command: 'pnpm',
    args: ['pack', '--dry-run', '--json'],
    cwd,
    env,
    timeoutMs: 180_000,
  })

  if (result.missing !== undefined) {
    return { status: 'SKIP', detail: `missing executable: ${result.missing}`, output: [], ran: false }
  }
  if (result.timedOut) {
    return { status: 'FAIL', detail: 'pnpm pack --dry-run timed out', output: outputLines(result), ran: true }
  }
  if (result.code !== 0) {
    return { status: 'FAIL', detail: `pnpm pack --dry-run failed (exit ${String(result.code)})`, output: outputLines(result), ran: true }
  }

  let packed
  try {
    packed = parsePackJson(result.stdout)
  } catch (error) {
    return { status: 'FAIL', detail: error instanceof Error ? error.message : String(error), output: outputLines(result), ran: true }
  }

  if (packed.files.length === 0) {
    return { status: 'FAIL', detail: 'pnpm pack reported zero files', output: outputLines(result), ran: true }
  }
  const leaked = harnessEntries(packed.files)
  if (leaked.length > 0) {
    return {
      status: 'FAIL',
      detail: `published tarball includes ${leaked.join(', ')}`,
      output: leaked,
      ran: true,
    }
  }

  return {
    status: 'PASS',
    detail: `${packed.files.length} packed files; none under .harness/`,
    output: [],
    ran: true,
  }
}
