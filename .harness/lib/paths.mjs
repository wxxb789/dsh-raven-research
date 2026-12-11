import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export function canonicalPath(target) {
  try {
    return realpathSync.native(target)
  } catch {
    return target
  }
}

// The runner lives at <root>/.harness/check.mjs, so the root is two directories up
// from the file itself. Resolving from import.meta.url keeps the gate independent of cwd.
export function resolveRepoRootFromHarnessEntry(moduleUrl) {
  const entryDir = dirname(fileURLToPath(moduleUrl))
  return canonicalPath(dirname(entryDir))
}

export function envValue(env, name) {
  if (env === undefined || env === null) return undefined
  if (process.platform !== 'win32') return env[name]
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : env[key]
}

function unquotePathEntry(entry) {
  const trimmed = entry.trim()
  if (trimmed.length < 2) return trimmed
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function isExecutableFile(candidate) {
  try {
    if (!statSync(candidate).isFile()) return false
    accessSync(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

// Windows resolves console shims through PATHEXT; a naive `name + ".exe"` misses
// pnpm.cmd installations. Never probe a bare extensionless file there: a POSIX shim
// in an earlier PATH entry would win and CreateProcess cannot execute it.
export function resolveExecutable(command, cwd, env = process.env) {
  const windows = process.platform === 'win32'
  const explicitExtension = extname(command) !== ''
  const extensions = windows
    ? (explicitExtension
        ? ['']
        : (envValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean))
    : ['']

  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    for (const extension of extensions) {
      const candidate = `${command}${extension}`
      if (isExecutableFile(candidate)) return canonicalPath(candidate)
    }
    return undefined
  }

  const searchDirs = [join(cwd, 'node_modules', '.bin')]
  for (const entry of (envValue(env, 'PATH') ?? '').split(delimiter)) {
    const dir = unquotePathEntry(entry)
    if (dir !== '') searchDirs.push(dir)
  }

  for (const dir of searchDirs) {
    for (const extension of extensions) {
      const candidate = join(dir, `${command}${extension}`)
      if (isExecutableFile(candidate)) return canonicalPath(candidate)
    }
  }

  return undefined
}
