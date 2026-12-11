import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { outputLines, runCommand } from '../lib/process.mjs'

const BROAD_ENTRIES = new Set(['', '.', '..', '*', '**', '**/*', '*/*'])

export function normalizeAllowlistEntry(entry) {
  let normalized = entry.trim().replaceAll('\\', '/')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  return normalized.replace(/\/+$/, '')
}

function isHarnessPath(path) {
  return path.split('/').includes('.harness')
}

export function assertPackagingAllowlist(manifest) {
  if (!Array.isArray(manifest?.files) || manifest.files.length === 0) {
    throw new Error('package.json "files" must be a non-empty publication allowlist')
  }

  const normalized = []
  for (const raw of manifest.files) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new Error('package.json "files" contains an empty or non-string entry')
    }
    if (raw.trim().startsWith('!')) {
      throw new Error(`package.json "files" contains a negation entry: ${raw}`)
    }
    const entry = normalizeAllowlistEntry(raw)
    if (BROAD_ENTRIES.has(entry) || entry.startsWith('/') || entry.includes('..')) {
      throw new Error(`package.json "files" contains a broad or escaping entry: ${raw}`)
    }
    if (isHarnessPath(entry)) {
      throw new Error(`package.json "files" publishes harness sources: ${raw}`)
    }
    normalized.push(entry)
  }

  if (!normalized.includes('lib')) {
    throw new Error('package.json "files" must include the built "lib" directory')
  }
}

function tryParseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

function normalizePackPayload(parsed) {
  const entries = Array.isArray(parsed) ? parsed : [parsed]
  if (entries.length === 0) throw new Error('pnpm pack --json returned an empty array')
  for (const entry of entries) {
    if (!Array.isArray(entry?.files)) throw new Error('pnpm pack --json result has no files array')
  }
  return {
    files: entries.flatMap((entry) => entry.files),
    packages: entries.length,
  }
}

export function parsePackJson(stdout) {
  const direct = tryParseJson(stdout.trim())
  if (direct.ok) return normalizePackPayload(direct.value)

  const lines = stdout.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const first = lines[index].trimStart()
    if (!first.startsWith('{') && !first.startsWith('[')) continue
    const parsed = tryParseJson(lines.slice(index).join('\n').trim())
    if (parsed.ok) return normalizePackPayload(parsed.value)
  }

  throw new Error('pnpm pack --json produced no parseable JSON value')
}

export function harnessEntries(files) {
  return files
    .map((file) => file?.path)
    .filter((path) => typeof path === 'string')
    .map((path) => normalizeAllowlistEntry(path))
    .filter((path) => isHarnessPath(path))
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
  if (result.launchError !== undefined) {
    return { status: 'FAIL', detail: result.launchError, output: [], ran: false }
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
    detail: `${packed.files.length} packed files in ${packed.packages} package(s); none under .harness/`,
    output: [],
    ran: true,
  }
}
