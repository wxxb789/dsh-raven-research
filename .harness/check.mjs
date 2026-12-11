#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { checks, groups } from './checks/registry.mjs'
import { resolveRepoRootFromHarnessEntry } from './lib/paths.mjs'
import { exitCode, renderHuman, renderJson, runChecks } from './lib/runner.mjs'

function usage() {
  return [
    'Usage: node .harness/check.mjs [--list] [--json] [--group <name>]',
    `Groups: ${Object.keys(groups).join(', ')}`,
    'Checks always run at the repository root, whatever the current directory is.',
  ].join('\n')
}

function parseArgs(argv) {
  const options = { list: false, json: false, group: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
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
      if (!Object.hasOwn(groups, group)) {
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

export function isDirectRun(entry = process.argv[1], moduleUrl = import.meta.url) {
  if (typeof entry !== 'string' || entry === '') return false
  try {
    return realpathSync.native(entry) === realpathSync.native(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}

function describeGroups(id) {
  return Object.entries(groups)
    .filter(([, ids]) => ids.includes(id))
    .map(([name]) => name)
    .join(', ')
}

function listChecks(root) {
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

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.error !== undefined) {
    process.stderr.write(`error: ${parsed.error}\n\n${usage()}\n`)
    process.exit(2)
  }

  const root = resolveRepoRootFromHarnessEntry(import.meta.url)
  const { list, json, group } = parsed.options

  if (list) {
    process.stdout.write(listChecks(root))
    return
  }

  const selected = group === null
    ? [...checks]
    : checks.filter((check) => groups[group].includes(check.id))
  if (selected.length === 0) {
    process.stderr.write(`error: group "${group}" selects no checks\n\n${usage()}\n`)
    process.exit(2)
  }

  const result = await runChecks(selected, { cwd: root })
  process.stdout.write(json
    ? `${JSON.stringify(renderJson(result))}\n`
    : renderHuman(result, { title: 'dsh-raven-research harness' }))
  process.exitCode = exitCode(result)
}

if (isDirectRun()) {
  try {
    await main()
  } catch (error) {
    const message = error instanceof Error ? error.stack ?? error.message : String(error)
    process.stderr.write(`HARNESS ERROR: ${message}\n`)
    process.exit(2)
  }
}
