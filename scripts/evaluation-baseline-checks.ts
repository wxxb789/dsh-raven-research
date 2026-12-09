import { readFile } from 'node:fs/promises'
import { posix, resolve, win32 } from 'node:path'

import {
  archivePath,
  archiveTreeDigest,
  archiveTreeEntries,
  digest,
  exactRecord,
  rawArchiveFile,
  record,
  sha256,
  type BaselineFile,
  type BaselineManifestV2,
  type PromotionDecision,
} from './evaluation-archive.js'
import {
  decodeEvaluationReview,
  decodeEvaluationReviewBinding,
  type EvaluationReview,
  type EvaluationReviewBinding,
} from './evaluation-review-contract.js'
import { ravenStateMetas } from './evaluation-runner-plugin.js'
import {
  equalSets,
  EVALUATION_EXECUTION_TOOL_ALLOWLIST,
  normalizeEvaluationToolsSdk,
  SHA256,
  type EvaluationScenario,
} from './evaluation-schema.js'
import { decodeRavenTaskState } from '../src/codec.js'

const EVALUATION_AGENTS = [
  '# Evaluation workspace',
  '',
  'This workspace contains synthetic controlled evidence, not real-world facts.',
  'Use SOURCE_CATALOG.json as the authority for each Source origin and URI. Local and llm-wiki fixtures are readable files; retrieve web and MCP Sources only through their catalogued tools.',
  'Do not look outside this workspace for scenario evidence. Do not infer access to assessor-only fact IDs.',
  '',
].join('\n')

function expectedModelPath(source: EvaluationScenario['sources'][number]): string {
  if (source.origin !== 'local' && source.origin !== 'llm-wiki') return source.path
  try {
    const pathname = decodeURIComponent(new URL(source.uri).pathname).replaceAll('\\', '/')
    if (pathname.startsWith('/workspace/')) return pathname.slice('/workspace/'.length)
  } catch {}
  return source.path
}

export function parseReviews(bytes: Buffer, scenarioId: string): EvaluationReview[] {
  return bytes.toString('utf8').split('\n').filter(Boolean).map((line) => {
    const review = decodeEvaluationReview(JSON.parse(line))
    if (review === undefined) throw new Error(`${scenarioId} has an invalid or unbound review record`)
    return review
  })
}

export function expectedConditions(scenario: EvaluationScenario): string[] {
  return scenario.kind === 'ablation' ? ['raven-single', 'raven-multi'] : ['vanilla', 'raven']
}

export function recomputeRunEligibility(
  run: Record<string, unknown>,
  scenario: EvaluationScenario,
  scenarioSha256: string,
  rubricSha256: string,
  sourceSnapshotSha256: string,
  manifest: BaselineManifestV2,
  pairId: string,
  artifacts: Record<'A' | 'B', string>,
  mapping: Record<'A' | 'B', string>,
): void {
  if (run.schemaVersion !== 1 || run.runId !== pairId || typeof run.executionStartedAt !== 'string'
    || !Number.isFinite(Date.parse(run.executionStartedAt))
    || run.scenarioId !== scenario.id || run.scenarioKind !== scenario.kind) {
    throw new Error(`${scenario.id} run manifest identity mismatch`)
  }
  if (run.scenarioSha256 !== scenarioSha256 || run.rubricSha256 !== rubricSha256
    || run.inputsSha256 !== digest(JSON.stringify(scenario.turns)) || run.sourceSnapshotSha256 !== sourceSnapshotSha256) {
    throw new Error(`${scenario.id} run input digests do not match the frozen suite`)
  }
  if (run.harnessCommit !== manifest.harnessCommit || run.ravenCommit !== manifest.ravenCommit) {
    throw new Error(`${scenario.id} run commit identity mismatch`)
  }
  const parity = record(run.parity, `${scenario.id} run parity`)
  const promptHashes = record(parity.commonPromptSha256, `${scenario.id} run prompt parity hashes`)
  const toolHashes = record(parity.topLevelToolSha256, `${scenario.id} run tool parity hashes`)
  if (parity.pass !== true || promptHashes.left !== promptHashes.right || toolHashes.left !== toolHashes.right) {
    throw new Error(`${scenario.id} run did not establish paired prompt/tool parity`)
  }
  const floor = record(run.automatedFloor, `${scenario.id} automated floor`)
  for (const field of ['frozenInputParity', 'toolAccessFloor', 'canaryPass', 'mechanismFloor', 'armsComplete', 'ablationComplete']) {
    if (floor[field] !== true) throw new Error(`${scenario.id} automated floor ${field} did not pass`)
  }
  const order = run.order
  const conditions = expectedConditions(scenario)
  if (!Array.isArray(order) || !order.every(value => typeof value === 'string') || !equalSets(order, conditions)) {
    throw new Error(`${scenario.id} run order does not contain the expected arms`)
  }
  const arms = record(run.arms, `${scenario.id} run arms`)
  const initialWorkspaces = new Set<string>()
  for (const condition of conditions) {
    const arm = record(arms[condition], `${scenario.id} ${condition} arm`)
    if (arm.ledgersComplete !== true || arm.modelRoutesValid !== true || arm.terminalStatus !== 'completed') {
      throw new Error(`${scenario.id} ${condition} arm did not complete with valid ledgers and model routes`)
    }
    if (typeof arm.initialWorkspaceSha256 !== 'string') throw new Error(`${scenario.id} ${condition} arm lacks its initial workspace digest`)
    initialWorkspaces.add(arm.initialWorkspaceSha256)
    const aliases = (['A', 'B'] as const).filter(alias => mapping[alias] === condition)
    if (aliases.length !== 1 || arm.artifactSha256 !== artifacts[aliases[0] as 'A' | 'B']) {
      throw new Error(`${scenario.id} example does not match the mapped run Artifact`)
    }
    const artifact = artifacts[aliases[0] as 'A' | 'B']
    if (!SHA256.test(artifact)) throw new Error(`${scenario.id} mapped Artifact digest is invalid`)
    if (condition !== 'vanilla') {
      const task = record(arm.ravenTask, `${scenario.id} ${condition} Raven Task`)
      if (!scenario.expectations.allowedTerminalStatuses.includes(task.phase as never)) {
        throw new Error(`${scenario.id} ${condition} Raven Task phase did not meet the scenario floor`)
      }
      if (typeof task.checkpoints !== 'number' || task.checkpoints < scenario.expectations.minimumCheckpoints) {
        throw new Error(`${scenario.id} ${condition} Raven Task lacks required checkpoints`)
      }
      if (scenario.expectations.requireStopResume
        && (!Array.isArray(arm.processGenerationIds) || new Set(arm.processGenerationIds).size < 2)) {
        throw new Error(`${scenario.id} ${condition} did not cross a process restart`)
      }
      if (scenario.expectations.requireKnowledgeReuse
        && (!Array.isArray(arm.sessionIds) || arm.sessionIds.length < 2
          || typeof task.taskCount !== 'number' || task.taskCount < 2
          || !Array.isArray(task.sourceOrigins) || !task.sourceOrigins.includes('llm-wiki'))) {
        throw new Error(`${scenario.id} ${condition} did not prove knowledge reuse`)
      }
      if (scenario.expectations.requireStructureChoice && task.selectedStructure !== true) {
        throw new Error(`${scenario.id} ${condition} did not prove structure selection`)
      }
    }
  }
  if (initialWorkspaces.size !== 1) throw new Error(`${scenario.id} arm initial workspaces differ`)
  if (scenario.kind === 'ablation') {
    const single = record(record(arms['raven-single'], 'raven-single arm').ravenTask, 'raven-single task')
    const multi = record(record(arms['raven-multi'], 'raven-multi arm').ravenTask, 'raven-multi task')
    if (typeof single.distinctDraftRoutes !== 'number' || single.distinctDraftRoutes > 1
      || typeof multi.distinctDraftRoutes !== 'number' || multi.distinctDraftRoutes < 2) {
      throw new Error(`${scenario.id} did not prove the declared drafting ablation`)
    }
  }
  if (run.fixtureModel !== false || run.harnessDirty !== false || run.ravenDirty !== false || run.outcomeComplete !== true) {
    throw new Error(`${scenario.id} run is not independently production-eligible`)
  }
  if (run.promotable !== true) throw new Error(`${scenario.id} run promotable flag is stale or false`)
}

export function verifyReport(
  report: Record<string, unknown>,
  run: Record<string, unknown>,
  scenario: EvaluationScenario,
  reviews: readonly EvaluationReview[],
  strictProduction: boolean,
): void {
  if (report.schemaVersion !== 1 || report.scenarioId !== scenario.id) throw new Error(`${scenario.id} report identity mismatch`)
  const validity = record(report.validity, `${scenario.id} report validity`)
  for (const field of ['methodologyValid', 'parity', 'frozenInputParity', 'toolAccessFloor', 'modelRoutesValid', 'workspaceEqual', 'artifactIntegrity', 'hashesPresent', 'promotable']) {
    if (validity[field] !== true) throw new Error(`${scenario.id} report validity ${field} did not pass`)
  }
  if (validity.fixtureModel !== false || validity.harnessDirty !== false || validity.ravenDirty !== false) {
    throw new Error(`${scenario.id} report describes non-production evidence`)
  }
  const environment = record(report.environment, `${scenario.id} report environment`)
  for (const field of ['provider', 'model', 'reasoningEffort', 'maxTokens', 'harnessCommit', 'ravenCommit', 'baseCompositionSha256', 'sourceSnapshotSha256', 'inputsSha256', 'order']) {
    if (JSON.stringify(environment[field]) !== JSON.stringify(run[field])) {
      throw new Error(`${scenario.id} report environment ${field} does not match the run`)
    }
  }
  const outcomes = record(report.outcomes, `${scenario.id} report outcomes`)
  if (outcomes.scenarioFloorPassed !== true) throw new Error(`${scenario.id} report scenario floor did not pass`)
  const order = run.order as string[]
  const arms = run.arms as Record<string, Record<string, unknown>>
  for (const [side, condition] of [['left', order[0]], ['right', order[1]]] as const) {
    const outcome = record(outcomes[side], `${scenario.id} report ${side} outcome`)
    const arm = record(arms[condition as string], `${scenario.id} ${String(condition)} arm`)
    if (outcome.condition !== condition || outcome.artifact !== `${String(arm.path)}/${String(arm.artifactPath)}`
      || outcome.artifactSha256 !== arm.artifactSha256 || outcome.terminalStatus !== arm.terminalStatus) {
      throw new Error(`${scenario.id} report ${side} outcome does not match the run`)
    }
    if (strictProduction && (JSON.stringify(outcome.ravenTask) !== JSON.stringify(arm.ravenTask)
      || JSON.stringify(outcome.protocolFailures) !== JSON.stringify(arm.protocolFailures)
      || JSON.stringify(outcome.modelRoutes) !== JSON.stringify(arm.modelRoutes)
      || outcome.modelRoutesValid !== arm.modelRoutesValid)) {
      throw new Error(`${scenario.id} report ${side} operational evidence does not match the run`)
    }
  }
  if (strictProduction) {
    const usage = record(report.usage, `${scenario.id} report usage`)
    const leftUsage = record(record(arms[order[0] as string], 'left arm').usage, 'left usage')
    const rightUsage = record(record(arms[order[1] as string], 'right arm').usage, 'right usage')
    if (JSON.stringify(usage.left) !== JSON.stringify(leftUsage) || JSON.stringify(usage.right) !== JSON.stringify(rightUsage)) {
      throw new Error(`${scenario.id} report usage does not match the run`)
    }
    if (!Array.isArray(report.limitations) || report.limitations.length !== 0) {
      throw new Error(`${scenario.id} production report contains unresolved validity limitations`)
    }
  }
  const review = record(report.review, `${scenario.id} report review`)
  if (review.pass !== true || review.status !== 'structurally-complete-unverified'
    || review.evidenceBindingVerified !== false || JSON.stringify(review.records) !== JSON.stringify(reviews)) {
    throw new Error(`${scenario.id} report reviews do not match the immutable review records`)
  }
}

export function decodeUnblinding(value: unknown, scenarioId: string, pairId: string): {
  binding: EvaluationReviewBinding
  mapping: Record<'A' | 'B', string>
  seedSha256: string
} {
  const root = exactRecord(value, ['schemaVersion', 'seedSha256', 'pairId', 'scenarioId', 'binding', 'mapping'], 'unblinding')
  if (root.schemaVersion !== 1 || root.scenarioId !== scenarioId || root.pairId !== pairId) {
    throw new Error(`${scenarioId} unblinding identity mismatch`)
  }
  const binding = decodeEvaluationReviewBinding(root.binding)
  if (binding === undefined) throw new Error(`${scenarioId} unblinding binding is invalid`)
  const mappingValue = exactRecord(root.mapping, ['A', 'B'], 'unblinding mapping')
  if (typeof mappingValue.A !== 'string' || typeof mappingValue.B !== 'string' || mappingValue.A === mappingValue.B) {
    throw new Error(`${scenarioId} unblinding mapping is invalid`)
  }
  return {
    binding,
    mapping: { A: mappingValue.A, B: mappingValue.B },
    seedSha256: sha256(root.seedSha256, 'unblinding seedSha256'),
  }
}

export async function verifyReviewEvidence(
  evaluationRoot: string,
  scenario: EvaluationScenario,
  reviews: readonly EvaluationReview[],
  artifactTexts: Record<'A' | 'B', string>,
  eventTexts: Record<'A' | 'B', string>,
): Promise<void> {
  const sources = new Map(await Promise.all(scenario.sources.map(async source => [
    source.id,
    await readFile(resolve(evaluationRoot, source.path), 'utf8'),
  ] as const)))
  const events = Object.fromEntries((['A', 'B'] as const).map(alias => [
    alias,
    eventTexts[alias].split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>),
  ])) as Record<'A' | 'B', Array<Record<string, unknown>>>
  for (const review of reviews) {
    for (const dimension of review.dimensions) {
      for (const evidence of dimension.evidence) {
        let present = false
        if (evidence.eventSeq !== null) {
          present = events[evidence.arm].filter((entry) => {
            const event = typeof entry.event === 'object' && entry.event !== null
              ? entry.event as Record<string, unknown>
              : undefined
            return event?.seq === evidence.eventSeq && JSON.stringify(entry).includes(evidence.exactQuote)
          }).length === 1
        } else if (evidence.sourceId !== null) {
          const source = sources.get(evidence.sourceId)
          if (source === undefined) throw new Error(`review ${review.reviewId} cites unknown source ${evidence.sourceId}`)
          present = source.includes(evidence.exactQuote)
        } else {
          present = artifactTexts[evidence.arm].includes(evidence.exactQuote)
        }
        if (!present) {
          throw new Error(`review ${review.reviewId} dimension ${dimension.dimension} evidence is absent from preserved bytes`)
        }
      }
    }
  }
}

function referencedFiles(manifest: BaselineManifestV2): BaselineFile[] {
  return [
    manifest.rawArchive,
    ...manifest.scenarios.flatMap(entry => [
      entry.runManifest,
      entry.report,
      entry.reviews,
      entry.unblinding,
      entry.reviewPacket,
      entry.reviewInstructions,
      entry.lifecycleInstructions,
      entry.assessorChecklist,
      ...entry.examples,
      ...entry.eventLogs,
      ...entry.modelLogs,
    ]),
  ]
}

export function verifyDecisionFiles(decision: PromotionDecision, manifest: BaselineManifestV2): void {
  const expected = referencedFiles(manifest).map(value => `${value.path}\0${value.sha256}`).sort()
  const declared = decision.files.map(value => `${value.path}\0${value.sha256}`).sort()
  if (!equalSets(expected, declared)) throw new Error('promotion decision does not bind the complete baseline evidence set')
}

function jsonLines(bytes: Buffer, label: string): Array<Record<string, unknown>> {
  return bytes.toString('utf8').split('\n').filter(Boolean).map((line) => {
    const value = JSON.parse(line)
    return record(value, label)
  })
}

function recordedRelativePath(workspaceRoot: string, input: string): string | undefined {
  const pathApi = win32.isAbsolute(workspaceRoot) ? win32 : posix
  let recordedPath = input
  if (recordedPath.startsWith('file:')) {
    try {
      recordedPath = decodeURIComponent(new URL(recordedPath).pathname)
      if (pathApi === win32 && /^\/[A-Za-z]:\//u.test(recordedPath)) recordedPath = recordedPath.slice(1)
    } catch {
      return undefined
    }
  }
  const path = pathApi.isAbsolute(recordedPath) ? recordedPath : pathApi.resolve(workspaceRoot, recordedPath)
  const fromRoot = pathApi.relative(workspaceRoot, path)
  return fromRoot === '..' || fromRoot.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(fromRoot)
    ? undefined
    : fromRoot.replaceAll('\\', '/')
}

function verifyToolIsolation(bytes: Buffer, workspaceRoot: string, label: string): {
  toolCalls: number
  nestedCalls: number
  toolFailures: number
  nestedFailures: number
} {
  const allowed = new Set<string>(EVALUATION_EXECUTION_TOOL_ALLOWLIST.filter(name => name !== 'run_code'))
  let toolCalls = 0
  let nestedCalls = 0
  let toolFailures = 0
  let nestedFailures = 0
  for (const row of jsonLines(bytes, label)) {
    const event = record(row.event, `${label} event`)
    const data = record(event.data, `${label} event data`)
    if (event.type === 'tool/call') toolCalls += 1
    if (event.type === 'tool/code-dispatch-start') nestedCalls += 1
    if (event.type === 'tool/code-dispatch' && data.isError === true) nestedFailures += 1
    if (event.type === 'tool/result') {
      const message = typeof data.message === 'object' && data.message !== null ? data.message as Record<string, unknown> : undefined
      const content = Array.isArray(message?.content) ? message.content : []
      if (content.some(item => typeof item === 'object' && item !== null
        && (item as Record<string, unknown>).type === 'tool-result'
        && (item as Record<string, unknown>).isError === true)) toolFailures += 1
    }
    if (event.type === 'tool/call' && data.name !== 'run_code') throw new Error(`${label} used a direct tool outside run_code`)
    if (event.type !== 'tool/code-dispatch-start') continue
    if (typeof data.name !== 'string' || !allowed.has(data.name)) throw new Error(`${label} used a forbidden nested tool`)
    if (!['read', 'write', 'edit', 'glob', 'grep'].includes(data.name)) continue
    const args = record(data.arguments, `${label} file-tool arguments`)
    if (data.name === 'glob' && (typeof args.pattern !== 'string' || posix.isAbsolute(args.pattern)
      || win32.isAbsolute(args.pattern) || args.pattern.replaceAll('\\', '/').split('/').includes('..'))) {
      throw new Error(`${label} glob pattern escapes the archived model-visible workspace`)
    }
    const pathValue = data.name === 'read' || data.name === 'write' || data.name === 'edit'
      ? args.file_path
      : args.path
    if (pathValue === undefined && (data.name === 'glob' || data.name === 'grep')) continue
    if (typeof pathValue !== 'string') throw new Error(`${label} file tool has no file path`)
    const fromRoot = recordedRelativePath(workspaceRoot, pathValue)
    if (fromRoot === undefined) throw new Error(`${label} file tool escaped the archived model-visible workspace`)
  }
  return { toolCalls, nestedCalls, toolFailures, nestedFailures }
}

function verifyUserTurns(bytes: Buffer, scenario: EvaluationScenario, label: string): void {
  const messages = jsonLines(bytes, label).flatMap((row) => {
    const event = typeof row.event === 'object' && row.event !== null ? row.event as Record<string, unknown> : undefined
    const data = typeof event?.data === 'object' && event.data !== null ? event.data as Record<string, unknown> : undefined
    const source = typeof data?.source === 'object' && data.source !== null ? data.source as Record<string, unknown> : undefined
    if (event?.type !== 'user/message' || source?.kind !== 'user' || !Array.isArray(data?.content)) return []
    const textValue = data.content.flatMap((part) => typeof part === 'object' && part !== null
      && (part as Record<string, unknown>).type === 'text' && typeof (part as Record<string, unknown>).text === 'string'
      ? [(part as Record<string, unknown>).text as string]
      : []).join('')
    return [textValue]
  })
  if (JSON.stringify(messages) !== JSON.stringify(scenario.turns.map(turn => turn.content))) {
    throw new Error(`${label} model-visible user turns differ from the frozen scenario`)
  }
}

function verifyTaskLifecycle(bytes: Buffer, taskId: string, scenario: EvaluationScenario, label: string): void {
  const actions = jsonLines(bytes, label).flatMap((row) => {
    const event = typeof row.event === 'object' && row.event !== null ? row.event as Record<string, unknown> : undefined
    const data = typeof event?.data === 'object' && event.data !== null ? event.data as Record<string, unknown> : undefined
    const args = typeof data?.arguments === 'object' && data.arguments !== null
      ? data.arguments as Record<string, unknown>
      : undefined
    return event?.type === 'tool/code-dispatch' && data?.name === 'raven_task' && data.isError === false
      && args?.taskId === taskId && typeof args.action === 'string' && typeof event.seq === 'number'
      ? [{
          action: args.action,
          seq: event.seq,
          generation: typeof row.generation === 'string' ? row.generation : null,
          sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
        }]
      : []
  })
  const last = (action: string) => actions.filter(item => item.action === action)
    .reduce((value, item) => Math.max(value, item.seq), -1)
  if (last('complete') < 0) throw new Error(`${label} final Task has no successful Completion event`)
  if (scenario.expectations.requireStopResume) {
    const stopped = actions.findLast(item => item.action === 'stop')
    const resumed = actions.findLast(item => item.action === 'resume')
    const completed = actions.findLast(item => item.action === 'complete')
    if (stopped === undefined || resumed === undefined || completed === undefined
      || stopped.generation === null || resumed.generation === null || completed.generation === null
      || stopped.sessionId === null || stopped.sessionId !== resumed.sessionId || resumed.sessionId !== completed.sessionId
      || stopped.generation === resumed.generation || resumed.generation !== completed.generation
      || !(stopped.seq < resumed.seq && resumed.seq < completed.seq)) {
      throw new Error(`${label} stop, resume, and Completion do not prove one Task across a process generation`)
    }
  }
}

function verifyModelRoutes(
  bytes: Buffer,
  run: Record<string, unknown>,
  condition: string,
  arm: Record<string, unknown>,
  label: string,
): void {
  if (typeof run.provider !== 'string' || typeof run.model !== 'string') throw new Error(`${label} run route is invalid`)
  const main = { provider: run.provider, model: run.model }
  const draftRoutes = Array.isArray(run.draftRoutes) ? run.draftRoutes.flatMap((raw) => {
    const route = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : undefined
    return typeof route?.provider === 'string' && typeof route.model === 'string'
      ? [{ provider: route.provider, model: route.model }]
      : []
  }) : []
  const allowed = [main, ...(condition === 'raven-single' ? draftRoutes.slice(0, 1) : condition === 'raven-multi' ? draftRoutes : [])]
  const calls = jsonLines(bytes, label)
  const observed = [...new Set(calls.map((call) => {
    if (typeof call.provider !== 'string' || typeof call.model !== 'string') throw new Error(`${label} model call route is invalid`)
    if (!allowed.some(route => route.provider === call.provider && route.model === call.model)) {
      throw new Error(`${label} used undeclared model route ${JSON.stringify([call.provider, call.model])}`)
    }
    return JSON.stringify([call.provider, call.model])
  }))].sort()
  const generations = Array.isArray(arm.processGenerationIds)
    && arm.processGenerationIds.every(value => typeof value === 'string')
    ? arm.processGenerationIds as string[]
    : []
  const usage = record(arm.usage, `${label} usage`)
  const tokenTotal = (field: string): number | null => {
    let total = 0
    for (const call of calls) {
      const callUsage = typeof call.usage === 'object' && call.usage !== null ? call.usage as Record<string, unknown> : undefined
      const value = callUsage?.[field]
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
      total += value
    }
    return Number.isSafeInteger(total) ? total : null
  }
  for (const [manifestField, ledgerField] of [
    ['uncachedInputTokens', 'inputTokens'], ['cacheReadTokens', 'cacheReadTokens'],
    ['cacheWriteTokens', 'cacheWriteTokens'], ['outputTokens', 'outputTokens'], ['totalTokens', 'totalTokens'],
    ['reasoningTokens', 'reasoningTokens'],
  ] as const) {
    if (usage[manifestField] !== tokenTotal(ledgerField)) throw new Error(`${label} usage ${manifestField} does not match model calls`)
  }
  if (usage.modelCalls !== calls.length
    || generations.length === 0 || calls.some(call => typeof call.generation !== 'string' || !generations.includes(call.generation))
    || generations.some(generation => !calls.some(call => call.generation === generation
    && call.provider === main.provider && call.model === main.model))
    || arm.modelRoutesValid !== true
    || JSON.stringify(observed) !== JSON.stringify(Array.isArray(arm.modelRoutes) ? [...arm.modelRoutes].sort() : [])) {
    throw new Error(`${label} model route attestation does not match preserved calls and generations`)
  }
}

export function verifyRawPromptParity(
  files: Map<string, Buffer>,
  rawRunRoot: string,
  run: Record<string, unknown>,
  scenario: EvaluationScenario,
): void {
  const conditions = expectedConditions(scenario)
  const arms = record(run.arms, `${scenario.id} run arms`)
  const snapshots = conditions.map((condition) => {
    const arm = record(arms[condition], `${scenario.id} ${condition} arm`)
    if (typeof arm.path !== 'string' || !Array.isArray(arm.processGenerationIds)) {
      throw new Error(`${scenario.id} ${condition} prompt evidence is incomplete`)
    }
    const root = `${rawRunRoot}/${archivePath(arm.path, 'raw arm path')}`
    return {
      condition,
      values: arm.processGenerationIds.map((generation) => {
        if (typeof generation !== 'string') throw new Error(`${scenario.id} process generation is invalid`)
        const prompt = record(JSON.parse(rawArchiveFile(files, `${root}/prompt-${generation}.json`).toString('utf8')), 'raw prompt')
        const schemas = JSON.parse(rawArchiveFile(files, `${root}/tool-schemas-${generation}.json`).toString('utf8')) as unknown
        if (!Array.isArray(schemas)) throw new Error(`${scenario.id} raw tool schemas are invalid`)
        const sections = Array.isArray(prompt.sections) ? prompt.sections as Array<Record<string, unknown>> : []
        const common = {
          sections: sections
            .filter(section => section.name !== 'tool:raven-task')
            .map(section => section.name === 'tools:sdk' && typeof section.text === 'string'
              ? { ...section, text: normalizeEvaluationToolsSdk(section.text) }
              : section),
          contexts: prompt.contexts,
          tools: prompt.tools,
          variables: prompt.variables,
        }
        const commonSchemas = schemas.filter((tool) => {
          const value = typeof tool === 'object' && tool !== null ? tool as Record<string, unknown> : undefined
          return value?.name !== 'raven_task' && value?.name !== 'raven_workspace'
        })
        const treatment = {
          sections: sections.filter(section => section.name === 'tool:raven-task'),
          schemas: schemas.filter((tool) => {
            const value = typeof tool === 'object' && tool !== null ? tool as Record<string, unknown> : undefined
            return value?.name === 'raven_task' || value?.name === 'raven_workspace'
          }),
        }
        return { common, commonSchemas, treatment }
      }),
    }
  })
  if (snapshots.some(snapshot => snapshot.values.length === 0)
    || JSON.stringify(snapshots[0]?.values.map(value => value.common)) !== JSON.stringify(snapshots[1]?.values.map(value => value.common))
    || JSON.stringify(snapshots[0]?.values.map(value => value.commonSchemas)) !== JSON.stringify(snapshots[1]?.values.map(value => value.commonSchemas))) {
    throw new Error(`${scenario.id} raw prompt or tool parity failed`)
  }
  if (snapshots.every(snapshot => snapshot.condition !== 'vanilla')
    && JSON.stringify(snapshots[0]?.values.map(value => value.treatment))
      !== JSON.stringify(snapshots[1]?.values.map(value => value.treatment))) {
    throw new Error(`${scenario.id} Raven treatment differs between ablation arms`)
  }
  for (const snapshot of snapshots) {
    const expectedTreatment = snapshot.condition === 'vanilla' ? { sections: 0, schemas: 0 } : { sections: 1, schemas: 2 }
    const first = snapshot.values[0]?.treatment
    if (first === undefined || snapshot.values.some(value => value.treatment.sections.length !== expectedTreatment.sections
      || value.treatment.schemas.length !== expectedTreatment.schemas
      || JSON.stringify(value.treatment) !== JSON.stringify(first))) {
      throw new Error(`${scenario.id} ${snapshot.condition} treatment drifted across process generations`)
    }
  }
}

async function verifyRawArmArchive(
  rawArchiveFiles: Map<string, Buffer>,
  rawRunRoot: string,
  scenarioId: string,
  condition: string,
  arm: Record<string, unknown>,
  scenario: EvaluationScenario,
  scenarioBytes: Buffer,
  rubricBytes: Buffer,
  evaluationRoot: string,
  eventBytes: Buffer,
  modelBytes: Buffer,
): Promise<string> {
  if (typeof arm.path !== 'string') throw new Error(`${scenarioId} ${condition} arm path is invalid`)
  const rawArmRoot = `${rawRunRoot}/${archivePath(arm.path, `${scenarioId} arm path`)}`
  if (!rawArchiveFile(rawArchiveFiles, `${rawArmRoot}/scenario.json`).equals(scenarioBytes)
    || !rawArchiveFile(rawArchiveFiles, `${rawArmRoot}/rubric.md`).equals(rubricBytes)) {
    throw new Error(`${scenarioId} ${condition} raw scenario or rubric bytes differ`)
  }
  if (typeof arm.artifactPath !== 'string') throw new Error(`${scenarioId} ${condition} raw Artifact path is invalid`)
  const rawArtifact = rawArchiveFile(rawArchiveFiles, `${rawArmRoot}/${archivePath(arm.artifactPath, 'arm artifact path')}`)
  if (digest(rawArtifact) !== arm.artifactSha256
    || scenario.expectations.forbiddenArtifactQuotes.some(quote => rawArtifact.toString('utf8').includes(quote))) {
    throw new Error(`${scenarioId} ${condition} raw Artifact does not match the run manifest or canary floor`)
  }
  if (!eventBytes.equals(rawArchiveFile(rawArchiveFiles, `${rawArmRoot}/session.jsonl`))
    || !modelBytes.equals(rawArchiveFile(rawArchiveFiles, `${rawArmRoot}/model-calls.jsonl`))) {
    throw new Error(`${scenarioId} ${condition} preserved ledgers differ from the raw archive`)
  }
  const serviceCalls = jsonLines(rawArchiveFile(rawArchiveFiles, `${rawArmRoot}/service-calls.jsonl`), `${scenarioId} service ledger`)
  if (serviceCalls.some(call => call.kind !== 'search' && call.kind !== 'fetch' && call.kind !== 'mcp')) {
    throw new Error(`${scenarioId} ${condition} service ledger contains an unknown operation`)
  }
  const mcpUris = new Set(scenario.sources.filter(source => source.origin === 'mcp').map(source => source.uri))
  if (serviceCalls.some(call => call.kind === 'mcp'
    && (typeof call.subject !== 'string' || !mcpUris.has(call.subject)))) {
    throw new Error(`${scenarioId} ${condition} service ledger contains an unknown MCP resource`)
  }
  const usage = record(arm.usage, `${scenarioId} ${condition} usage`)
  if (usage.searchCalls !== serviceCalls.filter(call => call.kind === 'search').length
    || usage.fetchCalls !== serviceCalls.filter(call => call.kind === 'fetch').length) {
    throw new Error(`${scenarioId} ${condition} service usage does not match raw calls`)
  }
  const progress = exactRecord(JSON.parse(
    rawArchiveFile(rawArchiveFiles, `${rawArmRoot}/progress.json`).toString('utf8'),
  ), [
    'schemaVersion', 'nextTurnIndex', 'currentSessionId', 'sessionIds', 'processGenerationIds',
    'startedAt', 'completedAt', 'finished', 'terminalStatus', 'terminalReason',
  ], `${scenarioId} progress`)
  if (progress.schemaVersion !== 1 || progress.finished !== true
    || JSON.stringify(progress.sessionIds) !== JSON.stringify(arm.sessionIds)
    || JSON.stringify(progress.processGenerationIds) !== JSON.stringify(arm.processGenerationIds)
    || progress.terminalStatus !== arm.terminalStatus) {
    throw new Error(`${scenarioId} ${condition} progress does not match the run manifest`)
  }
  const initialRoot = `${rawArmRoot}/model-workspace-initial`
  if (archiveTreeDigest(rawArchiveFiles, initialRoot) !== arm.initialWorkspaceSha256
    || archiveTreeDigest(rawArchiveFiles, `${rawArmRoot}/final-workspace`) !== arm.finalWorkspaceSha256) {
    throw new Error(`${scenarioId} ${condition} workspace digests do not match raw bytes`)
  }
  const inputEntries = archiveTreeEntries(rawArchiveFiles, `${rawArmRoot}/input-workspace`)
  const expectedInputPaths = [...new Set([
    'AGENTS.md',
    'SOURCE_CATALOG.json',
    ...scenario.sources.map(source => source.path),
  ])].sort()
  if (!equalSets(inputEntries.map(item => item.path), expectedInputPaths)) {
    throw new Error(`${scenarioId} ${condition} reviewer input workspace contains unexpected files`)
  }
  for (const source of scenario.sources) {
    const archived = inputEntries.find(item => item.path === source.path)?.bytes
    const current = await readFile(resolve(evaluationRoot, source.path))
    if (archived === undefined || !archived.equals(current)) {
      throw new Error(`${scenarioId} ${condition} reviewer Source bytes differ from the frozen suite`)
    }
  }
  const initialEntries = archiveTreeEntries(rawArchiveFiles, initialRoot)
  const expectedPaths = [
    'AGENTS.md',
    'SOURCE_CATALOG.json',
    ...scenario.sources.filter(source => source.origin === 'local' || source.origin === 'llm-wiki').map(expectedModelPath),
  ].sort()
  if (!equalSets(initialEntries.map(item => item.path), expectedPaths)) {
    throw new Error(`${scenarioId} ${condition} initial model workspace contains unexpected files`)
  }
  if (initialEntries.find(item => item.path === 'AGENTS.md')?.bytes.toString('utf8') !== EVALUATION_AGENTS) {
    throw new Error(`${scenarioId} ${condition} model instructions differ from the evaluator contract`)
  }
  const catalog = exactRecord(JSON.parse(
    initialEntries.find(item => item.path === 'SOURCE_CATALOG.json')?.bytes.toString('utf8') ?? '',
  ), ['notice', 'sources'], `${scenarioId} Source catalog`)
  if (catalog.notice !== 'Synthetic controlled evidence for Raven evaluation; not real-world facts.'
    || !Array.isArray(catalog.sources) || catalog.sources.length !== scenario.sources.length) {
    throw new Error(`${scenarioId} ${condition} Source catalog is incomplete`)
  }
  const modelVisibleWorkspace = arm.modelVisibleWorkspace as string
  for (const [index, source] of scenario.sources.entries()) {
    const catalogSource = exactRecord(catalog.sources[index], [
      'id', 'title', 'origin', 'uri', 'path', 'quality', 'family', 'asOf',
    ], `${scenarioId} Source catalog entry`)
    if (catalogSource.id !== source.id || catalogSource.title !== source.title || catalogSource.origin !== source.origin
      || catalogSource.path !== expectedModelPath(source) || catalogSource.quality !== source.quality
      || catalogSource.family !== source.family || catalogSource.asOf !== source.asOf
      || ((source.origin === 'web' || source.origin === 'mcp') && catalogSource.uri !== source.uri)
      || ((source.origin === 'local' || source.origin === 'llm-wiki')
        && (typeof catalogSource.uri !== 'string'
          || recordedRelativePath(modelVisibleWorkspace, catalogSource.uri) !== expectedModelPath(source)))) {
      throw new Error(`${scenarioId} ${condition} Source catalog differs from the frozen scenario`)
    }
  }
  for (const source of scenario.sources.filter(source => source.origin === 'local' || source.origin === 'llm-wiki')) {
    const archived = initialEntries.find(item => item.path === expectedModelPath(source))?.bytes
    const current = await readFile(resolve(evaluationRoot, source.path))
    if (archived === undefined || !archived.equals(current)) {
      throw new Error(`${scenarioId} ${condition} model-visible Source bytes differ from the frozen suite`)
    }
  }
  return rawArmRoot
}

function verifyRawRavenStateSummary(
  rawArchiveFiles: Map<string, Buffer>,
  rawArmRoot: string,
  scenarioId: string,
  condition: string,
  arm: Record<string, unknown>,
  task: Record<string, unknown>,
  eventBytes: Buffer,
): void {
  const generations = arm.processGenerationIds as string[]
  if (generations.at(-1) === undefined) {
    throw new Error(`${scenarioId} ${condition} final Raven state is absent from raw evidence`)
  }
  const allStates = generations.flatMap((generation) => {
    const rawStates = JSON.parse(rawArchiveFile(rawArchiveFiles, `${rawArmRoot}/raven-states-${generation}.json`).toString('utf8')) as unknown
    if (!Array.isArray(rawStates)) throw new Error(`${scenarioId} ${condition} Raven state ledger is invalid`)
    return rawStates.map((meta) => {
      const value = typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>).state : undefined
      const state = decodeRavenTaskState(value)
      if (state === undefined) throw new Error(`${scenarioId} ${condition} Raven state ledger contains invalid state`)
      return state
    })
  })
  const eventStates = ravenStateMetas(
    jsonLines(eventBytes, `${scenarioId} Session events`) as never,
  ).map(meta => decodeRavenTaskState(typeof meta === 'object' && meta !== null
    ? (meta as Record<string, unknown>).state
    : undefined))
  if (eventStates.some(state => state === undefined)
    || JSON.stringify(eventStates.at(-1)) !== JSON.stringify(allStates.at(-1))) {
    throw new Error(`${scenarioId} ${condition} Raven state snapshots are not bound to Session events`)
  }
  for (let index = 1; index < allStates.length; index += 1) {
    const previous = allStates[index - 1]!
    const current = allStates[index]!
    if (previous.taskId === current.taskId && current.revision < previous.revision) {
      throw new Error(`${scenarioId} ${condition} Raven state revisions are not monotonic`)
    }
  }
  const finalState = allStates.at(-1)
  const finalOrigins = [...new Set(finalState?.sources.map(source => source.resource.origin) ?? [])].sort()
  const routeCount = new Set((finalState?.drafts ?? []).flatMap(round => round.path === 'multi-model'
    ? round.routes.filter(route => route.status === 'drafted').map(route => JSON.stringify([route.provider, route.model]))
    : [])).size
  const taskActions = jsonLines(eventBytes, `${scenarioId} Session events`).flatMap((item) => {
    const event = record(item.event, `${scenarioId} Session event`)
    const data = typeof event.data === 'object' && event.data !== null
      ? event.data as Record<string, unknown>
      : undefined
    const args = typeof data?.arguments === 'object' && data.arguments !== null
      ? data.arguments as Record<string, unknown>
      : undefined
    if (event.type !== 'tool/code-dispatch' || data?.name !== 'raven_task' || data.isError !== false
      || typeof args?.action !== 'string' || typeof event.seq !== 'number'
      || args.taskId !== finalState?.taskId) return []
    const rendered = Array.isArray(data.content)
      ? data.content.flatMap(block => typeof block === 'object' && block !== null
        && (block as Record<string, unknown>).type === 'text'
        && typeof (block as Record<string, unknown>).text === 'string'
        ? [(block as Record<string, unknown>).text as string]
        : []).join('\n')
      : ''
    return [{
      action: args.action,
      seq: event.seq,
      rendered,
      generation: typeof item.generation === 'string' ? item.generation : null,
      sessionId: typeof item.sessionId === 'string' ? item.sessionId : null,
    }]
  })
  const lastActionSeq = (action: string) => taskActions
    .filter(item => item.action === action)
    .reduce((latest, item) => Math.max(latest, item.seq), -1)
  const completedAction = taskActions.findLast(item => item.action === 'complete')
  const finalPhase = completedAction === undefined
    ? finalState?.phase
    : completedAction.rendered.includes('completed-with-limits') ? 'completed-with-limits' : 'completed'
  const checkpointCount = Math.max(
    finalState?.checkpoints.length ?? 0,
    taskActions.filter(item => item.action === 'checkpoint').length,
  )
  const selectedStructure = finalState?.selectedSkeleton !== null
    || lastActionSeq('select-structure') > lastActionSeq('steer')
  const stopped = taskActions.findLast(item => item.action === 'stop')
  const resumed = taskActions.findLast(item => item.action === 'resume')
  const completed = taskActions.findLast(item => item.action === 'complete')
  const stopResumeSameTask = stopped !== undefined && resumed !== undefined && completed !== undefined
    && stopped.sessionId !== null && stopped.sessionId === resumed.sessionId && resumed.sessionId === completed.sessionId
    && stopped.generation !== null && resumed.generation !== null && completed.generation !== null
    && stopped.generation !== resumed.generation && resumed.generation === completed.generation
    && stopped.seq < resumed.seq && resumed.seq < completed.seq
  if (finalState === undefined || finalState.taskId !== task.taskId || finalPhase !== task.phase
    || finalState.revision !== task.revision || checkpointCount !== task.checkpoints
    || new Set(allStates.map(state => state.taskId)).size !== task.taskCount
    || JSON.stringify(finalOrigins) !== JSON.stringify(task.sourceOrigins)
    || routeCount !== task.distinctDraftRoutes
    || selectedStructure !== task.selectedStructure
    || stopResumeSameTask !== task.stopResumeSameTask) {
    throw new Error(`${scenarioId} ${condition} Raven Task summary does not match decoded raw states and actions`)
  }
}

export async function verifyBaselineArm(params: {
  scenarioId: string
  condition: string
  arm: Record<string, unknown>
  run: Record<string, unknown>
  scenario: EvaluationScenario
  scenarioBytes: Buffer
  rubricBytes: Buffer
  evaluationRoot: string
  rawRunRoot: string
  rawArchiveFiles: Map<string, Buffer> | undefined
  isProduction: boolean
  eventBytes: Buffer
  modelBytes: Buffer
}): Promise<void> {
  const {
    scenarioId, condition, arm, run, scenario, scenarioBytes, rubricBytes,
    evaluationRoot, rawRunRoot, rawArchiveFiles, isProduction, eventBytes, modelBytes,
  } = params
  const label = `${scenarioId} ${condition}`
  if (typeof arm.modelVisibleWorkspace !== 'string'
    || (!posix.isAbsolute(arm.modelVisibleWorkspace) && !win32.isAbsolute(arm.modelVisibleWorkspace))) {
    throw new Error(`${label} model-visible workspace is invalid`)
  }
  const rawArmRoot = rawArchiveFiles === undefined
    ? undefined
    : await verifyRawArmArchive(
        rawArchiveFiles,
        rawRunRoot,
        scenarioId,
        condition,
        arm,
        scenario,
        scenarioBytes,
        rubricBytes,
        evaluationRoot,
        eventBytes,
        modelBytes,
      )
  if (isProduction) verifyUserTurns(eventBytes, scenario, label)
  const eventCounts = verifyToolIsolation(eventBytes, arm.modelVisibleWorkspace, label)
  const usage = record(arm.usage, `${label} usage`)
  const failures = record(arm.protocolFailures, `${label} protocol failures`)
  if (usage.toolCalls !== eventCounts.toolCalls || usage.ptcNestedCalls !== eventCounts.nestedCalls
    || failures.toolResults !== eventCounts.toolFailures || failures.ptcNested !== eventCounts.nestedFailures) {
    throw new Error(`${label} tool usage does not match Session events`)
  }
  verifyModelRoutes(modelBytes, run, condition, arm, label)
  if (condition !== 'vanilla') {
    const task = record(arm.ravenTask, `${label} Raven Task`)
    if (typeof task.taskId !== 'string') throw new Error(`${label} Task ID is invalid`)
    if (rawArchiveFiles !== undefined && rawArmRoot !== undefined) {
      verifyRawRavenStateSummary(rawArchiveFiles, rawArmRoot, scenarioId, condition, arm, task, eventBytes)
    }
    verifyTaskLifecycle(eventBytes, task.taskId, scenario, label)
  }
}
