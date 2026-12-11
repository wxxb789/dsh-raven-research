import { closeSync, mkdtempSync, openSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_CAPTURE_BYTES = 1_000_000
const CMD_METACHARACTER = /["&|<>^%!\r\n]/
const CMD_NEEDS_QUOTING = /[\s,;=]/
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

export interface LaunchSpec {
  argv: string[]
  windowsVerbatimArguments: boolean
}

export function quoteForCmd(value: string): string {
  return value === '' || CMD_NEEDS_QUOTING.test(value) ? `"${value}"` : value
}

export function buildLaunchSpec(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv | null | undefined = process.env,
  platform: NodeJS.Platform = process.platform,
): LaunchSpec {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(executable)) {
    return { argv: [executable, ...args], windowsVerbatimArguments: false }
  }
  const tokens = [executable, ...args]
  const bad = tokens.find((token) => CMD_METACHARACTER.test(token))
  if (bad !== undefined) {
    throw new Error(`refusing to run .cmd/.bat with shell metacharacters: ${JSON.stringify(bad)}`)
  }
  const comSpec = envValue(env, 'ComSpec') ?? 'cmd.exe'
  const commandLine = tokens.map(quoteForCmd).join(' ')
  return {
    argv: [comSpec, '/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true,
  }
}

async function waitExited(proc: Bun.Subprocess, ms: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => resolve(true), ms)
  return Promise.race([proc.exited.then(() => false), promise]).finally(() => clearTimeout(timer))
}

function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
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
  await waitExited(proc, 2_000)
  if (!processGroupAlive(proc.pid)) return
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

  let spec: LaunchSpec
  try {
    spec = buildLaunchSpec(executable, args, env)
  } catch (error) {
    return { ...base, launchError: error instanceof Error ? error.message : String(error) }
  }

  let captureDir: string | undefined
  try {
    captureDir = mkdtempSync(join(tmpdir(), 'raven-harness-proc-'))
    const stdoutPath = join(captureDir, 'stdout.log')
    const stderrPath = join(captureDir, 'stderr.log')
    let proc: Bun.Subprocess
    let stdoutFd: number | undefined
    let stderrFd: number | undefined
    try {
      stdoutFd = openSync(stdoutPath, 'w')
      stderrFd = openSync(stderrPath, 'w')
      proc = Bun.spawn(spec.argv, {
        cwd,
        env,
        stdin: 'ignore',
        stdout: stdoutFd,
        stderr: stderrFd,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        detached: !isWin,
      })
    } catch (error) {
      return { ...base, spawnError: error instanceof Error ? error : new Error(String(error)) }
    } finally {
      if (stdoutFd !== undefined) closeSync(stdoutFd)
      if (stderrFd !== undefined) closeSync(stderrFd)
    }
    const timedOut = await waitExited(proc, timeoutMs)
    if (timedOut) await killTree(proc)
    const [stdout, stderr] = await Promise.all([readCaptured(stdoutPath), readCaptured(stderrPath)])
    return { code: timedOut ? null : proc.exitCode, stdout, stderr, timedOut }
  } finally {
    if (captureDir !== undefined) rmSync(captureDir, { recursive: true, force: true })
  }
}

export function outputLines(result: CommandResult): string[] {
  const combined = [result.stdout, result.stderr].filter((value) => value.trim() !== '').join('\n').trim()
  return combined === '' ? [] : combined.split('\n')
}
