import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  EVALUATION_EXECUTION_TOOL_ALLOWLIST,
  normalizeEvaluationToolsSdk,
  type EvaluationUsage,
} from './evaluation.js'

export interface EvaluationDraftRoute {
  provider: string
  model: string
}

export type LiveEvaluationCondition = 'vanilla' | 'raven' | 'raven-single' | 'raven-multi'

export interface LiveEvaluationOptions {
  checkout: string
  scenarioId: string
  provider: string
  model: string
  reasoningEffort: string | null
  maxTokens: number
  outputRoot: string
  fixtureModel: boolean
  allowDirtyHarness: boolean
  allowDirtyRaven: boolean
  credentialsPath: string | null
  settingsPath: string | null
  order: 'vanilla-first' | 'raven-first'
  draftRoutes: EvaluationDraftRoute[]
}

export interface PreparedArm {
  home: string
  output: string
  workspace: string
  configPath: string
  initialWorkspaceSha256: string
}

export function digest(value: string | Buffer): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

const SAFE_OUTPUT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Atomically reserve one immutable direct child of .tmp/evaluation. */
export async function safeEvaluationOutputPath(value: string): Promise<string> {
  const root = resolve('.tmp', 'evaluation')
  const candidate = resolve(value)
  const id = relative(root, candidate)
  if (!SAFE_OUTPUT_ID.test(id) || dirname(candidate) !== root) {
    throw new Error('evaluation --out must be exactly .tmp/evaluation/<safe-run-id>')
  }
  await mkdir(root, { recursive: true })
  const rootInfo = await lstat(root)
  if (rootInfo.isSymbolicLink()) throw new Error('evaluation output root .tmp/evaluation must not be a symlink')
  const realRoot = await realpath(root)
  const reserved = resolve(realRoot, id)
  try {
    await mkdir(reserved)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`evaluation output already exists; choose a new immutable run id: ${id}`)
    }
    throw error
  }
  return reserved
}

export function hasControlCharacters(value: string): boolean {
  return [...value].some(character => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127)
}

export async function treeDigest(root: string): Promise<string> {
  const entries: string[] = []
  const visit = async (directory: string): Promise<void> => {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name)
      const metadata = await lstat(path)
      if (metadata.isSymbolicLink()) throw new Error(`evaluation evidence must not contain symlinks: ${relative(root, path)}`)
      if (metadata.isDirectory()) await visit(path)
      else if (metadata.isFile()) {
        const relativePath = relative(root, path).replaceAll('\\', '/')
        if (hasControlCharacters(relativePath)) throw new Error(`evaluation evidence path contains control characters: ${relativePath}`)
        entries.push(`${relativePath}\0${digest(await readFile(path))}`)
      } else {
        throw new Error(`evaluation evidence must contain only regular files and directories: ${relative(root, path)}`)
      }
    }
  }
  await visit(root)
  return digest(entries.join('\n'))
}

const SENSITIVE_CREDENTIAL_KEY = /(?:api[_-]?key|token|secret|password|credential|private[_-]?key)/iu

function collectSensitiveLeaves(value: unknown, key: string, into: string[]): void {
  if (typeof value === 'string') {
    if (SENSITIVE_CREDENTIAL_KEY.test(key) && value.length >= 4) into.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSensitiveLeaves(item, key, into)
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const [childKey, item] of Object.entries(value as Record<string, unknown>)) {
      collectSensitiveLeaves(item, childKey, into)
    }
  }
}

function yamlCredentialValues(content: string): string[] {
  const lines = content.split(/\r?\n/u)
  const values: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)([A-Za-z0-9._/-]+):\s*(.*?)\s*$/u.exec(lines[index] ?? '')
    if (match === null || !SENSITIVE_CREDENTIAL_KEY.test(match[2] ?? '')) continue
    const scalar = match[3] ?? ''
    if (/^[|>][+-]?$/u.test(scalar)) {
      const indent = (match[1] ?? '').length
      const block: string[] = []
      while (index + 1 < lines.length) {
        const next = lines[index + 1] ?? ''
        const nextIndent = /^\s*/u.exec(next)?.[0].length ?? 0
        if (next.trim() !== '' && nextIndent <= indent) break
        index += 1
        block.push(next.slice(Math.min(nextIndent, indent + 2)))
      }
      const joined = scalar.startsWith('>') ? block.join(' ').trim() : block.join('\n').trimEnd()
      if (joined.length >= 4) values.push(joined)
      continue
    }
    const unquoted = /^(?:"([\s\S]*)"|'([\s\S]*)')$/u.test(scalar)
      ? scalar.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/u, '$1$2')
      : scalar.replace(/\s+#.*$/u, '').trimEnd()
    if (unquoted.length >= 4) values.push(unquoted)
  }
  return values
}

async function credentialValues(path: string | null): Promise<string[]> {
  if (path === null) return []
  const content = await readFile(path, 'utf8')
  const values: string[] = []
  try {
    collectSensitiveLeaves(JSON.parse(content), '', values)
  } catch {
    values.push(...yamlCredentialValues(content))
  }
  return [...new Set(values)]
}

export async function assertEvidenceContainsNoSecrets(root: string, credentialsPath: string | null): Promise<void> {
  const exactSecrets = await credentialValues(credentialsPath)
  const suspicious = /\b(?:sk-[A-Za-z0-9_-]{12,}|rft_[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_-]{12,})\b|\bBearer\s+[A-Za-z0-9._~+/-]{12,}/u
  const visit = async (directory: string): Promise<void> => {
    for (const name of await readdir(directory)) {
      const path = join(directory, name)
      const metadata = await lstat(path)
      if (metadata.isSymbolicLink()) throw new Error(`evaluation evidence secret scan rejects symlinks: ${relative(root, path)}`)
      if (metadata.isDirectory()) await visit(path)
      else if (metadata.isFile()) {
        const bytes = await readFile(path)
        const content = bytes.toString('utf8')
        if (bytes.includes(0) || content.includes('\uFFFD')) {
          throw new Error(`evaluation evidence secret scan rejects non-text files: ${relative(root, path).replaceAll('\\', '/')}`)
        }
        if (suspicious.test(content) || exactSecrets.some(secret => bytes.includes(Buffer.from(secret)))) {
          throw new Error(`evaluation evidence secret scan failed: ${relative(root, path).replaceAll('\\', '/')}`)
        }
      } else throw new Error(`evaluation evidence secret scan rejects special files: ${relative(root, path)}`)
    }
  }
  await visit(root)
}

async function jsonLines(path: string): Promise<{
  present: boolean
  records: Array<Record<string, unknown>>
}> {
  try {
    const content = await readFile(path, 'utf8')
    return {
      present: true,
      records: content.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { present: false, records: [] }
    throw error
  }
}

function usageSum(calls: Array<Record<string, unknown>>, field: string): number | null {
  let total = 0
  for (const call of calls) {
    const usage = typeof call.usage === 'object' && call.usage !== null
      ? call.usage as Record<string, unknown>
      : undefined
    const value = usage?.[field]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
    total += value
    if (!Number.isSafeInteger(total)) return null
  }
  return total
}

export async function observedUsage(
  arm: PreparedArm,
  options: LiveEvaluationOptions,
  condition: LiveEvaluationCondition,
): Promise<{
  usage: EvaluationUsage
  protocolFailures: { toolResults: number | null; ptcNested: number | null }
  modelRoutes: string[]
  modelRoutesValid: boolean
  ledgersComplete: boolean
}> {
  const [callLedger, eventLedger, serviceLedger, progress] = await Promise.all([
    jsonLines(resolve(arm.output, 'model-calls.jsonl')),
    jsonLines(resolve(arm.output, 'session.jsonl')),
    jsonLines(resolve(arm.output, 'service-calls.jsonl')),
    readFile(resolve(arm.output, 'progress.json'), 'utf8').then(value => JSON.parse(value) as {
      startedAt?: unknown
      completedAt?: unknown
      processGenerationIds?: unknown
    }),
  ])
  let toolCallCount = 0
  let ptcNestedCallCount = 0
  let toolResultFailureCount = 0
  let ptcNestedFailureCount = 0
  for (const record of eventLedger.records) {
    const event = typeof record.event === 'object' && record.event !== null
      ? record.event as Record<string, unknown>
      : undefined
    const type = event?.type
    if (type === 'tool/call') toolCallCount += 1
    if (type === 'tool/code-dispatch-start') ptcNestedCallCount += 1
    const data = typeof event?.data === 'object' && event.data !== null
      ? event.data as Record<string, unknown>
      : undefined
    if (type === 'tool/code-dispatch' && data?.isError === true) ptcNestedFailureCount += 1
    if (type === 'tool/result') {
      const message = typeof data?.message === 'object' && data.message !== null
        ? data.message as Record<string, unknown>
        : undefined
      const content = Array.isArray(message?.content) ? message.content : []
      if (content.some(item => typeof item === 'object' && item !== null
        && (item as Record<string, unknown>).type === 'tool-result'
        && (item as Record<string, unknown>).isError === true)) toolResultFailureCount += 1
    }
  }
  const startedAt = typeof progress.startedAt === 'string' ? Date.parse(progress.startedAt) : Number.NaN
  const completedAt = typeof progress.completedAt === 'string' ? Date.parse(progress.completedAt) : Number.NaN
  const mainRoute = { provider: options.provider, model: options.model }
  const allowedRoutes = [
    mainRoute,
    ...(condition === 'raven-single'
      ? options.draftRoutes.slice(0, 1)
      : condition === 'raven-multi' ? options.draftRoutes : []),
  ]
  const routeAllowed = (call: Record<string, unknown>) => typeof call.provider === 'string'
    && typeof call.model === 'string'
    && allowedRoutes.some(route => route.provider === call.provider && route.model === call.model)
  const modelRoutes = [...new Set(callLedger.records.flatMap((call) =>
    typeof call.provider === 'string' && typeof call.model === 'string'
      ? [JSON.stringify([call.provider, call.model])]
      : []))].sort()
  const generations = Array.isArray(progress.processGenerationIds)
    && progress.processGenerationIds.every(value => typeof value === 'string')
    ? progress.processGenerationIds as string[]
    : []
  const modelRoutesValid = callLedger.present && callLedger.records.length > 0 && generations.length > 0
    && callLedger.records.every(call => routeAllowed(call)
      && typeof call.generation === 'string' && generations.includes(call.generation))
    && generations.every(generation => callLedger.records.some(call => call.generation === generation
      && call.provider === mainRoute.provider && call.model === mainRoute.model))
  return {
    usage: {
      uncachedInputTokens: callLedger.present ? usageSum(callLedger.records, 'inputTokens') : null,
      cacheReadTokens: callLedger.present ? usageSum(callLedger.records, 'cacheReadTokens') : null,
      cacheWriteTokens: callLedger.present ? usageSum(callLedger.records, 'cacheWriteTokens') : null,
      outputTokens: callLedger.present ? usageSum(callLedger.records, 'outputTokens') : null,
      totalTokens: callLedger.present ? usageSum(callLedger.records, 'totalTokens') : null,
      reasoningTokens: callLedger.present ? usageSum(callLedger.records, 'reasoningTokens') : null,
      modelCalls: callLedger.present ? callLedger.records.length : null,
      toolCalls: eventLedger.present ? toolCallCount : null,
      ptcNestedCalls: eventLedger.present ? ptcNestedCallCount : null,
      searchCalls: serviceLedger.present ? serviceLedger.records.filter(call => call.kind === 'search').length : null,
      fetchCalls: serviceLedger.present ? serviceLedger.records.filter(call => call.kind === 'fetch').length : null,
      durationMs: Number.isFinite(startedAt) && Number.isFinite(completedAt) && completedAt >= startedAt
        ? completedAt - startedAt
        : null,
    },
    protocolFailures: {
      toolResults: eventLedger.present ? toolResultFailureCount : null,
      ptcNested: eventLedger.present ? ptcNestedFailureCount : null,
    },
    modelRoutes,
    modelRoutesValid,
    ledgersComplete: callLedger.present && eventLedger.present && serviceLedger.present,
  }
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path === '' || (!path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
    && path !== '..' && !isAbsolute(path))
}

export async function toolAccessIsolated(arm: Pick<PreparedArm, 'output' | 'workspace'>): Promise<boolean> {
  const ledger = await jsonLines(resolve(arm.output, 'session.jsonl'))
  if (!ledger.present) return false
  const allowedNested = new Set<string>(EVALUATION_EXECUTION_TOOL_ALLOWLIST.filter(name => name !== 'run_code'))
  for (const record of ledger.records) {
    const event = typeof record.event === 'object' && record.event !== null
      ? record.event as Record<string, unknown>
      : undefined
    const data = typeof event?.data === 'object' && event.data !== null
      ? event.data as Record<string, unknown>
      : undefined
    if (event?.type === 'tool/call' && data?.name !== 'run_code') return false
    if (event?.type !== 'tool/code-dispatch-start') continue
    if (typeof data?.name !== 'string' || !allowedNested.has(data.name)) return false
    if (!['read', 'write', 'edit', 'glob', 'grep'].includes(data.name)) continue
    const args = typeof data.arguments === 'object' && data.arguments !== null
      ? data.arguments as Record<string, unknown>
      : undefined
    if (args === undefined) return false
    if (data.name === 'glob') {
      if (typeof args.pattern !== 'string' || isAbsolute(args.pattern)
        || args.pattern.replaceAll('\\', '/').split('/').includes('..')) return false
    }
    const pathValue = data.name === 'read' || data.name === 'write' || data.name === 'edit'
      ? args.file_path
      : args.path
    if (pathValue === undefined && (data.name === 'glob' || data.name === 'grep')) continue
    if (typeof pathValue !== 'string') return false
    let candidate: string
    try {
      candidate = pathValue.startsWith('file:') ? fileURLToPath(pathValue) : resolve(arm.workspace, pathValue)
    } catch {
      return false
    }
    if (!isWithin(arm.workspace, candidate)) return false
  }
  return true
}

export async function promptParity(
  arms: Record<string, { path: string; processGenerationIds: string[] }>,
  outputRoot: string,
  leftCondition: LiveEvaluationCondition,
  rightCondition: LiveEvaluationCondition,
): Promise<{
  pass: boolean
  conditions: [LiveEvaluationCondition, LiveEvaluationCondition]
  commonPromptSha256: { left: string; right: string }
  topLevelToolSha256: { left: string; right: string }
  treatmentSections: string[]
}> {
  type PromptSnapshot = {
    sections?: Array<{ name?: unknown; text?: unknown }>
    contexts?: unknown
    tools?: unknown
    variables?: unknown
  }
  type ToolSnapshot = Array<{ name?: unknown } & Record<string, unknown>>
  const leftGenerations = arms[leftCondition]!.processGenerationIds
  const rightGenerations = arms[rightCondition]!.processGenerationIds
  const generationsMatch = JSON.stringify(leftGenerations) === JSON.stringify(rightGenerations)
  const readGeneration = async (condition: LiveEvaluationCondition, generation: string) => ({
    prompt: JSON.parse(await readFile(
      resolve(outputRoot, arms[condition]!.path, `prompt-${generation}.json`), 'utf8',
    )) as PromptSnapshot,
    schemas: JSON.parse(await readFile(
      resolve(outputRoot, arms[condition]!.path, `tool-schemas-${generation}.json`), 'utf8',
    )) as ToolSnapshot,
  })
  const [left, right] = await Promise.all([
    Promise.all(leftGenerations.map(generation => readGeneration(leftCondition, generation))),
    Promise.all(rightGenerations.map(generation => readGeneration(rightCondition, generation))),
  ])
  const treatmentStable = (items: typeof left, condition: LiveEvaluationCondition) => {
    const expected = condition === 'vanilla' ? 0 : 1
    const projections = items.map(item => ({
      sections: (item.prompt.sections ?? []).filter(section => section.name === 'tool:raven-task'),
      schemas: item.schemas.filter(tool => tool.name === 'raven_task' || tool.name === 'raven_workspace'),
    }))
    if (projections.some(item => item.sections.length !== expected || item.schemas.length !== expected * 2)) return false
    return projections.length > 0 && projections.every(item => JSON.stringify(item) === JSON.stringify(projections[0]))
  }
  const treatmentStableAcrossGenerations = treatmentStable(left, leftCondition) && treatmentStable(right, rightCondition)
    && (leftCondition === 'vanilla' || rightCondition === 'vanilla'
      || JSON.stringify(left.map(item => ({
        sections: (item.prompt.sections ?? []).filter(section => section.name === 'tool:raven-task'),
        schemas: item.schemas.filter(tool => tool.name === 'raven_task' || tool.name === 'raven_workspace'),
      }))) === JSON.stringify(right.map(item => ({
        sections: (item.prompt.sections ?? []).filter(section => section.name === 'tool:raven-task'),
        schemas: item.schemas.filter(tool => tool.name === 'raven_task' || tool.name === 'raven_workspace'),
      }))))
  const projectPrompt = (value: PromptSnapshot) => ({
    sections: (value.sections ?? [])
      .filter(section => section.name !== 'tool:raven-task')
      .map(section => section.name === 'tools:sdk' && typeof section.text === 'string'
        ? { ...section, text: normalizeEvaluationToolsSdk(section.text) }
        : section),
    contexts: value.contexts,
    tools: value.tools,
    variables: value.variables,
  })
  const projectSchemas = (value: ToolSnapshot) => value.filter(tool =>
    tool.name !== 'raven_task' && tool.name !== 'raven_workspace')
  const leftCommon = digest(JSON.stringify(left.map(item => projectPrompt(item.prompt))))
  const rightCommon = digest(JSON.stringify(right.map(item => projectPrompt(item.prompt))))
  const leftTools = digest(JSON.stringify(left.map(item => projectSchemas(item.schemas))))
  const rightTools = digest(JSON.stringify(right.map(item => projectSchemas(item.schemas))))
  const leftFirst = left[0]?.prompt
  const rightFirst = right[0]?.prompt
  if (leftFirst === undefined || rightFirst === undefined) throw new Error('prompt parity requires at least one process generation')
  const vanilla = leftCondition === 'vanilla' ? leftFirst : rightCondition === 'vanilla' ? rightFirst : undefined
  const treatment = vanilla === undefined ? rightFirst : vanilla === leftFirst ? rightFirst : leftFirst
  const baseline = vanilla ?? leftFirst
  const baselineNames = new Set((baseline.sections ?? []).map(section => section.name))
  const treatmentSections = (treatment.sections ?? [])
    .map(section => section.name)
    .filter((name): name is string => typeof name === 'string' && !baselineNames.has(name))
  const treatmentExpected = vanilla === undefined
    ? treatmentSections.length === 0
    : treatmentSections.length === 1 && treatmentSections[0] === 'tool:raven-task'
  return {
    pass: generationsMatch && treatmentStableAcrossGenerations
      && leftCommon === rightCommon && leftTools === rightTools && treatmentExpected,
    conditions: [leftCondition, rightCondition],
    commonPromptSha256: { left: leftCommon, right: rightCommon },
    topLevelToolSha256: { left: leftTools, right: rightTools },
    treatmentSections,
  }
}

export async function observedArm(arm: PreparedArm): Promise<{
  terminalStatus: string | null
  sessionIds: string[]
  processGenerationIds: string[]
  artifactPath: string
  artifactSha256: string
  ravenTask: {
    taskId: string
    phase: string
    revision: number
    checkpoints: number
    draftRounds: number
    distinctDraftRoutes: number
    selectedStructure: boolean
    stopResumeSameTask: boolean
    taskCount: number
    sourceOrigins: string[]
  } | null
}> {
  const progress = JSON.parse(await readFile(resolve(arm.output, 'progress.json'), 'utf8')) as {
    terminalStatus?: unknown
    sessionIds?: unknown
    processGenerationIds?: unknown
  }
  if (!Array.isArray(progress.sessionIds) || !progress.sessionIds.every(value => typeof value === 'string')) {
    throw new Error('evaluation progress has invalid sessionIds')
  }
  if (!Array.isArray(progress.processGenerationIds)
    || !progress.processGenerationIds.every(value => typeof value === 'string')
    || progress.processGenerationIds.length === 0) {
    throw new Error('evaluation progress has invalid processGenerationIds')
  }
  const generation = progress.processGenerationIds.at(-1) as string
  const artifactPath = resolve(arm.output, `artifact-${generation}.md`)
  const stateFiles = (await readdir(arm.output)).filter(name => name.startsWith('raven-states-')).sort()
  const stateMetas = (await Promise.all(stateFiles.map(async name => JSON.parse(
    await readFile(resolve(arm.output, name), 'utf8'),
  ) as unknown[]))).flat()
  const latestMeta = stateMetas.at(-1)
  const latestState = typeof latestMeta === 'object' && latestMeta !== null
    && typeof (latestMeta as Record<string, unknown>).state === 'object'
    && (latestMeta as Record<string, unknown>).state !== null
    ? (latestMeta as Record<string, unknown>).state as Record<string, unknown>
    : undefined
  const stateRecords = stateMetas.flatMap((meta) => {
    if (typeof meta !== 'object' || meta === null) return []
    const state = (meta as Record<string, unknown>).state
    return typeof state === 'object' && state !== null ? [state as Record<string, unknown>] : []
  })
  const taskIds = new Set(stateRecords.flatMap(state => typeof state.taskId === 'string' ? [state.taskId] : []))
  const sourceOrigins = [...new Set(Array.isArray(latestState?.sources)
    ? latestState.sources.flatMap((source) => {
        if (typeof source !== 'object' || source === null) return []
        const resource = (source as Record<string, unknown>).resource
        if (typeof resource !== 'object' || resource === null) return []
        const origin = (resource as Record<string, unknown>).origin
        return typeof origin === 'string' ? [origin] : []
      })
    : [])].sort()
  const sessionLedger = await jsonLines(resolve(arm.output, 'session.jsonl'))
  const successfulTaskActions = sessionLedger.records.flatMap((record) => {
    const event = typeof record.event === 'object' && record.event !== null
      ? record.event as Record<string, unknown>
      : undefined
    const data = typeof event?.data === 'object' && event.data !== null
      ? event.data as Record<string, unknown>
      : undefined
    const args = typeof data?.arguments === 'object' && data.arguments !== null
      ? data.arguments as Record<string, unknown>
      : undefined
    if (event?.type !== 'tool/code-dispatch' || data?.name !== 'raven_task' || data.isError !== false
      || typeof args?.action !== 'string' || typeof event.seq !== 'number') return []
    const rendered = Array.isArray(data.content)
      ? data.content.flatMap((block) => typeof block === 'object' && block !== null
        && (block as Record<string, unknown>).type === 'text'
        && typeof (block as Record<string, unknown>).text === 'string'
        ? [(block as Record<string, unknown>).text as string]
        : []).join('\n')
      : ''
    return [{
      action: args.action,
      seq: event.seq,
      rendered,
      taskId: typeof args.taskId === 'string' ? args.taskId : null,
      generation: typeof record.generation === 'string' ? record.generation : null,
      sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
    }]
  })
  const currentTaskId = typeof latestState?.taskId === 'string' ? latestState.taskId : null
  const currentTaskActions = successfulTaskActions.filter(item => item.taskId === currentTaskId)
  const lastActionSeq = (action: string) => currentTaskActions
    .filter(item => item.action === action)
    .reduce((latest, item) => Math.max(latest, item.seq), -1)
  const completedAction = currentTaskActions.findLast(item => item.action === 'complete')
  const observedPhase = completedAction === undefined
    ? undefined
    : completedAction.rendered.includes('completed-with-limits') ? 'completed-with-limits' : 'completed'
  const observedCheckpoints = currentTaskActions.filter(item => item.action === 'checkpoint').length
  const observedSelection = lastActionSeq('select-structure') > lastActionSeq('steer')
  const stopped = currentTaskActions.findLast(item => item.action === 'stop')
  const resumed = currentTaskActions.findLast(item => item.action === 'resume')
  const completed = currentTaskActions.findLast(item => item.action === 'complete')
  const stopResumeSameTask = stopped !== undefined && resumed !== undefined && completed !== undefined
    && stopped.sessionId !== null && stopped.sessionId === resumed.sessionId && resumed.sessionId === completed.sessionId
    && stopped.generation !== null && resumed.generation !== null && completed.generation !== null
    && stopped.generation !== resumed.generation && resumed.generation === completed.generation
    && stopped.seq < resumed.seq && resumed.seq < completed.seq
  const draftRounds = latestState !== undefined && Array.isArray(latestState.drafts) ? latestState.drafts : []
  const distinctDraftRoutes = new Set(draftRounds.flatMap((round) => {
    if (typeof round !== 'object' || round === null || (round as Record<string, unknown>).path !== 'multi-model'
      || !Array.isArray((round as Record<string, unknown>).routes)) return []
    return ((round as Record<string, unknown>).routes as unknown[]).flatMap((route) => {
      if (typeof route !== 'object' || route === null) return []
      const value = route as Record<string, unknown>
      return value.status === 'drafted' && typeof value.provider === 'string' && typeof value.model === 'string'
        ? [JSON.stringify([value.provider, value.model])]
        : []
    })
  }))
  const ravenTask = latestState !== undefined
    && typeof latestState.taskId === 'string'
    && typeof latestState.phase === 'string'
    && Number.isSafeInteger(latestState.revision)
    && Array.isArray(latestState.checkpoints)
    ? {
        taskId: latestState.taskId,
        phase: observedPhase ?? latestState.phase,
        revision: latestState.revision as number,
        checkpoints: Math.max(latestState.checkpoints.length, observedCheckpoints),
        draftRounds: draftRounds.length,
        distinctDraftRoutes: distinctDraftRoutes.size,
        selectedStructure: latestState.selectedSkeleton !== null || observedSelection,
        stopResumeSameTask,
        taskCount: taskIds.size,
        sourceOrigins,
      }
    : null
  return {
    terminalStatus: typeof progress.terminalStatus === 'string' ? progress.terminalStatus : null,
    sessionIds: progress.sessionIds,
    processGenerationIds: progress.processGenerationIds,
    artifactPath: relative(arm.output, artifactPath).replaceAll('\\', '/'),
    artifactSha256: digest(await readFile(artifactPath)),
    ravenTask,
  }
}
