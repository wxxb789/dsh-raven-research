import { outputLines, runCommand } from '../lib/process.js'
import type { CheckContext, CheckOutcome } from '../lib/runner.js'

export interface EolRecord {
  index: string
  worktree: string
  attr: string
  path: string
}

// `git ls-files --eol -z` emits records like:
//   i/lf    w/lf    attr/                  \tpath\0
// Deleted-from-worktree tracked files have an empty worktree field (`w/      `).
export function parseEolRecords(stdout: string): EolRecord[] {
  return stdout
    .split('\0')
    .filter((record) => record !== '')
    .map((record) => {
      const match = /^i\/(\S+)\s+w\/(\S*)\s+attr\/(\S*)\s+(.*)$/s.exec(record)
      if (match === null) {
        throw new Error(`unparseable git ls-files --eol record: ${JSON.stringify(record.slice(0, 120))}`)
      }
      const [, index, worktree, attr, path] = match
      if (index === undefined || worktree === undefined || attr === undefined || path === undefined) {
        throw new Error(`unparseable git ls-files --eol record: ${JSON.stringify(record.slice(0, 120))}`)
      }
      return { index, worktree, attr, path }
    })
}

export function findEolViolations(stdout: string): EolRecord[] {
  return parseEolRecords(stdout).filter((record) => (
    record.index === 'crlf' || record.index === 'mixed'
  ))
}

export async function runEolCheck({ cwd, env }: CheckContext): Promise<CheckOutcome> {
  const result = await runCommand({
    command: 'git',
    args: ['ls-files', '--eol', '-z'],
    cwd,
    env,
    timeoutMs: 120_000,
  })

  if (result.missing !== undefined) {
    return { status: 'SKIP', detail: `missing executable: ${result.missing}`, output: [], ran: false }
  }
  if (result.launchError !== undefined) {
    return { status: 'FAIL', detail: result.launchError, output: [], ran: false }
  }
  if (result.spawnError !== undefined) {
    return { status: 'FAIL', detail: `git ls-files failed to start: ${result.spawnError.message}`, output: [], ran: false }
  }
  if (result.timedOut) {
    return { status: 'FAIL', detail: 'git ls-files --eol timed out', output: outputLines(result), ran: true }
  }
  if (result.code !== 0) {
    return { status: 'FAIL', detail: `git ls-files --eol failed (exit ${String(result.code)})`, output: outputLines(result), ran: true }
  }

  let records: EolRecord[]
  try {
    records = parseEolRecords(result.stdout)
  } catch (error) {
    return { status: 'FAIL', detail: error instanceof Error ? error.message : String(error), output: outputLines(result), ran: true }
  }
  if (records.length === 0) {
    return { status: 'FAIL', detail: 'git ls-files reported no tracked files', output: [], ran: true }
  }

  const violations = records.filter((record) => (
    record.index === 'crlf' || record.index === 'mixed'
  ))
  if (violations.length > 0) {
    return {
      status: 'FAIL',
      detail: `${violations.length} tracked files have a CRLF or mixed index EOL`,
      output: violations.map((violation) => `${violation.path}: i/${violation.index}`),
      ran: true,
    }
  }

  return {
    status: 'PASS',
    detail: `${records.length} tracked files checked; zero CRLF or mixed index EOL`,
    output: [],
    ran: true,
  }
}
