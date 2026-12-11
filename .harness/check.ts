#!/usr/bin/env bun
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { checks, groups, isGroupName, requiredCheckIds, type GroupName } from './checks/registry.js'
import { resolveRepoRootFromHarnessEntry } from './lib/process.js'
import { exitCode, renderHuman, renderJson, runChecks } from './lib/runner.js'

interface Options {
  list: boolean
  json: boolean
  group: GroupName | null
}

type ParseResult = { options: Options } | { error: string }

function usage(): string {
  return [
    'Usage: bun run .harness/check.ts [--list] [--json] [--group <name>]',
    `Groups: ${Object.keys(groups).join(', ')}`,
    'Checks always run at the repository root, whatever the current directory is.',
  ].join('\n')
}

function parseArgs(argv: readonly string[]): ParseResult {
  const options: Options = { list: false, json: false, group: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    if (arg === '--list') {
      options.list = true
      continue
    }
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--') {
      continue
    }
    if (arg === '--group') {
      if (options.group !== null) return { error: 'duplicate --group argument' }
      const group = argv[index + 1]
      if (group === undefined || group.startsWith('--')) {
        return { error: '--group requires a group name' }
      }
      if (!isGroupName(group)) {
        return { error: `unknown group: ${group}` }
      }
      options.group = group
      index += 1
      continue
    }
    return { error: `unknown argument: ${arg}` }
  }
  if (options.list && options.json) return { error: '--list and --json are mutually exclusive' }
  if (options.list && options.group !== null) return { error: '--list cannot be combined with --group' }
  return { options }
}

export function isDirectRun(entry: string | undefined = process.argv[1], moduleUrl: string = import.meta.url): boolean {
  if (typeof entry !== 'string' || entry === '') return false
  try {
    return realpathSync.native(entry) === realpathSync.native(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}

function describeGroups(id: string): string {
  return Object.entries(groups)
    .filter(([, ids]) => ids.includes(id))
    .map(([name]) => name)
    .join(', ')
}

function listChecks(root: string): string {
  const lines = [
    'dsh-raven-research harness',
    `root: ${root}`,
    `groups: ${Object.keys(groups).join(', ')}`,
    'checks:',
  ]
  for (const check of checks) {
    lines.push(`  ${check.id.padEnd(18)} [${describeGroups(check.id)}]  ${check.title}`)
  }
  return `${lines.join('\n')}\n`
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const parsed = parseArgs(argv)
  if ('error' in parsed) {
    process.stderr.write(`error: ${parsed.error}\n\n${usage()}\n`)
    return 2
  }

  const root = resolveRepoRootFromHarnessEntry(import.meta.url)
  const { list, json, group } = parsed.options

  if (list) {
    process.stdout.write(listChecks(root))
    return 0
  }

  const selected = group === null
    ? [...checks]
    : checks.filter((check) => groups[group].includes(check.id))
  if (selected.length === 0) {
    process.stderr.write(`error: group "${group ?? ''}" selects no checks\n\n${usage()}\n`)
    return 2
  }

  const result = await runChecks(selected, {
    cwd: root,
    env,
    requiredIds: requiredCheckIds(selected, env),
  })
  process.stdout.write(json
    ? `${JSON.stringify(renderJson(result))}\n`
    : renderHuman(result, { title: 'dsh-raven-research harness' }))
  return exitCode(result)
}

if (isDirectRun()) {
  try {
    process.exitCode = await main()
  } catch (error) {
    const message = error instanceof Error ? error.stack ?? error.message : String(error)
    process.stderr.write(`HARNESS ERROR: ${message}\n`)
    process.exitCode = 2
  }
}
