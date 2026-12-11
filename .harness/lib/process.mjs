import { spawn } from 'node:child_process'

import { envValue, resolveExecutable } from './paths.mjs'

const MAX_CAPTURE_CHARS = 1_000_000
const CMD_METACHARACTER = /["&|<>^%!\r\n]/

function quoteForCmd(value) {
  return value !== '' && !/\s/.test(value) ? value : `"${value}"`
}

function assertCmdSafe(tokens) {
  for (const token of tokens) {
    if (CMD_METACHARACTER.test(token)) {
      throw new Error(`refusing to run .cmd/.bat with shell metacharacters: ${JSON.stringify(token)}`)
    }
  }
}

// Node cannot CreateProcess a .cmd shim directly. The only shell-free route is an
// explicit cmd.exe argv with verbatim quoting; `shell: true` is never used.
function launchSpec(executable, args, env) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(executable)) {
    return { executable, args, windowsVerbatimArguments: false }
  }
  const tokens = [executable, ...args]
  assertCmdSafe(tokens)
  const commandLine = tokens.map(quoteForCmd).join(' ')
  return {
    executable: envValue(env, 'ComSpec') ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true,
  }
}

function normalizeNewlines(value) {
  return value.replaceAll('\r\n', '\n')
}

function appendBounded(current, chunk) {
  if (current.length >= MAX_CAPTURE_CHARS) return current
  const next = current + chunk
  return next.length > MAX_CAPTURE_CHARS ? next.slice(0, MAX_CAPTURE_CHARS) : next
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null
}

function waitForClose(child, timeoutMs) {
  if (hasExited(child)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener('close', closed)
      resolve(false)
    }, timeoutMs)
    const closed = () => {
      clearTimeout(timer)
      resolve(true)
    }
    child.once('close', closed)
  })
}

async function killTree(child) {
  if (child.pid === undefined || hasExited(child)) return

  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      const timer = setTimeout(() => {
        killer.kill()
        resolve()
      }, 10_000)
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      killer.once('close', done)
      killer.once('error', done)
    })
    return
  }

  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    try { child.kill('SIGTERM') } catch { /* already gone */ }
  }
  if (await waitForClose(child, 2_000)) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
}

export async function runCommand({
  command,
  args,
  cwd,
  timeoutMs = 300_000,
  env = process.env,
}) {
  const executable = resolveExecutable(command, cwd, env)
  if (executable === undefined) return { missing: command }

  let spec
  try {
    spec = launchSpec(executable, args, env)
  } catch (error) {
    return { launchError: error instanceof Error ? error.message : String(error) }
  }
  const child = spawn(spec.executable, spec.args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    // A POSIX process group lets a timed-out check take its grandchildren with it.
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (chunk) => { stdout = appendBounded(stdout, chunk) })
  child.stderr?.on('data', (chunk) => { stderr = appendBounded(stderr, chunk) })

  let timedOut = false
  let settled = false
  let killTimer
  let deadline

  return new Promise((resolve) => {
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      clearTimeout(deadline)
      resolve({
        ...result,
        stdout: normalizeNewlines(stdout),
        stderr: normalizeNewlines(stderr),
        timedOut,
      })
    }

    child.once('error', (error) => finish({ code: null, spawnError: error }))
    child.once('close', (code) => finish({ code }))

    killTimer = setTimeout(() => {
      timedOut = true
      void killTree(child).finally(() => {
        // A grandchild that escaped the tree must not hang the gate forever.
        if (!settled) deadline = setTimeout(() => finish({ code: null }), 5_000)
      })
    }, timeoutMs)
  })
}

export function outputLines(result) {
  const combined = [result.stdout, result.stderr]
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .join('\n')
    .trim()
  return combined === '' ? [] : combined.split('\n')
}
