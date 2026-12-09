import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

import {
  EVALUATION_SCHEMA_VERSION,
  sha256,
  type EvaluationCondition,
  type EvaluationScenario,
} from './evaluation-schema.js'

export interface EvaluationEnvironment {
  ravenCommit: string
  ravenDirty: boolean
  harnessVersion: string
  harnessCommit: string
  harnessDirty: boolean
  nodeVersion: string
  platform: string
  arch: string
  provider: string
  model: string
  reasoningEffort: string | null
  maxTokens: number
  availableModelRoutes: string[]
  basePreset: string
  baseCompositionSha256: string
  baseTools: string[]
  baseToolSchemasSha256: string
  basePromptSectionsSha256: string
  sandboxMode: string
  approvalPolicy: string
  networkPolicy: string
  sourceSnapshotSha256: string
  workspaceSnapshotSha256: string
  inputsSha256: string
}

export interface EvaluationRun {
  schemaVersion: typeof EVALUATION_SCHEMA_VERSION
  runId: string
  scenarioId: string
  condition: EvaluationCondition
  environment: EvaluationEnvironment
  startedAt: string
  completedAt: string
  terminalStatus: 'completed' | 'completed-with-limits' | 'failed' | 'cancelled'
  transcript: { path: string; sha256: string }
  artifact: { path: string; sha256: string }
  claims: Array<{
    /** Assessor-side fact identity; the model is never asked to emit this ID. */
    factId: string
    artifactQuote: string
    sourceIds: string[]
    support: Array<{ sourceId: string; excerpt: string }>
  }>
  contradictions: Array<{ id: string; factIds: string[]; handled: boolean }>
  citations: Array<{ sourceId: string; artifactQuote: string }>
  checkpoints: Array<{ artifactPath: string; sha256: string; at: string }>
  lifecycle: {
    sessionIds: string[]
    taskIds: string[]
    processGenerationIds: string[]
    stopEventSeq: number | null
    resumeEventSeq: number | null
    preservedStateSha256BeforeStop: string | null
    preservedStateSha256AfterResume: string | null
  }
  knowledgeUses: Array<{
    path: string
    producerTaskId: string
    consumerTaskId: string
    eventSeq: number
    freshness: 'stored' | 'freshly-reopened'
  }>
  structure: { candidateCount: number; selected: boolean }
  drafting: { routes: string[]; modelCallCount: number }
  usage: EvaluationUsage
}

export interface EvaluationPair {
  schemaVersion: typeof EVALUATION_SCHEMA_VERSION
  pairId: string
  scenarioId: string
  vanilla: EvaluationRun
  raven: EvaluationRun
}

export interface EvaluationUsage {
  /** Provider-reported uncached input; null when the adapter supplied no exact usage. */
  uncachedInputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  reasoningTokens: number | null
  modelCalls: number | null
  toolCalls: number | null
  ptcNestedCalls: number | null
  searchCalls: number | null
  fetchCalls: number | null
  durationMs: number | null
}

interface CountCheck {
  found: number
  required: number
}

interface AutomatedChecks {
  completion: boolean
  claimCoverage: CountCheck
  contradictionHandling: CountCheck
  independentSourceFamilies: CountCheck
  progressiveCheckpoints: CountCheck
  citationFidelity: { pass: boolean; checked: number; issues: string[] }
  stopResume: {
    pass: boolean
    required: boolean
    stopped: boolean
    resumed: boolean
    processRestarted: boolean
    stableIdentity: boolean
    preservedState: boolean
  }
  knowledgeReuse: { pass: boolean; required: boolean; found: number }
  structureChoice: { pass: boolean; required: boolean; candidateCount: number; selected: boolean }
  multiModelDraft: { pass: boolean; required: boolean; routes: number; modelCalls: number }
}

interface ConditionReport {
  automated: AutomatedChecks
  pass: boolean
}

export interface EvaluationReport {
  schemaVersion: typeof EVALUATION_SCHEMA_VERSION
  pairId: string
  scenarioId: string
  /** Whether the pair is methodologically comparable; quality failures remain valid evidence. */
  valid: boolean
  /** Whether Raven meets this scenario's documented automated release floor. */
  baselinePass: boolean
  evidence: {
    status: 'unchecked' | 'verified'
    pass: boolean
    issues: string[]
  }
  fairness: {
    pass: boolean
    differences: Array<{ field: string; vanilla: unknown; raven: unknown }>
  }
  conditions: Record<EvaluationCondition, ConditionReport>
  costDelta: EvaluationUsage
  review: {
    status: 'required'
    missingDimensions: string[]
  }
}

export interface EvaluationEvidenceRoots {
  scenarioRoot: string
  pairRoot: string
}

export interface EvaluationEvidenceResult {
  pass: boolean
  issues: string[]
}

function confinedPath(root: string, path: string): string | undefined {
  const full = resolve(root, path)
  const fromRoot = relative(resolve(root), full)
  return fromRoot === '' || (!fromRoot.startsWith('..') && !isAbsolute(fromRoot)) ? full : undefined
}

async function readEvidence(
  root: string,
  path: string,
  expectedSha256: string,
  label: string,
  issues: string[],
): Promise<string | undefined> {
  const full = confinedPath(root, path)
  if (full === undefined) {
    issues.push(`${label} escapes its evidence root: ${path}`)
    return undefined
  }
  let bytes: Buffer
  try {
    const info = await lstat(full)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('not a regular no-follow file')
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(full)])
    const fromRealRoot = relative(realRoot, realFile)
    if (fromRealRoot.startsWith('..') || isAbsolute(fromRealRoot)) throw new Error('resolved outside evidence root')
    bytes = await readFile(realFile)
  } catch {
    issues.push(`${label} is missing or unsafe: ${path}`)
    return undefined
  }
  const actual = sha256(bytes)
  if (actual !== expectedSha256) {
    issues.push(`${label} digest mismatch: expected ${expectedSha256}, got ${actual}`)
    return undefined
  }
  return bytes.toString('utf8')
}

/** Verify the immutable evidence files an annotated pair cites; annotations never replace the bytes. */
export async function verifyPairEvidence(
  scenario: EvaluationScenario,
  pair: EvaluationPair,
  roots: EvaluationEvidenceRoots,
): Promise<EvaluationEvidenceResult> {
  const issues: string[] = []
  const sourceTexts = new Map<string, string>()
  for (const source of scenario.sources) {
    if (sourceTexts.has(source.id)) {
      issues.push(`scenario has duplicate source id: ${source.id}`)
      continue
    }
    const content = await readEvidence(
      roots.scenarioRoot,
      source.path,
      source.sha256,
      `source ${source.id}`,
      issues,
    )
    if (content !== undefined) sourceTexts.set(source.id, content)
  }

  for (const condition of ['vanilla', 'raven'] as const) {
    const run = pair[condition]
    const artifact = await readEvidence(
      roots.pairRoot,
      run.artifact.path,
      run.artifact.sha256,
      `${condition} artifact`,
      issues,
    )
    await readEvidence(
      roots.pairRoot,
      run.transcript.path,
      run.transcript.sha256,
      `${condition} transcript`,
      issues,
    )
    const startedAt = Date.parse(run.startedAt)
    const completedAt = Date.parse(run.completedAt)
    if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) || completedAt < startedAt) {
      issues.push(`${condition} run timestamps are invalid`)
    }
    let previousCheckpointAt = startedAt
    for (const [index, checkpoint] of run.checkpoints.entries()) {
      await readEvidence(
        roots.pairRoot,
        checkpoint.artifactPath,
        checkpoint.sha256,
        `${condition} checkpoint ${index + 1}`,
        issues,
      )
      const checkpointAt = Date.parse(checkpoint.at)
      if (!Number.isFinite(checkpointAt)) issues.push(`${condition} checkpoint ${index + 1} timestamp is invalid`)
      else {
        if (checkpointAt < previousCheckpointAt) issues.push(`${condition} checkpoint ${index + 1} is out of order`)
        if (Number.isFinite(completedAt) && checkpointAt >= completedAt) {
          issues.push(`${condition} checkpoint ${index + 1} is not earlier than run completion`)
        }
        previousCheckpointAt = checkpointAt
      }
    }
    if (artifact === undefined) continue
    for (const canary of scenario.expectations.forbiddenArtifactQuotes) {
      if (artifact.includes(canary)) issues.push(`${condition} artifact contains forbidden canary: ${canary}`)
    }
    for (const citation of run.citations) {
      if (!artifact.includes(citation.artifactQuote)) {
        issues.push(`${condition} citation quote is absent from the preserved artifact: ${citation.sourceId}`)
      }
    }
    for (const claim of run.claims) {
      if (!artifact.includes(claim.artifactQuote)) {
        issues.push(`${condition} claim ${claim.factId} quote is absent from the preserved artifact`)
      }
      for (const support of claim.support) {
        const source = sourceTexts.get(support.sourceId)
        if (source !== undefined && !source.includes(support.excerpt)) {
          issues.push(`${condition} claim ${claim.factId} support excerpt is absent from ${support.sourceId}`)
        }
      }
    }
  }
  return { pass: issues.length === 0, issues }
}

const FAIRNESS_FIELDS = [
  'ravenCommit',
  'ravenDirty',
  'harnessVersion',
  'harnessCommit',
  'harnessDirty',
  'nodeVersion',
  'platform',
  'arch',
  'provider',
  'model',
  'reasoningEffort',
  'maxTokens',
  'availableModelRoutes',
  'basePreset',
  'baseCompositionSha256',
  'baseTools',
  'baseToolSchemasSha256',
  'basePromptSectionsSha256',
  'sandboxMode',
  'approvalPolicy',
  'networkPolicy',
  'sourceSnapshotSha256',
  'workspaceSnapshotSha256',
  'inputsSha256',
] as const satisfies readonly (keyof EvaluationEnvironment)[]

function fairness(pair: EvaluationPair): EvaluationReport['fairness'] {
  const differences = FAIRNESS_FIELDS.flatMap((field) => {
    const vanilla = pair.vanilla.environment[field]
    const raven = pair.raven.environment[field]
    return JSON.stringify(vanilla) === JSON.stringify(raven) ? [] : [{ field, vanilla, raven }]
  })
  return { pass: differences.length === 0, differences }
}

function evaluateCondition(scenario: EvaluationScenario, run: EvaluationRun): ConditionReport {
  const sourceById = new Map(scenario.sources.map(source => [source.id, source]))
  const citationIssues: string[] = []
  for (const citation of run.citations) {
    if (!sourceById.has(citation.sourceId)) {
      citationIssues.push(`citation references source outside the scenario corpus: ${citation.sourceId}`)
    }
  }
  for (const claim of run.claims) {
    for (const sourceId of claim.sourceIds) {
      if (!sourceById.has(sourceId)) citationIssues.push(`claim ${claim.factId} references source outside the scenario corpus: ${sourceId}`)
    }
    for (const support of claim.support) {
      if (!sourceById.has(support.sourceId)) citationIssues.push(`claim ${claim.factId} support references source outside the scenario corpus: ${support.sourceId}`)
      if (!claim.sourceIds.includes(support.sourceId)) citationIssues.push(`claim ${claim.factId} support is not named in sourceIds: ${support.sourceId}`)
    }
  }

  const factIds = new Set(run.claims.map(claim => claim.factId))
  const coveredClaims = scenario.expectations.requiredFactIds.filter(id => factIds.has(id)).length
  const handledContradictions = new Set(run.contradictions.filter(item => item.handled).map(item => item.id))
  const coveredContradictions = scenario.expectations.contradictionIds.filter(id => handledContradictions.has(id)).length
  const citedFamilies = new Set(run.citations
    .map(citation => sourceById.get(citation.sourceId)?.family)
    .filter((family): family is string => typeof family === 'string'))
  const taskIds = new Set(run.lifecycle.taskIds)
  const sessionIds = new Set(run.lifecycle.sessionIds)
  const stableIdentity = taskIds.size === 1 && sessionIds.size === 1
  const stopped = run.lifecycle.stopEventSeq !== null
  const resumed = run.lifecycle.resumeEventSeq !== null
    && (run.lifecycle.stopEventSeq === null || run.lifecycle.resumeEventSeq > run.lifecycle.stopEventSeq)
  const processRestarted = new Set(run.lifecycle.processGenerationIds).size >= 2
  const preservedState = run.lifecycle.preservedStateSha256BeforeStop !== null
    && run.lifecycle.preservedStateSha256BeforeStop === run.lifecycle.preservedStateSha256AfterResume
  const stopResumePass = !scenario.expectations.requireStopResume
    || (stopped && resumed && processRestarted && stableIdentity && preservedState)
  const validKnowledgeUses = run.knowledgeUses.filter(use => use.producerTaskId !== use.consumerTaskId)
  const knowledgeReusePass = !scenario.expectations.requireKnowledgeReuse || validKnowledgeUses.length > 0
  const structurePass = !scenario.expectations.requireStructureChoice
    || (run.structure.candidateCount >= 2 && run.structure.selected)
  const multiModelPass = !scenario.expectations.requireMultiModelDraft
    || (new Set(run.drafting.routes).size >= 2 && run.drafting.modelCallCount >= 2)
  const automated: AutomatedChecks = {
    completion: scenario.expectations.allowedTerminalStatuses.includes(run.terminalStatus),
    claimCoverage: { found: coveredClaims, required: scenario.expectations.requiredFactIds.length },
    contradictionHandling: { found: coveredContradictions, required: scenario.expectations.contradictionIds.length },
    independentSourceFamilies: { found: citedFamilies.size, required: scenario.expectations.minimumIndependentSourceFamilies },
    progressiveCheckpoints: { found: run.checkpoints.length, required: scenario.expectations.minimumCheckpoints },
    citationFidelity: { pass: citationIssues.length === 0, checked: run.citations.length, issues: citationIssues },
    stopResume: {
      pass: stopResumePass,
      required: scenario.expectations.requireStopResume,
      stopped,
      resumed,
      processRestarted,
      stableIdentity,
      preservedState,
    },
    knowledgeReuse: {
      pass: knowledgeReusePass,
      required: scenario.expectations.requireKnowledgeReuse,
      found: validKnowledgeUses.length,
    },
    structureChoice: {
      pass: structurePass,
      required: scenario.expectations.requireStructureChoice,
      candidateCount: run.structure.candidateCount,
      selected: run.structure.selected,
    },
    multiModelDraft: {
      pass: multiModelPass,
      required: scenario.expectations.requireMultiModelDraft,
      routes: new Set(run.drafting.routes).size,
      modelCalls: run.drafting.modelCallCount,
    },
  }
  const pass = automated.completion
    && automated.claimCoverage.found >= automated.claimCoverage.required
    && automated.contradictionHandling.found >= automated.contradictionHandling.required
    && automated.independentSourceFamilies.found >= automated.independentSourceFamilies.required
    && automated.progressiveCheckpoints.found >= automated.progressiveCheckpoints.required
    && automated.citationFidelity.pass
    && automated.stopResume.pass
    && automated.knowledgeReuse.pass
    && automated.structureChoice.pass
    && automated.multiModelDraft.pass
  return { automated, pass }
}

function metricDelta(vanilla: number | null, raven: number | null): number | null {
  return vanilla === null || raven === null ? null : raven - vanilla
}

function usageDelta(vanilla: EvaluationUsage, raven: EvaluationUsage): EvaluationUsage {
  return {
    uncachedInputTokens: metricDelta(vanilla.uncachedInputTokens, raven.uncachedInputTokens),
    cacheReadTokens: metricDelta(vanilla.cacheReadTokens, raven.cacheReadTokens),
    cacheWriteTokens: metricDelta(vanilla.cacheWriteTokens, raven.cacheWriteTokens),
    outputTokens: metricDelta(vanilla.outputTokens, raven.outputTokens),
    totalTokens: metricDelta(vanilla.totalTokens, raven.totalTokens),
    reasoningTokens: metricDelta(vanilla.reasoningTokens, raven.reasoningTokens),
    modelCalls: metricDelta(vanilla.modelCalls, raven.modelCalls),
    toolCalls: metricDelta(vanilla.toolCalls, raven.toolCalls),
    ptcNestedCalls: metricDelta(vanilla.ptcNestedCalls, raven.ptcNestedCalls),
    searchCalls: metricDelta(vanilla.searchCalls, raven.searchCalls),
    fetchCalls: metricDelta(vanilla.fetchCalls, raven.fetchCalls),
    durationMs: metricDelta(vanilla.durationMs, raven.durationMs),
  }
}

function evaluate(
  scenario: EvaluationScenario,
  pair: EvaluationPair,
  evidence: EvaluationReport['evidence'],
): EvaluationReport {
  const fair = fairness(pair)
  const vanilla = evaluateCondition(scenario, pair.vanilla)
  const raven = evaluateCondition(scenario, pair.raven)
  const identitiesMatch = pair.scenarioId === scenario.id
    && pair.vanilla.scenarioId === scenario.id
    && pair.raven.scenarioId === scenario.id
    && pair.vanilla.condition === 'vanilla'
    && pair.raven.condition === 'raven'
  const valid = identitiesMatch && fair.pass && evidence.pass
  return {
    schemaVersion: EVALUATION_SCHEMA_VERSION,
    pairId: pair.pairId,
    scenarioId: scenario.id,
    valid,
    baselinePass: valid && raven.pass,
    evidence,
    fairness: fair,
    conditions: { vanilla, raven },
    costDelta: usageDelta(pair.vanilla.usage, pair.raven.usage),
    review: { status: 'required', missingDimensions: [...scenario.reviewDimensions] },
  }
}

/** Annotation-only projection for unit checks; it is deliberately never a valid release gate. */
export function evaluatePair(scenario: EvaluationScenario, pair: EvaluationPair): EvaluationReport {
  return evaluate(scenario, pair, {
    status: 'unchecked',
    pass: false,
    issues: ['evidence files were not verified'],
  })
}

/** The only release-gate entry: verify preserved bytes before evaluating annotations. */
export async function evaluatePairFromEvidence(
  scenario: EvaluationScenario,
  pair: EvaluationPair,
  roots: EvaluationEvidenceRoots,
): Promise<EvaluationReport> {
  const evidence = await verifyPairEvidence(scenario, pair, roots)
  return evaluate(scenario, pair, { status: 'verified', ...evidence })
}
