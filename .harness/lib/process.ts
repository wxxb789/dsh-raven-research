import { closeSync, mkdtempSync, openSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_CAPTURE_BYTES = 1_000_000
const CMD_METACHARACTER = /["&|<>^%!\r\n]/
const isWin = process.platform === 'win32'

export interface RunCommandOptions {
  command: string
  args: readonly string[]
  cwd: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

export interface CommandResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  missing?: string
  launchError?: string
  spawnError?: Error
}

export function canonicalPath(target: string): string {
  try { return realpathSync.native(target) } catch { return target }
}

export function resolveRepoRootFromHarnessEntry(moduleUrl: string): string {
  return canonicalPath(dirname(dirname(fileURLToPath(moduleUrl))))
}

export function envValue(env: NodeJS.ProcessEnv | null | undefined, name: string): string | undefined {
  if (!env) return undefined
  if (!isWin) return env[name]
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : env[key]
}

const unquote = (entry: string): string => entry.trim().replace(/^(["'])(.*)\1$/, '$2')
const isFile = (candidate: string): boolean => { try { return statSync(candidate).isFile() } catch { return false } }

export function resolveExecutable(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv | null | undefined = process.env,
): string | undefined {
  const dirs = [join(cwd, 'node_modules', '.bin'), ...(envValue(env, 'PATH') ?? '').split(delimiter).map(unquote).filter(Boolean)]
  if (!isWin) {
    const found = Bun.which(command, { cwd, PATH: dirs.join(delimiter) })
    return found === null ? undefined : canonicalPath(found)
  }
  const hasPath = isAbsolute(command) || command.includes('/') || command.includes('\\')
  const exts = extname(command) !== ''
      ? ['']
      : (envValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  for (const dir of hasPath ? [''] : dirs) {
    for (const ext of exts) {
      const candidate = dir === '' ? `${command}${ext}` : join(dir, `${command}${ext}`)
      if (isFile(candidate)) return canonicalPath(candidate)
    }
  }
  return undefined
}

async function waitExited(proc: Bun.Subprocess, ms: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => resolve(true), ms)
  return Promise.race([proc.exited.then(() => false), promise]).finally(() => clearTimeout(timer))
}

async function killTree(proc: Bun.Subprocess): Promise<void> {
  if (isWin) {
    const killer = Bun.which('taskkill')
    if (killer !== null) { try { Bun.spawnSync([killer, '/PID', String(proc.pid), '/T', '/F'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true }) } catch { /* best effort */ } }
    try { proc.kill() } catch { /* already gone */ }
    await waitExited(proc, 5_000)
    return
  }
  try { process.kill(-proc.pid, 'SIGTERM') } catch { try { proc.kill('SIGTERM') } catch { /* gone */ } }
  if (!(await waitExited(proc, 2_000))) return
  try { process.kill(-proc.pid, 'SIGKILL') } catch { try { proc.kill('SIGKILL') } catch { /* gone */ } }
  await waitExited(proc, 3_000)
}

async function readCaptured(path: string): Promise<string> {
  try { return (await Bun.file(path).slice(0, MAX_CAPTURE_BYTES).text()).replaceAll('\r\n', '\n') } catch { return '' }
}

export async function runCommand({ command, args, cwd, timeoutMs = 300_000, env = process.env }: RunCommandOptions): Promise<CommandResult> {
  const base = { code: null as number | null, stdout: '', stderr: '', timedOut: false }
  const executable = resolveExecutable(command, cwd, env)
  if (executable === undefined) return { ...base, missing: command }

  if (isWin && /\.(cmd|bat)$/i.test(executable)) {
    const bad = [executable, ...args].find((token) => CMD_METACHARACTER.test(token))
    if (bad !== undefined) return { ...base, launchError: `refusing to run .cmd/.bat with shell metacharacters: ${JSON.stringify(bad)}` }
  }

  const captureDir = mkdtempSync(join(tmpdir(), 'raven-harness-proc-'))
  const stdoutPath = join(captureDir, 'stdout.log')
  const stderrPath = join(captureDir, 'stderr.log')
  try {
    let proc: Bun.Subprocess
    const stdoutFd = openSync(stdoutPath, 'w')
    const stderrFd = openSync(stderrPath, 'w')
    try {
      proc = Bun.spawn([executable, ...args], {
        cwd, env, stdin: 'ignore', stdout: stdoutFd, stderr: stderrFd,
        windowsHide: true, detached: !isWin,
      })
    } catch (error) {
      return { ...base, spawnError: error instanceof Error ? error : new Error(String(error)) }
    } finally {
      closeSync(stdoutFd)
      closeSync(stderrFd)
    }
    const timedOut = await waitExited(proc, timeoutMs)
    if (timedOut) await killTree(proc)
    const [stdout, stderr] = await Promise.all([readCaptured(stdoutPath), readCaptured(stderrPath)])
    return { code: timedOut ? null : proc.exitCode, stdout, stderr, timedOut }
  } finally {
    rmSync(captureDir, { recursive: true, force: true })
  }
}

export function outputLines(result: CommandResult): string[] {
  const combined = [result.stdout, result.stderr].filter((value) => value.trim() !== '').join('\n').trim()
  return combined === '' ? [] : combined.split('\n')
}
