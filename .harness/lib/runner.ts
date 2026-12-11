import { performance } from 'node:perf_hooks'

import { outputLines, runCommand, type CommandResult } from './process.js'

export const STATUS = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  SKIP: 'SKIP',
  BOUNDARY: 'BOUNDARY',
} as const)

export type CheckStatus = (typeof STATUS)[keyof typeof STATUS]

export const MAX_OUTPUT_LINES_PER_CHECK = 40
export const MAX_OUTPUT_LINES_TOTAL = 200

export interface CheckContext {
  cwd: string
  env: NodeJS.ProcessEnv
}

export interface CheckOutcome {
  status?: CheckStatus
  detail?: string
  output?: string[]
  ran?: boolean
}

export interface CommandCheck {
  id: string
  title: string
  command: { name: string; args: readonly string[] }
  timeoutMs?: number
  passDetail?: string
  run?: undefined
}

export interface FunctionCheck {
  id: string
  title: string
  run: (context: CheckContext) => CheckOutcome | Promise<CheckOutcome>
  timeoutMs?: number
  passDetail?: undefined
  command?: undefined
}

export type Check = CommandCheck | FunctionCheck

export interface CheckResult {
  id: string
  title: string
  status: CheckStatus
  detail: string
  ms: number
  ran: boolean
  output: string[]
}

export interface RunResult {
  schemaVersion: 1
  ok: boolean
  partial: string[]
  checks: CheckResult[]
  executed: number
  note?: string
}

export interface RunChecksOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  requiredIds?: readonly string[]
}

export interface JsonCheck {
  id: string
  status: CheckStatus
  detail: string
  ms: number
}

export interface JsonResult {
  schema_version: 1
  ok: boolean
  partial: string[]
  checks: JsonCheck[]
}

export interface RenderHumanOptions {
  title?: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function commandOutcome(result: CommandResult, check: Check): CheckOutcome {
  if (result.missing !== undefined) {
    return { status: STATUS.SKIP, detail: `missing executable: ${result.missing}`, output: [], ran: false }
  }
  if (result.launchError !== undefined) {
    return { status: STATUS.FAIL, detail: result.launchError, output: [], ran: false }
  }
  if (result.spawnError !== undefined) {
    return { status: STATUS.FAIL, detail: `spawn failed: ${messageOf(result.spawnError)}`, output: [], ran: true }
  }
  if (result.timedOut) {
    return { status: STATUS.FAIL, detail: `timed out after ${check.timeoutMs ?? 300_000}ms`, output: outputLines(result), ran: true }
  }
  if (result.code === 0) {
    return { status: STATUS.PASS, detail: check.passDetail ?? 'exit 0', output: [], ran: true }
  }
  return { status: STATUS.FAIL, detail: `exit ${String(result.code)}`, output: outputLines(result), ran: true }
}

function tailLines(lines: readonly string[], budget: number): string[] {
  if (lines.length <= budget) return [...lines]
  const retained = Math.max(0, budget - 1)
  const omitted = lines.length - retained
  return [`... (${omitted} earlier lines, output truncated)`, ...lines.slice(-retained)]
}

export async function runChecks(
  checks: readonly Check[],
  options: RunChecksOptions,
): Promise<RunResult> {
  const { cwd, env = process.env, requiredIds } = options
  if (cwd === '') throw new Error('runChecks requires a cwd')
  const required = requiredIds === undefined ? new Set(checks.map((check) => check.id)) : new Set(requiredIds)

  const results: CheckResult[] = []
  for (const check of checks) {
    const started = performance.now()
    let outcome: CheckOutcome
    try {
      if (typeof check.run === 'function') {
        outcome = await check.run({ cwd, env })
      } else {
        outcome = commandOutcome(await runCommand({
          command: check.command.name,
          args: check.command.args,
          cwd,
          env,
          timeoutMs: check.timeoutMs ?? 300_000,
        }), check)
      }
    } catch (error) {
      outcome = { status: STATUS.FAIL, detail: messageOf(error), output: [], ran: true }
    }

    const ms = Math.max(0, Math.round(performance.now() - started))
    let status: CheckStatus = outcome.status ?? STATUS.FAIL
    let detail = typeof outcome.detail === 'string' && outcome.detail !== '' ? outcome.detail : 'no detail'
    const ran = outcome.ran ?? (status !== STATUS.SKIP && status !== STATUS.BOUNDARY)

    if (required.has(check.id) && status !== STATUS.PASS && status !== STATUS.FAIL) {
      status = STATUS.FAIL
      detail = `${detail} (required)`
    }

    results.push({
      id: check.id,
      title: check.title,
      status,
      detail,
      ms,
      ran,
      output: outcome.output ?? [],
    })
  }

  const executed = results.filter((result) => result.ran).length
  const failed = results.some((result) => result.status === STATUS.FAIL)
  const partial = results
    .filter((result) => result.status === STATUS.SKIP || result.status === STATUS.BOUNDARY)
    .map((result) => result.id)
  const ok = executed > 0 && !failed

  let note: string | undefined
  if (checks.length === 0) note = 'no checks are registered'
  else if (executed === 0) note = 'no check executed'

  return {
    schemaVersion: 1,
    ok,
    partial,
    checks: results,
    executed,
    ...(note === undefined ? {} : { note }),
  }
}

export function exitCode(result: RunResult): 0 | 1 {
  return result.ok ? 0 : 1
}

export function renderJson(result: RunResult): JsonResult {
  return {
    schema_version: 1,
    ok: result.ok,
    partial: [...result.partial],
    checks: result.checks.map((check) => ({
      id: check.id,
      status: check.status,
      detail: check.detail,
      ms: check.ms,
    })),
  }
}

export function verdictLine(result: RunResult): string {
  if (!result.ok) return 'GATE: FAIL'
  if (result.partial.length > 0) return `GATE: PASS (partial: ${result.partial.join(', ')})`
  return 'GATE: PASS'
}

export function renderHuman(result: RunResult, options: RenderHumanOptions = {}): string {
  const title = options.title ?? 'harness'
  const lines = [`== ${title}`]

  if (result.checks.length === 0) {
    lines.push('FAIL  no checks registered (empty registry) [0.0s]')
  }

  let remainingOutput = MAX_OUTPUT_LINES_TOTAL
  for (const check of result.checks) {
    const detail = check.detail === '' ? '' : ` (${check.detail})`
    lines.push(`${check.status.padEnd(5)} ${check.title}${detail} [${(check.ms / 1000).toFixed(1)}s]`)
    if (check.status !== STATUS.FAIL || check.output.length === 0) continue

    if (remainingOutput <= 0) {
      lines.push('  ... (further failure output truncated)')
      continue
    }
    const budget = Math.min(MAX_OUTPUT_LINES_PER_CHECK, remainingOutput)
    const shown = tailLines(check.output, budget)
    for (const line of shown) lines.push(`  ${line}`)
    remainingOutput -= shown.length
  }

  lines.push('')
  lines.push('Timing (slowest first):')
  const slowest = [...result.checks].sort((left, right) => right.ms - left.ms)
  for (const check of slowest) lines.push(`  ${(check.ms / 1000).toFixed(1)}s  ${check.id}`)

  if (slowest.length === 0) lines.push('  0.0s  (none)')

  const passed = result.checks.filter((check) => check.status === STATUS.PASS).length
  const failed = result.checks.filter((check) => check.status === STATUS.FAIL).length
  const skipped = result.checks.length - passed - failed
  lines.push(`${passed} passed, ${failed} failed, ${skipped} skipped`)
  if (result.note !== undefined) lines.push(`NOTE: ${result.note}`)
  lines.push(verdictLine(result))

  return `${lines.join('\n')}\n`
}
