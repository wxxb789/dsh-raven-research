import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { envValue, outputLines, resolveExecutable, runCommand } from '../lib/process.js'
import type { CheckContext, CheckOutcome } from '../lib/runner.js'

const LOCKFILE_CANDIDATES = ['pnpm-lock.yaml', 'bun.lock'] as const

const FORBIDDEN_LOCKFILE_PATTERNS: readonly { label: string; pattern: RegExp }[] = [
  { label: 'corporate mirror (visualstudio.com)', pattern: /visualstudio\.com/i },
  { label: 'corporate mirror (pkgs.dev.azure.com)', pattern: /pkgs\.dev\.azure\.com/i },
  { label: 'corporate mirror (dev.azure.com)', pattern: /(?:^|[^.\w])dev\.azure\.com/i },
  { label: 'corporate mirror (packagefeedproxy)', pattern: /packagefeedproxy/i },
  { label: 'sha1- integrity hash', pattern: /\bsha1-[A-Za-z0-9+/=]+/ },
]

export interface LockfileViolation {
  file: string
  line: number
  label: string
}

export function scanLockfileContent(file: string, content: string): LockfileViolation[] {
  const violations: LockfileViolation[] = []
  const lines = content.replaceAll('\r\n', '\n').split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    for (const rule of FORBIDDEN_LOCKFILE_PATTERNS) {
      if (rule.pattern.test(line)) {
        violations.push({ file, line: index + 1, label: rule.label })
      }
    }
  }
  return violations
}

export function runLockfileHygieneCheck({ cwd }: CheckContext): CheckOutcome {
  const found = LOCKFILE_CANDIDATES.filter((name) => existsSync(join(cwd, name)))
  if (found.length === 0) {
    return { status: 'FAIL', detail: 'no committed lockfile found (expected pnpm-lock.yaml or bun.lock)', output: [], ran: true }
  }

  const violations: LockfileViolation[] = []
  for (const file of found) {
    const content = readFileSync(join(cwd, file), 'utf8')
    violations.push(...scanLockfileContent(file, content))
  }

  if (violations.length > 0) {
    return {
      status: 'FAIL',
      detail: `${violations.length} lockfile hygiene violation(s) in ${found.join(', ')}`,
      output: violations.map((v) => `${v.file}:${v.line}: ${v.label}`),
      ran: true,
    }
  }

  return {
    status: 'PASS',
    detail: `${found.join(', ')} clean (zero corporate mirrors or sha1- entries)`,
    output: [],
    ran: true,
  }
}

export function isCiEnvironment(env: NodeJS.ProcessEnv | undefined): boolean {
  const value = envValue(env, 'CI')?.trim().toLowerCase()
  return value === 'true' || value === '1'
}

export async function listWorkingTreeFiles(
  cwd: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<{ ok: true; files: string[] } | { ok: false; outcome: CheckOutcome }> {
  const listed = await runCommand({
    command: 'git',
    args: ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    cwd,
    ...(env === undefined ? {} : { env }),
    timeoutMs: 60_000,
  })
  if (listed.missing !== undefined) {
    return { ok: false, outcome: { status: 'FAIL', detail: `missing executable: ${listed.missing}`, output: [], ran: false } }
  }
  if (listed.launchError !== undefined) {
    return { ok: false, outcome: { status: 'FAIL', detail: listed.launchError, output: [], ran: false } }
  }
  if (listed.spawnError !== undefined) {
    return { ok: false, outcome: { status: 'FAIL', detail: `git ls-files failed to start: ${listed.spawnError.message}`, output: [], ran: false } }
  }
  if (listed.timedOut) {
    return { ok: false, outcome: { status: 'FAIL', detail: 'git ls-files timed out', output: outputLines(listed), ran: true } }
  }
  if (listed.code !== 0) {
    return { ok: false, outcome: { status: 'FAIL', detail: `git ls-files failed (exit ${String(listed.code)})`, output: outputLines(listed), ran: true } }
  }
  const files = listed.stdout.split('\0').filter((entry) => entry !== '')
  if (files.length === 0) {
    return { ok: false, outcome: { status: 'FAIL', detail: 'git ls-files reported no working-tree files to scan', output: [], ran: true } }
  }
  return { ok: true, files }
}

function stageWorkingTreeFiles(cwd: string, files: readonly string[], stageDir: string): number {
  let staged = 0
  for (const relativePath of files) {
    const sourcePath = join(cwd, relativePath)
    let stat
    try {
      stat = lstatSync(sourcePath)
    } catch {
      // Pending deletion in working tree; skip.
      continue
    }
    if (!stat.isFile()) continue
    const destinationPath = join(stageDir, relativePath)
    mkdirSync(dirname(destinationPath), { recursive: true })
    cpSync(sourcePath, destinationPath, { force: true })
    staged += 1
  }
  return staged
}

export async function runSecretsCheck({ cwd, env }: CheckContext): Promise<CheckOutcome> {
  const configPath = join(cwd, '.gitleaks.toml')
  if (!existsSync(configPath)) {
    return {
      status: 'FAIL',
      detail: 'missing required gitleaks config: .gitleaks.toml',
      output: [],
      ran: true,
    }
  }

  const gitleaksPath = resolveExecutable('gitleaks', cwd, env)
  if (gitleaksPath === undefined) {
    const missingDetail = 'missing executable: gitleaks'
    return isCiEnvironment(env)
      ? { status: 'FAIL', detail: `${missingDetail} (required in CI)`, output: [], ran: false }
      : { status: 'SKIP', detail: `${missingDetail} (install gitleaks to run locally)`, output: [], ran: false }
  }

  const listed = await listWorkingTreeFiles(cwd, env)
  if (!listed.ok) return listed.outcome

  let stageDir: string | undefined
  try {
    stageDir = mkdtempSync(join(tmpdir(), 'raven-gitleaks-stage-'))
    const stagedCount = stageWorkingTreeFiles(cwd, listed.files, stageDir)
    if (stagedCount === 0) {
      return { status: 'FAIL', detail: 'no existing working-tree files staged for gitleaks scan', output: [], ran: true }
    }

    const result = await runCommand({
      command: gitleaksPath,
      args: ['dir', stageDir, '--no-banner', '--redact', '--config', configPath],
      cwd,
      env,
      timeoutMs: 120_000,
    })

    if (result.missing !== undefined) {
      const missingDetail = 'missing executable: gitleaks'
      return isCiEnvironment(env)
        ? { status: 'FAIL', detail: `${missingDetail} (required in CI)`, output: [], ran: false }
        : { status: 'SKIP', detail: `${missingDetail} (install gitleaks to run locally)`, output: [], ran: false }
    }
    if (result.launchError !== undefined) {
      return { status: 'FAIL', detail: result.launchError, output: [], ran: false }
    }
    if (result.spawnError !== undefined) {
      return { status: 'FAIL', detail: `gitleaks failed to start: ${result.spawnError.message}`, output: [], ran: false }
    }
    if (result.timedOut) {
      return { status: 'FAIL', detail: 'gitleaks timed out', output: outputLines(result), ran: true }
    }
    if (result.code !== 0) {
      return {
        status: 'FAIL',
        detail: `gitleaks reported secrets or error (exit ${String(result.code)})`,
        output: outputLines(result),
        ran: true,
      }
    }

    return { status: 'PASS', detail: `gitleaks clean (${stagedCount} working-tree files scanned)`, output: [], ran: true }
  } finally {
    if (stageDir !== undefined) rmSync(stageDir, { recursive: true, force: true })
  }
}
