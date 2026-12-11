#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// SHA-256 values are from the checksums asset attached to this exact release:
// https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1
export const GITLEAKS_VERSION = '8.30.1'

export interface GitleaksReleaseAsset {
  archive: string
  checksum: string
  url: string
}

const LINUX_ASSETS: Readonly<Record<string, { archive: string; checksum: string }>> = Object.freeze({
  x64: {
    archive: `gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz`,
    checksum: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
  },
  arm64: {
    archive: `gitleaks_${GITLEAKS_VERSION}_linux_arm64.tar.gz`,
    checksum: 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080',
  },
})

export function resolveGitleaksAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): GitleaksReleaseAsset {
  if (platform !== 'linux') {
    throw new Error(`Gitleaks CI setup supports Linux runners only (got ${platform})`)
  }
  const entry = LINUX_ASSETS[arch]
  if (entry === undefined) {
    throw new Error(`Gitleaks CI setup does not support runner architecture: ${arch}`)
  }
  return {
    ...entry,
    url: `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${entry.archive}`,
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function verifyChecksum(bytes: Uint8Array, expectedHex: string, label: string): void {
  const actual = sha256Hex(bytes)
  if (actual.toLowerCase() !== expectedHex.toLowerCase()) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expectedHex}, got ${actual}`)
  }
}

export function probeGitleaksVersion(binaryPath: string): string | undefined {
  if (!existsSync(binaryPath)) return undefined
  try {
    const proc = Bun.spawnSync([binaryPath, 'version'], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    })
    if (proc.exitCode !== 0) return undefined
    const version = proc.stdout.toString('utf8').trim()
    return version === '' ? undefined : version
  } catch {
    return undefined
  }
}

export interface InstallGitleaksDeps {
  platform?: NodeJS.Platform
  arch?: string
  env?: NodeJS.ProcessEnv
  download?: (url: string) => Promise<Uint8Array>
  extract?: (archivePath: string, destination: string) => void
  probe?: (binaryPath: string) => string | undefined
}

async function defaultDownload(url: string): Promise<Uint8Array> {
  let lastError: unknown
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { redirect: 'follow' })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} downloading ${url}`)
      }
      return new Uint8Array(await response.arrayBuffer())
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

function defaultExtract(archivePath: string, destination: string): void {
  const tar = Bun.which('tar')
  if (tar === null) throw new Error('missing required tool: tar')
  const proc = Bun.spawnSync([tar, '--extract', '--gzip', '--file', archivePath, '--directory', destination, 'gitleaks'], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
  })
  if (proc.exitCode !== 0) {
    throw new Error(`tar failed (exit ${String(proc.exitCode)}): ${proc.stderr.toString('utf8').trim()}`)
  }
}

export async function installGitleaks(deps: InstallGitleaksDeps = {}): Promise<string> {
  const env = deps.env ?? process.env
  const runnerTemp = env.RUNNER_TEMP?.trim()
  if (runnerTemp === undefined || runnerTemp === '') {
    throw new Error('RUNNER_TEMP is required')
  }
  const githubPath = env.GITHUB_PATH?.trim()
  if (githubPath === undefined || githubPath === '') {
    throw new Error('GITHUB_PATH is required')
  }

  const asset = resolveGitleaksAsset(deps.platform ?? process.platform, deps.arch ?? process.arch)
  const destination = join(runnerTemp, `raven-gitleaks-${GITLEAKS_VERSION}`)
  const binaryPath = join(destination, 'gitleaks')
  mkdirSync(destination, { recursive: true })

  const probe = deps.probe ?? probeGitleaksVersion
  if (probe(binaryPath) !== GITLEAKS_VERSION) {
    const bytes = await (deps.download ?? defaultDownload)(asset.url)
    verifyChecksum(bytes, asset.checksum, asset.archive)
    const archivePath = join(destination, asset.archive)
    await Bun.write(archivePath, bytes)
    ;(deps.extract ?? defaultExtract)(archivePath, destination)
    if ((deps.platform ?? process.platform) !== 'win32') {
      chmodSync(binaryPath, 0o755)
    }
  }

  const installedVersion = probe(binaryPath)
  if (installedVersion !== GITLEAKS_VERSION) {
    throw new Error(`Gitleaks setup produced the wrong version: expected ${GITLEAKS_VERSION}, got ${String(installedVersion)}`)
  }

  appendFileSync(githubPath, `${destination}\n`, 'utf8')
  return destination
}

function isDirectRun(): boolean {
  const entry = process.argv[1]
  if (typeof entry !== 'string' || entry === '') return false
  try {
    return realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectRun()) {
  try {
    await installGitleaks()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${message}\n`)
    process.exitCode = 1
  }
}
