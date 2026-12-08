import { Buffer } from 'node:buffer'

import { insightCandidateRecall } from './analysis.js'
import {
  EMPTY_SOURCE_POLICY,
  GROUNDING_POLICIES,
  OUTCOMES,
  RAVEN_LIMITS,
  RAVEN_SCHEMA_VERSION,
  RAVEN_STAGES,
  STRUCTURE_MODES,
  type DraftGenerator,
  type GroundingPolicy,
  type RavenCheckpointRecord,
  type RavenDispatchResult,
  type RavenExecution,
  type RavenLimitation,
  type RavenOutcome,
  type RavenSourceRecord,
  type RavenStage,
  type RavenTaskState,
  type RavenVerificationScope,
  RavenError,
  RavenTypeError,
  type SourceSearcher,
  type SourceVerifier,
  type StructureMode,
} from './domain.js'
import {
  appendLimitations,
  checkSources,
  limitationCapIssue,
  parseClaims,
  parseLimitations,
  parseSourcePolicy,
  parseSources,
  propagateSourceChecks,
  relevantSources,
  sourcePolicyViolation,
  validateArtifactCitations,
} from './engine-evidence.js'
import {
  assertOnlyKeys,
  boundedText,
  compactError,
  member,
  optionalArray,
  optionalBoundedText,
  optionalNonnegativeInteger,
  record,
  requireActiveTask,
  requiredArray,
  requiredText,
  requireTask,
  sha256,
  stableId,
} from './engine-input.js'
import {
  draftRecoveryIssues,
  executeDraft,
  markDraftRecovery,
  outstandingDraftRecovery,
  renderArtifact,
  renderLeads,
  renderSynthesis,
  renderVariants,
  type RavenDraftLimits,
} from './engine-render.js'
import {
  executeSelectStructure,
  executeStructure,
  executeSynthesize,
  selectedStructureIssue,
  structureRecoveryIssues,
  summaryDebtIssues,
} from './engine-structure.js'
import { layoutProse, proseLayoutReport, type ProseLayoutOptions, type ProseLayoutReport } from './prose.js'
import { renderWikiPages } from './wiki.js'

export { formatDraftRoute, parseDraftRoute } from './route.js'
export { renderArtifact, renderLeads, renderSynthesis, renderVariants }
export { draftRecoveryIssues, outstandingDraftRecovery, type RavenDraftLimits }

/** Deployment-owned discovery bounds, read per call so a settings change needs no restart. */
export interface RavenSearchLimits {
  readonly maxQueries: number
  readonly maxResults: number
}

interface RavenEngineOptions {
  readonly now: () => string
  readonly sourceVerifier: SourceVerifier
  readonly sourceSearcher?: SourceSearcher
  readonly searchLimits?: () => RavenSearchLimits
  readonly draftGenerator?: DraftGenerator
  readonly draftLimits?: () => RavenDraftLimits
  readonly proseLayout?: () => ProseLayoutOptions
}

const NO_SEARCHER: SourceSearcher = {
  search: () => Promise.resolve({
    leads: [],
    failures: [],
    truncated: false,
    notes: [],
    unavailable: 'this Raven deployment composed no Lead discovery seam',
  }),
}

const DEFAULT_SEARCH_LIMITS: RavenSearchLimits = {
  maxQueries: RAVEN_LIMITS.searchQueries,
  maxResults: RAVEN_LIMITS.searchResults,
}

const DEFAULT_PROSE_LAYOUT: ProseLayoutOptions = { layout: 'sentence-per-line', format: 'markdown' }

const VERIFICATION_SCOPE: RavenVerificationScope = {
  artifactFingerprint: 'verified',
  registeredArtifactReferences: 'checked',
  undeclaredAssertions: 'not-assessed',
  semanticEntailment: 'not-assessed',
}

export interface RavenEngine {
  dispatch(
    previous: RavenTaskState | null,
    input: unknown,
    execution: RavenExecution,
  ): Promise<RavenDispatchResult>
}

export const ACTION_FIELDS: Record<string, readonly string[]> = {
  start: ['action', 'outcome', 'request', 'grounding', 'sourcePolicy', 'structureMode'],
  discover: ['action', 'taskId', 'queries'],
  synthesize: ['action', 'taskId', 'scope', 'purpose', 'claimIds', 'insights'],
  structure: ['action', 'taskId', 'candidates', 'battle', 'recommendation'],
  'select-structure': ['action', 'taskId', 'chosenBy', 'candidateIds', 'hybrid', 'rationale'],
  draft: ['action', 'taskId', 'sectionId', 'instruction', 'routes'],
  checkpoint: ['action', 'taskId', 'stage', 'summary', 'artifact', 'sources', 'claims', 'failures'],
  steer: ['action', 'taskId', 'correction', 'sourcePolicy', 'structureMode'],
  complete: ['action', 'taskId', 'artifact'],
  status: ['action', 'taskId', 'insightOffset'],
  inspect: ['action', 'taskId', 'insightIds'],
  stop: ['action', 'taskId', 'reason'],
  resume: ['action', 'taskId'],
  export: ['action', 'taskId', 'title', 'tags', 'init'],
}

function defaultGrounding(outcome: RavenOutcome): GroundingPolicy {
  return outcome === 'research' || outcome === 'academic-writing' ? 'required' : 'optional'
}

function taskId(sessionId: string, ordinal: number): string {
  return `rvn-${sha256(sessionId).slice(7, 19)}-${ordinal}`
}

function checkpointId(task: string, revision: number): string {
  return `${task}-cp-r${revision}`
}

function nextCheckpointOrdinal(checkpoints: readonly RavenCheckpointRecord[]): number {
  return (checkpoints.at(-1)?.ordinal ?? 0) + 1
}

function admitCheckpoint(
  state: RavenTaskState,
  addition: RavenCheckpointRecord,
  reserve: number,
): { checkpoints: RavenCheckpointRecord[]; issues: string[] } {
  const checkpoints = [...state.checkpoints]
  const issues: string[] = []
  let trimmed = 0
  while (checkpoints.length + 1 + reserve > RAVEN_LIMITS.checkpoints && checkpoints.length > 1) {
    checkpoints.splice(1, 1)
    trimmed += 1
  }
  checkpoints.push(addition)
  if (trimmed > 0) {
    issues.push(
      `${trimmed} older Checkpoint descriptor(s) were trimmed to stay inside the maximum of`
      + ` ${RAVEN_LIMITS.checkpoints}; the first Checkpoint and every later one are retained,`
      + ' and the trimmed Artifacts remain in their original tool results.',
    )
  }
  return { checkpoints, issues }
}

function storedArtifact(value: unknown, layout: ProseLayoutOptions): {
  readonly text: string
  readonly report: ProseLayoutReport
} {
  const submitted = boundedText(value, 'artifact', RAVEN_LIMITS.artifactChars)
  const text = layoutProse(submitted, layout)
  if (text.length > RAVEN_LIMITS.artifactChars) {
    throw new RavenTypeError(
      'limit-exceeded',
      `artifact must be at most ${RAVEN_LIMITS.artifactChars} characters after the Prose Layout`
      + ' puts one sentence on each line; shorten it rather than packing sentences together',
    )
  }
  return { text, report: proseLayoutReport(submitted, layout) }
}

function assertStateBudget(state: RavenTaskState, maximum: number): void {
  const bytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
  if (bytes > maximum) {
    throw new RavenError(
      'limit-exceeded',
      `Raven Task state would occupy ${bytes} bytes, above this mutation's durable snapshot budget of`
      + ` ${maximum} (${RAVEN_LIMITS.stateBytes} total with`
      + ` ${RAVEN_LIMITS.stateCompletionReserveBytes} reserved for Completion).`
      + ' Shorten or split Sources, Claims, Insight Candidates, Skeletons, Structure Battles, excerpts, corrections, or Limitations',
    )
  }
}

export function createRavenEngine(options: RavenEngineOptions): RavenEngine {
  const dispatchUnchecked: RavenEngine['dispatch'] = async (previous, input, execution) => {
    execution.signal.throwIfAborted()
    const args = record(input, 'Raven action')
    const action = requiredText(args.action, 'action')
    const allowedFields = ACTION_FIELDS[action]
    if (allowedFields === undefined) throw new RavenTypeError('unsupported-action', `Unsupported Raven action: ${action}`)
    assertOnlyKeys(args, allowedFields, `Raven ${action} action`)

    if (action === 'start') {
      if (previous?.phase === 'active') {
        throw new RavenError('task-already-active', `Raven Task ${previous.taskId} is already active`)
      }
      const outcome = member<RavenOutcome>(args.outcome, OUTCOMES, 'outcome')
      const request = boundedText(args.request, 'request', RAVEN_LIMITS.requestChars)
      const grounding = args.grounding === undefined
        ? defaultGrounding(outcome)
        : member<GroundingPolicy>(args.grounding, GROUNDING_POLICIES, 'grounding')
      if (grounding === 'none' && defaultGrounding(outcome) === 'required') {
        throw new RavenError('invalid-value', `a ${outcome} Task cannot disable its evidence floor; use grounding=optional or start a general-writing Task`)
      }
      const sourcePolicy = parseSourcePolicy(args.sourcePolicy, EMPTY_SOURCE_POLICY)
      const structureMode = args.structureMode === undefined
        ? 'skip'
        : member<StructureMode>(args.structureMode, STRUCTURE_MODES, 'structureMode')
      const ordinal = (previous?.ordinal ?? 0) + 1
      const at = options.now()
      const state: RavenTaskState = {
        schemaVersion: RAVEN_SCHEMA_VERSION,
        taskId: taskId(execution.sessionId, ordinal),
        ordinal,
        outcome,
        request,
        grounding,
        sourcePolicy,
        structureMode,
        phase: 'active',
        revision: 1,
        steeringRevision: 0,
        steering: [],
        checkpoints: [],
        sources: [],
        claims: [],
        insightCandidates: [],
        syntheses: [],
        structureRounds: [],
        selectedSkeleton: null,
        limitations: [],
        latestArtifact: null,
        draftRecovery: null,
        verification: null,
        finalArtifactSha256: null,
        startedAt: at,
        updatedAt: at,
      }
      return {
        status: 'active',
        state,
        message: `Started Raven Task ${state.taskId} for ${state.outcome}.`,
        issues: args.structureMode === undefined
          ? ['structureMode was omitted, so this Task uses the backward-compatible skip path; substantive long-form writing should explicitly choose collaborative or autonomous.']
          : [],
      }
    }

    if (action === 'status') {
      if (previous === null) throw new RavenError('task-not-found', 'No Raven Task exists in this session')
      if (args.taskId !== undefined && requiredText(args.taskId, 'taskId') !== previous.taskId) {
        throw new RavenError('task-not-found', `Raven Task ${String(args.taskId)} was not found in this session`)
      }
      const insightOffset = optionalNonnegativeInteger(args.insightOffset, 'insightOffset')
      const recall = insightCandidateRecall(
        previous.claims,
        previous.insightCandidates,
        RAVEN_LIMITS.insightInspectionIds,
        insightOffset,
      )
      const latestStructure = previous.structureRounds.at(-1)
      const currentStudio = previous.selectedSkeleton === null
        && previous.structureMode !== 'skip'
        && latestStructure?.steeringRevision === previous.steeringRevision
        ? latestStructure
        : undefined
      return {
        status: previous.phase,
        state: previous,
        message: `Raven Task ${previous.taskId} is ${previous.phase}.`,
        issues: [...summaryDebtIssues(previous), ...structureRecoveryIssues(previous), ...draftRecoveryIssues(previous)],
        ...(previous.insightCandidates.length === 0 ? {} : { recall }),
        ...(previous.selectedSkeleton === null ? {} : { selection: previous.selectedSkeleton }),
        ...(currentStudio === undefined ? {} : { studio: currentStudio }),
        ...(previous.checkpoints.length === 0 ? {} : { verificationScope: VERIFICATION_SCOPE }),
      }
    }

    if (action === 'inspect') {
      const state = requireTask(previous, args.taskId)
      const insightIds = requiredArray(args.insightIds, 'insightIds')
        .map((insightId, index) => stableId(insightId, `insightIds[${index}]`))
      if (insightIds.length === 0) {
        throw new RavenTypeError('invalid-value', 'insightIds must name at least one Insight Candidate')
      }
      if (insightIds.length > RAVEN_LIMITS.insightInspectionIds) {
        throw new RavenTypeError(
          'limit-exceeded',
          `insightIds may name at most ${RAVEN_LIMITS.insightInspectionIds} Insight Candidates per inspection`,
        )
      }
      if (new Set(insightIds).size !== insightIds.length) {
        throw new RavenError('evidence-conflict', 'insightIds contains duplicate Insight Candidate IDs')
      }
      const byId = new Map(state.insightCandidates.map(candidate => [candidate.insightId, candidate]))
      const candidates = insightIds.map((insightId) => {
        const candidate = byId.get(insightId)
        if (candidate === undefined) {
          throw new RavenError('evidence-conflict', `inspect references unknown Insight Candidate ${insightId}`)
        }
        return candidate
      })
      return {
        status: state.phase,
        state,
        message: `Raven Task ${state.taskId}: inspected ${candidates.length} Insight Candidate(s).`,
        issues: summaryDebtIssues(state),
        inspection: { candidates },
      }
    }

    if (action === 'discover') {
      const state = requireActiveTask(previous, args.taskId)
      const limits = options.searchLimits?.() ?? DEFAULT_SEARCH_LIMITS
      const maxQueries = limits.maxQueries > 0 ? limits.maxQueries : RAVEN_LIMITS.searchQueries
      const maxResults = limits.maxResults > 0 ? limits.maxResults : RAVEN_LIMITS.searchResults
      const raw = optionalArray(args.queries, 'queries')
      if (raw.length === 0) throw new RavenTypeError('invalid-value', 'queries must contain at least one query')
      if (raw.length > maxQueries) {
        throw new RavenTypeError(
          'limit-exceeded',
          `queries must contain at most ${maxQueries} ${maxQueries === 1 ? 'query' : 'queries'};`
          + ' issue complementary queries in one call rather than one query per call',
        )
      }
      const queries = [...new Set(raw.map((query, index) =>
        boundedText(query, `queries[${index}]`, RAVEN_LIMITS.searchQueryChars)))]
      const outcome = await (options.sourceSearcher ?? NO_SEARCHER).search({ queries, maxResults }, execution.signal)
      execution.signal.throwIfAborted()
      const at = options.now()
      const discovered: Omit<RavenLimitation, 'limitationId' | 'createdAt'>[] = []
      if (outcome.unavailable !== undefined) {
        discovered.push({
          kind: 'tool',
          detail: `Lead discovery is unavailable: ${outcome.unavailable}`.slice(0, RAVEN_LIMITS.limitationDetailChars),
        })
      }
      for (const failure of outcome.failures) {
        discovered.push({
          kind: 'tool',
          detail: `Lead discovery query "${failure.query}" failed: ${failure.detail}`
            .slice(0, RAVEN_LIMITS.limitationDetailChars),
        })
      }
      const appendedDiscovery = appendLimitations(state.limitations, discovered, at)
      const limitations = appendedDiscovery.limitations
      const changed = limitations.length !== state.limitations.length
      const next: RavenTaskState = changed
        ? { ...state, limitations, revision: state.revision + 1, updatedAt: at }
        : state
      const issues: string[] = [
        'Leads are not Sources: open each Lead and record a verbatim excerpt before it can support a Claim.',
        ...limitationCapIssue(appendedDiscovery.dropped),
      ]
      if (outcome.failures.length > 0) {
        issues.push(
          `${outcome.failures.length} quer${outcome.failures.length === 1 ? 'y' : 'ies'} failed and are recorded as Limitations;`
          + ' a query that could not run is not evidence that nothing exists',
        )
      }
      if (outcome.truncated) {
        issues.push('the candidate list was truncated; narrow or re-aim the queries instead of treating the visible set as exhaustive')
      }
      if (outcome.leads.length === 0 && outcome.unavailable === undefined && outcome.failures.length === 0) {
        issues.push('no candidate was returned; rephrase or widen the queries, and record a coverage failure only after searching for material that would exist if the claim were true')
      }
      const message = outcome.unavailable === undefined
        ? `Raven Task ${state.taskId}: ${outcome.leads.length} Lead(s) from ${queries.length} quer${queries.length === 1 ? 'y' : 'ies'}.`
        : `Lead discovery did not run for Raven Task ${state.taskId}.`
      return {
        status: 'active',
        state: next,
        message,
        issues,
        leads: outcome,
      }
    }

    if (action === 'synthesize') {
      return executeSynthesize(requireActiveTask(previous, args.taskId), args, options.now(), markDraftRecovery)
    }

    if (action === 'structure') {
      return executeStructure(requireActiveTask(previous, args.taskId), args, options.now())
    }

    if (action === 'select-structure') {
      return executeSelectStructure(requireActiveTask(previous, args.taskId), args, options.now(), markDraftRecovery)
    }

    if (action === 'draft') {
      return executeDraft(requireActiveTask(previous, args.taskId), args, options, execution)
    }

    if (action === 'stop') {
      const state = requireTask(previous, args.taskId)
      if (state.phase === 'stopped') {
        return {
          status: 'stopped',
          state,
          message: `Raven Task ${state.taskId} is already stopped; its Checkpoints and evidence remain available.`,
          issues: [],
        }
      }
      if (state.phase !== 'active') throw new RavenError('task-phase', `Raven Task ${state.taskId} is ${state.phase}`)
      if (args.reason !== undefined) boundedText(args.reason, 'reason', RAVEN_LIMITS.limitationDetailChars)
      const next: RavenTaskState = {
        ...state,
        phase: 'stopped',
        revision: state.revision + 1,
        updatedAt: options.now(),
      }
      return {
        status: 'stopped',
        state: next,
        message: `Stopped Raven Task ${state.taskId}; its identity, Checkpoints, evidence, and Artifact are preserved.`,
        issues: [],
        ...(state.latestArtifact === null
          ? {}
          : { renderedArtifact: renderArtifact(state.latestArtifact, state.sources, state.claims, state.insightCandidates) }),
      }
    }

    if (action === 'export') {
      const state = requireTask(previous, args.taskId)
      if (state.latestArtifact === null) {
        return {
          status: 'needs-revision',
          state,
          message: `Raven Task ${state.taskId} has no Artifact to export yet.`,
          issues: ['publish a Checkpoint before exporting the Task to a wiki'],
        }
      }
      const title = optionalBoundedText(args.title, 'title', RAVEN_LIMITS.summaryChars)
        ?? state.request.split('\n')[0]?.slice(0, 120)
        ?? state.taskId
      const tags = optionalArray(args.tags, 'tags').map((raw) => {
        const tag = requiredText(raw, 'tags[]')
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(tag)) {
          throw new RavenTypeError('invalid-value', 'tags[] must be lowercase letters, digits, or hyphens and appear in the wiki taxonomy')
        }
        return tag
      })
      if (args.init !== undefined && typeof args.init !== 'boolean') {
        throw new RavenTypeError('invalid-value', 'init must be a boolean')
      }
      const wiki = renderWikiPages(
        state,
        renderArtifact(state.latestArtifact, state.sources, state.claims, state.insightCandidates),
        {
          title,
          tags: tags.length > 0 ? tags : [state.outcome],
          init: args.init === true,
          at: options.now(),
        },
      )
      return {
        status: state.phase === 'active' ? 'active' : state.phase,
        state,
        message: `Exported Raven Task ${state.taskId} as ${wiki.pages.length} llm-wiki page(s); write them and append the log entry.`,
        issues: [],
        ...(state.phase === 'completed' || state.phase === 'completed-with-limits'
          ? { verificationScope: VERIFICATION_SCOPE }
          : {}),
        wiki,
      }
    }

    if (action === 'resume') {
      const state = requireTask(previous, args.taskId)
      if (state.phase === 'active') {
        return {
          status: 'active',
          state,
          message: `Raven Task ${state.taskId} is already active.`,
          issues: [],
        }
      }
      if (state.phase !== 'stopped') throw new RavenError('task-phase', `Raven Task ${state.taskId} is ${state.phase}`)
      const next: RavenTaskState = {
        ...state,
        phase: 'active',
        revision: state.revision + 1,
        updatedAt: options.now(),
      }
      return {
        status: 'active',
        state: next,
        message: `Resumed Raven Task ${state.taskId} from its preserved Checkpoint.`,
        issues: [],
      }
    }

    if (action === 'steer') {
      const state = requireActiveTask(previous, args.taskId)
      const correction = boundedText(args.correction, 'correction', RAVEN_LIMITS.correctionChars)
      if (state.steering.length >= RAVEN_LIMITS.steeringRevisions) {
        throw new RavenError('limit-exceeded', `Raven Task may retain at most ${RAVEN_LIMITS.steeringRevisions} Steering Revisions`)
      }
      const at = options.now()
      const steeringRevision = state.steeringRevision + 1
      const sourcePolicy = parseSourcePolicy(args.sourcePolicy, state.sourcePolicy)
      const structureMode = args.structureMode === undefined
        ? state.structureMode
        : member<StructureMode>(args.structureMode, STRUCTURE_MODES, 'structureMode')
      const sources = args.sourcePolicy === undefined
        ? state.sources
        : state.sources.map((source): RavenSourceRecord => {
            const violation = sourcePolicyViolation(source, sourcePolicy)
            if (violation === undefined) {
              const wasPolicyExcluded = source.check.status === 'unavailable'
                && source.check.detail?.startsWith('Task Source Policy excludes ') === true
              return wasPolicyExcluded ? { ...source, check: { status: 'unchecked' } } : source
            }
            return {
              ...source,
              check: {
                status: 'unavailable',
                checkedAt: at,
                detail: `Task Source Policy excludes ${source.resource.origin} resource ${source.resource.uri}: ${violation}`,
              },
            }
          })
      const propagated = args.sourcePolicy === undefined
        ? { claims: [...state.claims], limitations: [...state.limitations], droppedLimitations: 0 }
        : propagateSourceChecks(state.claims, state.limitations, sources, at)
      const next: RavenTaskState = {
        ...state,
        revision: state.revision + 1,
        steeringRevision,
        steering: [...state.steering, {
          revision: steeringRevision,
          correction,
          createdAt: at,
          ...(args.sourcePolicy === undefined ? {} : { sourcePolicy }),
          ...(args.structureMode === undefined ? {} : { structureMode }),
        }],
        sourcePolicy,
        structureMode,
        selectedSkeleton: null,
        draftRecovery: null,
        sources,
        claims: propagated.claims,
        limitations: propagated.limitations,
        verification: null,
        finalArtifactSha256: null,
        updatedAt: at,
      }
      return {
        status: 'active',
        state: next,
        message: `Applied Steering Revision ${steeringRevision} to Raven Task ${state.taskId}; continue the same Task.`,
        issues: limitationCapIssue(propagated.droppedLimitations),
      }
    }

    if (action === 'checkpoint') {
      const state = requireActiveTask(previous, args.taskId)
      const at = options.now()
      const stage = member<RavenStage>(args.stage, RAVEN_STAGES, 'stage')
      const proseStage = stage === 'draft' || stage === 'verify' || stage === 'refine'
      const structureIssue = selectedStructureIssue(state)
      if (structureIssue !== undefined && proseStage) throw new RavenError('task-phase', structureIssue)
      const draftRecoveryIssue = draftRecoveryIssues(state)[0]
      if (draftRecoveryIssue !== undefined && proseStage) throw new RavenError('task-phase', draftRecoveryIssue)
      const summary = boundedText(args.summary, 'summary', RAVEN_LIMITS.summaryChars)
      const layout = options.proseLayout?.() ?? DEFAULT_PROSE_LAYOUT
      const stored = storedArtifact(args.artifact, layout)
      const artifact = stored.text
      const artifactSha256 = sha256(artifact)
      const parsedSources = parseSources(args.sources, state.sources, at)
      const knownSourceIds = new Set(parsedSources.map(source => source.sourceId))
      const claims = parseClaims(args.claims, state.claims, knownSourceIds, state.insightCandidates)
      const parsedLimitations = parseLimitations(args.failures, state.limitations, knownSourceIds, at)
      const limitations = parsedLimitations.limitations
      validateArtifactCitations(artifact, parsedSources, claims)
      const relevant = relevantSources(artifact, parsedSources, claims)
      const verified = await checkSources(
        options.sourceVerifier,
        parsedSources,
        relevant,
        state.sourcePolicy,
        artifactSha256,
        at,
        execution,
      )
      const unverified = verified.sources.filter(source => relevant.some(candidate => candidate.sourceId === source.sourceId)
        && source.check.status !== 'reachable')
      if (unverified.length > 0) {
        const propagated = propagateSourceChecks(claims, limitations, verified.sources, at)
        const checkedState: RavenTaskState = {
          ...state,
          revision: state.revision + 1,
          sources: verified.sources,
          claims: propagated.claims,
          limitations: propagated.limitations,
          verification: null,
          finalArtifactSha256: null,
          updatedAt: at,
        }
        return {
          status: 'needs-revision',
          state: checkedState,
          message: `Raven Task ${state.taskId} cannot publish an externally grounded Checkpoint yet;`
            + ' the submitted Sources, Claims, and Limitations were retained, so resend only the repaired evidence and the Artifact.',
          issues: [
            ...unverified.map((source) => {
              const detail = source.check.status === 'unchecked'
                ? 'source was not checked'
                : source.check.detail ?? `source check was ${source.check.status}`
              return `source ${source.sourceId} failed evidence verification: ${detail}`
            }),
            ...limitationCapIssue(parsedLimitations.dropped + propagated.droppedLimitations),
            ...summaryDebtIssues(state),
          ],
        }
      }
      const sources = verified.sources
      const propagated = propagateSourceChecks(claims, limitations, sources, at)
      const revision = state.revision + 1
      const recordsResearchRecovery = (stage === 'read' || stage === 'analyze')
        && ((Array.isArray(args.sources) && args.sources.length > 0)
          || (Array.isArray(args.claims) && args.claims.length > 0))
      const admitted = admitCheckpoint(state, {
        checkpointId: checkpointId(state.taskId, revision),
        ordinal: nextCheckpointOrdinal(state.checkpoints),
        stage,
        summary,
        artifactSha256,
        artifactChars: artifact.length,
        steeringRevision: state.steeringRevision,
        ...(state.selectedSkeleton === null
          ? {}
          : { selectedStructureRevision: state.selectedSkeleton.selectedAtRevision }),
        createdAt: at,
        proseLayout: layout.layout,
      }, 1)
      const next: RavenTaskState = {
        ...state,
        revision,
        checkpoints: admitted.checkpoints,
        sources,
        claims: propagated.claims,
        limitations: propagated.limitations,
        latestArtifact: artifact,
        draftRecovery: recordsResearchRecovery
          ? markDraftRecovery(state, 'research', revision)
          : state.draftRecovery,
        verification: null,
        finalArtifactSha256: null,
        updatedAt: at,
      }
      return {
        status: 'active',
        state: next,
        message: `Published Raven Checkpoint ${admitted.checkpoints.at(-1)?.ordinal ?? 0} for ${state.taskId}; registered Claims and Source references were checked, but undeclared assertions and semantic entailment were not assessed.`,
        issues: [
          ...admitted.issues,
          ...limitationCapIssue(parsedLimitations.dropped + propagated.droppedLimitations),
          ...summaryDebtIssues(state),
        ],
        verificationScope: VERIFICATION_SCOPE,
        renderedArtifact: renderArtifact(artifact, sources, propagated.claims, state.insightCandidates),
        ...(stored.report.changed
          ? {
              relaidArtifact: {
                sourceLines: stored.report.sourceLines,
                laidOutLines: stored.report.laidOutLines,
              },
            }
          : {}),
      }
    }

    if (action === 'complete') {
      const state = requireActiveTask(previous, args.taskId)
      const layout = options.proseLayout?.() ?? DEFAULT_PROSE_LAYOUT
      const stored = storedArtifact(args.artifact, layout)
      const artifact = stored.text
      const artifactSha256 = sha256(artifact)
      const issues: string[] = []
      const structureIssue = selectedStructureIssue(state)
      if (structureIssue !== undefined) issues.push(structureIssue)
      issues.push(...draftRecoveryIssues(state))
      if (state.checkpoints.length === 0) issues.push('publish at least one useful Checkpoint before Completion')
      const latestCheckpoint = state.checkpoints.at(-1)
      if (latestCheckpoint !== undefined && latestCheckpoint.steeringRevision !== state.steeringRevision) {
        issues.push('publish a Checkpoint that applies the latest Steering Revision before Completion')
      }
      if (state.selectedSkeleton !== null
        && latestCheckpoint?.selectedStructureRevision !== state.selectedSkeleton.selectedAtRevision) {
        issues.push('publish a Checkpoint drafted from the current selected argument architecture before Completion')
      }
      if (latestCheckpoint !== undefined && latestCheckpoint.artifactSha256 !== artifactSha256) {
        const storedLayout = latestCheckpoint.proseLayout ?? 'as-written'
        issues.push(storedLayout === layout.layout
          ? 'the exact latest Checkpoint Artifact must be completed; publish substantive final edits as a new Checkpoint first'
          : `the Prose Layout changed from ${storedLayout} to ${layout.layout} after Checkpoint ${latestCheckpoint.ordinal},`
            + ' so the stored bytes no longer match; publish one Checkpoint under the current layout and complete those bytes')
      }
      try {
        validateArtifactCitations(artifact, state.sources, state.claims)
      } catch (error) {
        issues.push(compactError(error))
      }
      const checkBySourceId = new Map(state.sources.map(source => [source.sourceId, source.check]))
      const verifiedMaterialClaims = state.claims.filter(claim => claim.kind === 'external'
        && claim.importance === 'material'
        && (claim.disposition === 'supported' || claim.disposition === 'qualified')
        && claim.sourceIds.some(sourceId => checkBySourceId.get(sourceId)?.status === 'reachable'))
      if (state.grounding === 'required' && verifiedMaterialClaims.length === 0) {
        issues.push('grounding-required Completion needs at least one verified material external Claim; zero valid research remains active')
      }
      if (issues.length > 0) {
        return {
          status: 'needs-revision',
          state,
          message: `Raven Task ${state.taskId} is not ready for Completion.`,
          issues: [...issues, ...summaryDebtIssues(state)],
        }
      }

      const at = options.now()
      const relevant = relevantSources(artifact, state.sources, state.claims)
      const verified = await checkSources(
        options.sourceVerifier,
        state.sources,
        relevant,
        state.sourcePolicy,
        artifactSha256,
        at,
        execution,
      )
      const unusable = verified.sources.filter(source => relevant.some(candidate => candidate.sourceId === source.sourceId)
        && source.check.status !== 'reachable')
      if (unusable.length > 0) {
        const propagated = propagateSourceChecks(state.claims, state.limitations, verified.sources, at)
        const checkedState: RavenTaskState = {
          ...state,
          revision: state.revision + 1,
          sources: verified.sources,
          claims: propagated.claims,
          limitations: propagated.limitations,
          verification: verified.receipt,
          finalArtifactSha256: null,
          updatedAt: at,
        }
        return {
          status: 'needs-revision',
          state: checkedState,
          message: `Raven Task ${state.taskId} has broken or unverifiable Source references.`,
          issues: [
            ...unusable.map((source) => {
              const detail = source.check.status === 'unchecked'
                ? 'source was not checked'
                : source.check.detail ?? `source check was ${source.check.status}`
              return `source ${source.sourceId} failed remote verification: ${detail}`
            }),
            ...limitationCapIssue(propagated.droppedLimitations),
            ...summaryDebtIssues(state),
          ],
        }
      }

      const propagated = propagateSourceChecks(state.claims, state.limitations, verified.sources, at)
      const hasDeferredClaims = propagated.claims.some(claim => claim.disposition === 'deferred')
      const phase = verified.receipt.unavailable > 0 || propagated.limitations.length > 0 || hasDeferredClaims
        ? 'completed-with-limits'
        : 'completed'
      const revision = state.revision + 1
      const admitted = admitCheckpoint(state, {
        checkpointId: checkpointId(state.taskId, revision),
        ordinal: nextCheckpointOrdinal(state.checkpoints),
        stage: 'verify',
        summary: phase === 'completed'
          ? 'Verified registered Claim references and final Artifact bytes.'
          : 'Final Artifact bytes with registered-Claim verification limits.',
        artifactSha256,
        artifactChars: artifact.length,
        steeringRevision: state.steeringRevision,
        ...(state.selectedSkeleton === null
          ? {}
          : { selectedStructureRevision: state.selectedSkeleton.selectedAtRevision }),
        createdAt: at,
        proseLayout: layout.layout,
      }, 0)
      const completed: RavenTaskState = {
        ...state,
        phase,
        revision,
        checkpoints: admitted.checkpoints,
        sources: verified.sources,
        claims: propagated.claims,
        limitations: propagated.limitations,
        latestArtifact: artifact,
        verification: verified.receipt,
        finalArtifactSha256: artifactSha256,
        updatedAt: at,
      }
      return {
        status: phase,
        state: completed,
        message: (phase === 'completed'
          ? `Completed Raven Task ${state.taskId} with verified registered Claim and Source references.`
          : `Completed Raven Task ${state.taskId} with explicit registered-Claim verification limits.`)
          + ' Raven did not assess undeclared assertions or semantic entailment.',
        issues: phase === 'completed'
          ? [...admitted.issues, ...summaryDebtIssues(state)]
          : [
              ...admitted.issues,
              ...summaryDebtIssues(state),
              ...propagated.limitations.map(item => item.detail),
              ...(verified.receipt.unavailable === 0
                ? []
                : [`${verified.receipt.unavailable} Source reference(s) could not be remotely verified`]),
              ...(hasDeferredClaims ? ['one or more Claims remain deferred'] : []),
            ],
        verificationScope: VERIFICATION_SCOPE,
        renderedArtifact: renderArtifact(artifact, verified.sources, propagated.claims, state.insightCandidates),
      }
    }

    throw new RavenTypeError('unsupported-action', `Unsupported Raven action: ${action}`)
  }

  return {
    async dispatch(previous, input, execution) {
      const result = await dispatchUnchecked(previous, input, execution)
      const changed = previous === null
        || previous.taskId !== result.state.taskId
        || previous.revision !== result.state.revision
      if (changed) {
        const action = (input as Record<string, unknown>).action
        const maximum = action === 'complete'
          ? RAVEN_LIMITS.stateBytes
          : RAVEN_LIMITS.stateBytes - RAVEN_LIMITS.stateCompletionReserveBytes
        assertStateBudget(result.state, maximum)
      }
      return result
    },
  }
}
