import { Buffer } from 'node:buffer'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-session'
import type { SessionEventMap } from '@deepseek-ai/dsh-session/types'
import { installSettingsSection } from '@deepseek-ai/dsh-settings'
import * as SystemPromptModule from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

import { decodeRavenTaskState } from './codec.js'
import { Config, RAVEN_SETTINGS_NAMESPACE, type RavenConfig, type RavenRole } from './config.js'
import {
  RAVEN_LIMITS,
  RavenError,
  type RavenDraftRoute,
  type RavenTaskState,
} from './domain.js'
import {
  createRavenEngine,
  parseDraftRoute,
  renderArtifact,
  type RavenDraftLimits,
  type RavenEngine,
  type RavenSearchLimits,
} from './engine.js'
import {
  asRecord,
  normalizeSourceRepresentations,
  resolveInspectionCallIds,
} from './plugin-inspection.js'
import {
  activeTaskContext,
  guidanceContext,
  renderToolValue,
  renderWorkspaceValue,
  taskRecoveryHint,
  type RavenToolValue,
  type RavenWorkspaceToolValue,
  type TeamMembershipLike,
} from './plugin-render.js'
import {
  draftGenerator,
  sourceSearcher,
  sourceVerifier,
  webCapabilityAdvice,
  webCapabilityState,
} from './plugin-retrieval.js'
import {
  ACTION_FIELD_SUMMARY,
  createRavenToolParameters,
  createWorkspaceToolParameters,
} from './plugin-schemas.js'
import { RAVEN_PROMPT } from './prompt.js'
import type { ProseLayoutOptions } from './prose.js'
import { createRavenWorkspaceEngine, type RavenWorkspaceEngine } from './workspace.js'

const META_KIND = 'dsh-raven-research/task-state'
const TOOL_NAME = 'raven_task'
const WORKSPACE_TOOL_NAME = 'raven_workspace'

const STATE_LOG_PREFIX = `<!-- ${META_KIND} `
const STATE_LOG_SUFFIX = ' -->'
const STATE_LOG_JSON_OVERHEAD_BYTES = 4_096
const STATE_LOG_BASE64_CHARS = Math.ceil((RAVEN_LIMITS.stateBytes + STATE_LOG_JSON_OVERHEAD_BYTES) * 4 / 3) + 4
const LEGACY_STATE_EVENT = META_KIND
const PTC_DISPATCH_EVENT = 'tool/code-dispatch' satisfies keyof SessionEventMap
const PTC_DISPATCH_LOG_EVENT = 'tools/ptc-dispatch-log'
type PtcDispatchEventData = SessionEventMap[typeof PTC_DISPATCH_EVENT]
type PtcDispatchLogListener = (
  dispatch: PtcDispatchEventData,
  next: () => Promise<PtcDispatchEventData['content']>,
) => Promise<PtcDispatchEventData['content']>

function registerPtcDispatchLog(ctx: Context, listener: PtcDispatchLogListener): void {
  const on = ctx.on as unknown as (event: string, callback: PtcDispatchLogListener) => unknown
  on.call(ctx, PTC_DISPATCH_LOG_EVENT, listener)
}

function ravenPromptOrder(): number {
  const firstParty = (SystemPromptModule as {
    FIRST_PARTY_SECTION_ORDER?: Readonly<Record<string, unknown>>
  }).FIRST_PARTY_SECTION_ORDER
  const ptcOnly = firstParty?.PTC_ONLY
  const next = firstParty?.FILE_REFERENCE
  return typeof ptcOnly === 'number' && typeof next === 'number' && next > ptcOnly
    ? (ptcOnly + next) / 2
    : 116
}

const RAVEN_PROMPT_ORDER = ravenPromptOrder()
const PENDING_LOG_STATE_LIMIT = 64

interface AgentTeamsLike {
  tryMembership(agent: unknown): TeamMembershipLike | undefined
}

interface RavenTaskMeta {
  readonly kind: typeof META_KIND
  readonly version: 2
  readonly currentTaskId: string
  readonly state: RavenTaskState
}

interface SessionTaskBook {
  currentTaskId?: string
  readonly tasks: Map<string, RavenTaskState>
  readonly seeded: Set<string>
}

function readDispatchTaskState(event: Record<string, unknown>): Record<string, unknown> | undefined {
  const data = asRecord(event.data) as Partial<PtcDispatchEventData> | undefined
  if (data?.name !== TOOL_NAME || !Array.isArray(data.content)) return undefined
  for (const raw of data.content) {
    const block = asRecord(raw)
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const start = block.text.indexOf(STATE_LOG_PREFIX)
    if (start === -1) continue
    const end = block.text.indexOf(STATE_LOG_SUFFIX, start + STATE_LOG_PREFIX.length)
    if (end === -1) continue
    try {
      const payload = block.text.slice(start + STATE_LOG_PREFIX.length, end).trim()
      if (payload.length > STATE_LOG_BASE64_CHARS) return undefined
      const decoded = Buffer.from(payload, 'base64')
      if (decoded.length > RAVEN_LIMITS.stateBytes + STATE_LOG_JSON_OVERHEAD_BYTES) return undefined
      return asRecord(JSON.parse(decoded.toString('utf8')))
    } catch {
      return undefined
    }
  }
  return undefined
}

function readTaskStateMeta(event: Record<string, unknown>): Record<string, unknown> | undefined {
  if (event.type === 'tool/result') return asRecord(asRecord(event.data)?.meta)
  if (event.type === PTC_DISPATCH_EVENT) return readDispatchTaskState(event)
  if (event.type === LEGACY_STATE_EVENT) return asRecord(event.data)
  return undefined
}

function mergeSessionRecords(book: SessionTaskBook, events: readonly unknown[]): void {
  const currentDeclarations: string[] = []
  let lastStateTaskId: string | undefined
  for (const raw of events) {
    const event = asRecord(raw)
    if (event === undefined) continue
    const meta = readTaskStateMeta(event)
    if (meta?.kind !== META_KIND || (meta.version !== 1 && meta.version !== 2)) continue
    const state = decodeRavenTaskState(meta.state)
    if (state === undefined) continue
    const existing = book.tasks.get(state.taskId)
    if (existing === undefined || state.revision > existing.revision) {
      book.tasks.set(state.taskId, state)
    }
    currentDeclarations.push(meta.version === 2 && typeof meta.currentTaskId === 'string'
      ? meta.currentTaskId
      : state.taskId)
    lastStateTaskId = state.taskId
  }
  if (book.currentTaskId !== undefined) return
  for (const taskId of currentDeclarations.toReversed()) {
    if (!book.tasks.has(taskId)) continue
    book.currentTaskId = taskId
    return
  }
  if (lastStateTaskId !== undefined) book.currentTaskId = lastStateTaskId
}

function teamMembership(ctx: Context, agent: Agent): TeamMembershipLike | undefined {
  const service = asRecord(ctx.get('agentTeams'))
  if (typeof service?.tryMembership !== 'function') return undefined
  try {
    const membership = (service as unknown as AgentTeamsLike).tryMembership(agent)
    return typeof membership?.id === 'string' && membership.id.length > 0 ? membership : undefined
  } catch {
    return undefined
  }
}

function bookKeyFor(agent: Agent, membership: TeamMembershipLike | undefined): string {
  return membership === undefined ? `agent:${agent.id}` : `team:${membership.id}`
}

const TASK_BOOK_LIMIT = 64

function taskBookFor(
  ctx: Context,
  books: Map<string, SessionTaskBook>,
  agent: Agent,
  membership: TeamMembershipLike | undefined = teamMembership(ctx, agent),
): SessionTaskBook {
  const key = bookKeyFor(agent, membership)
  const existing = books.get(key)
  const book = existing ?? { tasks: new Map<string, RavenTaskState>(), seeded: new Set<string>() }
  books.delete(key)
  books.set(key, book)
  while (books.size > TASK_BOOK_LIMIT) {
    const evictable = [...books].find(([candidateKey, candidate]) =>
      candidateKey !== key
      && (!candidateKey.startsWith('team:')
        || [...candidate.tasks.values()].every(task => task.phase === 'completed' || task.phase === 'completed-with-limits')),
    )
    if (evictable === undefined) break
    books.delete(evictable[0])
  }
  if (!book.seeded.has(agent.id)) {
    book.seeded.add(agent.id)
    mergeSessionRecords(book, agent.session.events)
  }
  return book
}

function requireAgent(exec: ToolRunContext): Agent {
  if (exec.agent === undefined) throw new Error('raven_task requires an Agent-backed session')
  return exec.agent
}

function encodeStateLog(meta: RavenTaskMeta): string {
  const payload = Buffer.from(JSON.stringify(meta), 'utf8').toString('base64')
  return `${STATE_LOG_PREFIX}${payload}${STATE_LOG_SUFFIX}`
}

function taskStateMeta(value: RavenToolValue): RavenTaskMeta {
  return {
    kind: META_KIND,
    version: 2,
    currentTaskId: value.currentTaskId,
    state: value.state,
  }
}

function workspaceToolDefinition(
  ctx: Context,
  engine: RavenWorkspaceEngine,
  books: Map<string, SessionTaskBook>,
): ToolDefinition {
  return {
    name: WORKSPACE_TOOL_NAME,
    description: 'Maintain a durable Markdown llm-wiki Workspace whose lifecycle is separate from Raven Task lifecycle. Initialize or adopt without overwriting existing knowledge; ingest Source-normalized documents; grow concept, entity, comparison, or query pages from a completed Task; rebuild derived indexes; report deterministic health issues; and retrieve stored lexical candidates without embeddings. The tool only returns conditional file writes. It never writes files itself.',
    parameters: createWorkspaceToolParameters(),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderWorkspaceValue(value as unknown as RavenWorkspaceToolValue) }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const membership = teamMembership(ctx, agent)
      const normalizedArgs = resolveInspectionCallIds(asRecord(args), agent.session.events, 'documents') ?? args
      const input = asRecord(normalizedArgs)
      let contribution: { readonly state: RavenTaskState; readonly renderedArtifact: string } | undefined
      if (input?.action === 'grow') {
        if (typeof input.taskId !== 'string') throw new Error('action=grow requires taskId')
        const book = taskBookFor(ctx, books, agent, membership)
        const state = book.tasks.get(input.taskId)
        if (state === undefined) throw new Error(`Raven Task ${input.taskId} is not available in this session`)
        if (state.latestArtifact === null) throw new Error(`Raven Task ${input.taskId} has no Artifact to contribute`)
        contribution = {
          state,
          renderedArtifact: renderArtifact(state.latestArtifact, state.sources, state.claims, state.insightCandidates),
        }
      }
      const result = await engine.dispatch(normalizedArgs, {
        sessionId: membership?.id ?? agent.id,
        signal: exec.signal,
        inspectionEvents: agent.session.events,
      }, contribution)
      return { kind: 'raven-workspace-result', ...result } satisfies RavenWorkspaceToolValue
    },
  }
}

const GROUNDING_REQUIRED_OUTCOMES = new Set(['research', 'academic-writing'])

function groundedStartBlocker(
  ctx: Context,
  input: Record<string, unknown> | undefined,
): string | undefined {
  const outcome = input?.outcome
  if (typeof outcome !== 'string' || !GROUNDING_REQUIRED_OUTCOMES.has(outcome)) return undefined
  const grounding = input?.grounding
  if (typeof grounding === 'string' && grounding !== 'required') return undefined
  const policy = asRecord(input?.sourcePolicy)
  const hasNonWebSource = ['localRoots', 'llmWikiRoots', 'includedMcpSources', 'excludedMcpSources']
    .some(key => Array.isArray(policy?.[key]) && policy[key].length > 0)
  if (hasNonWebSource) return undefined
  const advice = webCapabilityAdvice(webCapabilityState(ctx, 'fetch'), 'fetch')
  if (advice === undefined) return undefined
  return 'a ' + outcome + ' Raven Task cannot reach its evidence floor in this deployment: it needs at'
    + ' least one Source whose excerpt Raven re-fetched and matched, and ' + advice
    + '. Compose the capability and start again, or start this Task as general-writing, or pass'
    + ' grounding=optional if an unverifiable-Source outcome is genuinely acceptable for this work.'
}

function toolDefinition(
  ctx: Context,
  engine: RavenEngine,
  books: Map<string, SessionTaskBook>,
  pendingLogState: Map<string, RavenTaskMeta>,
): ToolDefinition {
  return {
    name: TOOL_NAME,
    description: `Maintain one progressive Raven Task across research, general writing, academic writing, or learning. Start once; discover uninspected Leads; synthesize recorded Claims into Insight Candidates; for substantive long-form writing battle materially different evidence-linked argument skeletons and intentionally select or hybridize one before prose; optionally compare Draft Variants; publish useful Checkpoints; steer the same taskId; stop/resume without loss; and complete only against the exact final Artifact. Research-only, summary, learning, small writing, and explicitly skipped work remain lightweight. Structure collaboration is a high-leverage discussion, not an approval gate. The stored Artifact is Markdown laid out one sentence per line. Inside an Agent Team the Task belongs to the Team. Exact action fields: ${ACTION_FIELD_SUMMARY}.`,
    parameters: createRavenToolParameters(),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderToolValue(value as unknown as RavenToolValue) }],
      presentationMeta: (_args, value) => {
        const raven = value as unknown as RavenToolValue
        return (raven.durableState
          ? taskStateMeta(raven)
          : { kind: META_KIND, version: 2, currentTaskId: raven.currentTaskId }) as unknown as JsonValue
      },
    },
    finalizeContent(exec, result) {
      try {
        if (!result.isError) return undefined
        const agent = exec.agent
        if (agent === undefined) return undefined
        const book = taskBookFor(ctx, books, agent)
        const requested = asRecord(exec.arguments)?.taskId
        const state = (typeof requested === 'string' ? book.tasks.get(requested) : undefined)
          ?? (book.currentTaskId === undefined ? undefined : book.tasks.get(book.currentTaskId))
        if (state === undefined) return undefined
        return [...result.content, { type: 'text', text: taskRecoveryHint(state) }]
      } catch {
        return undefined
      }
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const membership = teamMembership(ctx, agent)
      const book = taskBookFor(ctx, books, agent, membership)
      const previousCurrentTaskId = book.currentTaskId
      const normalizedEvidence = normalizeSourceRepresentations(asRecord(args)) ?? args
      const normalizedArgs = resolveInspectionCallIds(asRecord(normalizedEvidence), agent.session.events, 'sources')
        ?? normalizedEvidence
      const input = asRecord(normalizedArgs)
      const action = input?.action
      const requestedTaskId = typeof input?.taskId === 'string' ? input.taskId : undefined
      let previous: RavenTaskState | null
      if (action === 'start') {
        let active: RavenTaskState | undefined
        let latest: RavenTaskState | undefined
        for (const state of book.tasks.values()) {
          if (active === undefined && state.phase === 'active') active = state
          if (latest === undefined || state.ordinal > latest.ordinal) latest = state
        }
        previous = active ?? latest ?? null
      } else if (requestedTaskId !== undefined) {
        previous = book.tasks.get(requestedTaskId) ?? null
      } else {
        previous = book.currentTaskId === undefined ? null : book.tasks.get(book.currentTaskId) ?? null
      }
      if (action === 'resume'
        && requestedTaskId !== undefined
        && [...book.tasks.values()].some(state => state.taskId !== requestedTaskId && state.phase === 'active')) {
        throw new Error('stop the current active Raven Task before resuming another Task in this session')
      }
      if (action === 'start') {
        const blocker = groundedStartBlocker(ctx, input)
        if (blocker !== undefined) throw new Error(blocker)
      }
      const result = await engine.dispatch(previous, normalizedArgs, {
        sessionId: membership?.id ?? agent.id,
        signal: exec.signal,
        inspectionEvents: agent.session.events,
      })
      const stored = book.tasks.get(result.state.taskId)
      const expected = previous?.taskId === result.state.taskId ? previous.revision : undefined
      if (expected === undefined && stored !== undefined) {
        throw new RavenError(
          'task-already-active',
          'Raven Task ' + result.state.taskId + ' already exists in this session at revision '
          + stored.revision + ': another Agent Team member created it while this call was running.'
          + ' Nothing was lost and nothing was written. Continue that Task with'
          + ' raven_task action=status taskId=' + result.state.taskId + ' instead of starting a replacement.',
        )
      }
      if (stored !== undefined && expected !== undefined && stored.revision !== expected) {
        throw new Error(
          'Raven Task ' + result.state.taskId + ' advanced to revision ' + stored.revision
          + ' while this call was verifying against revision ' + expected
          + ': another Agent Team member contributed to it first. Nothing was lost and nothing was'
          + ' written. Re-read the Task with raven_task action=status taskId=' + result.state.taskId
          + ' and resubmit this contribution against the current revision.',
        )
      }
      book.tasks.set(result.state.taskId, result.state)
      if ((action !== 'status' && action !== 'inspect') || book.currentTaskId === undefined) {
        book.currentTaskId = result.state.taskId
      }
      const currentTaskId = book.currentTaskId ?? result.state.taskId
      book.currentTaskId = currentTaskId
      const withStatusArtifact = action === 'status'
        && result.renderedArtifact === undefined
        && result.state.latestArtifact !== null
        ? { ...result, renderedArtifact: renderArtifact(result.state.latestArtifact, result.state.sources, result.state.claims, result.state.insightCandidates) }
        : result
      const durableState = previous === null
        || previous.taskId !== result.state.taskId
        || previous.revision !== result.state.revision
        || previousCurrentTaskId !== currentTaskId
      const value: RavenToolValue = {
        kind: 'raven-task-result',
        currentTaskId,
        durableState,
        ...withStatusArtifact,
      }
      if (durableState && exec.parent !== undefined && typeof exec.callId === 'string') {
        pendingLogState.set(exec.callId, taskStateMeta(value))
        while (pendingLogState.size > PENDING_LOG_STATE_LIMIT) {
          const oldest = pendingLogState.keys().next()
          if (oldest.done === true) break
          pendingLogState.delete(oldest.value)
        }
      }
      return value
    },
  }
}

const liveMounts: Record<RavenRole, number> = { host: 0, agent: 0, both: 0 }

function warnOperator(ctx: Context, message: string): void {
  try {
    const loggerService = (ctx as unknown as { logger?: unknown }).logger
    if (typeof loggerService !== 'function') return
    const logger = asRecord((loggerService as (label: string) => unknown)(name))
    const warn = logger?.warn
    if (typeof warn === 'function') (warn as (text: string) => void).call(logger, message)
  } catch {
    // A logger that throws is not a reason to fail a mount.
  }
}

export const name = 'raven-research'
export const inject = ['tools', 'systemPrompt'] as const

export function apply(ctx: Context, config: RavenConfig = {}): void {
  const now = () => new Date().toISOString()
  const books = new Map<string, SessionTaskBook>()
  const role: RavenRole = config.role ?? 'both'
  const isHost = role === 'host' || role === 'both'
  const isAgent = role === 'agent' || role === 'both'
  let settings: () => RavenConfig = () => config
  if (isHost) {
    installSettingsSection(
      ctx,
      RAVEN_SETTINGS_NAMESPACE,
      Config,
      config,
      {
        setSource: (current) => { settings = current },
        onChange: () => undefined,
      },
    )
  } else if (isAgent) {
    const entry = config
    settings = () => {
      try {
        const service = asRecord(ctx.get('settings'))
        const describe = service?.describe
        if (typeof describe !== 'function') return entry
        const rows = (describe as () => unknown).call(service)
        if (!Array.isArray(rows)) return entry
        const descriptor = rows
          .map(row => asRecord(row))
          .find(row => row?.ns === RAVEN_SETTINGS_NAMESPACE)
        const user = asRecord(descriptor?.user)
        if (user === undefined) return entry
        return Config({ ...entry, ...user, role })
      } catch {
        return entry
      }
    }
  }
  const searchLimits = (): RavenSearchLimits => {
    const current = settings()
    return {
      maxQueries: current.searchMaxQueries ?? RAVEN_LIMITS.searchQueries,
      maxResults: current.searchMaxResults ?? RAVEN_LIMITS.searchResults,
    }
  }
  const reportedBadRoutes = new Set<string>()
  const draftLimits = (): RavenDraftLimits => {
    const current = settings()
    const routes: RavenDraftRoute[] = []
    const seen = new Set<string>()
    const skipped: string[] = []
    const dropped: string[] = []
    for (const spec of current.draftRoutes ?? []) {
      const route = parseDraftRoute(spec)
      if (route === undefined) {
        skipped.push(spec)
        continue
      }
      const identity = `${route.provider}/${route.model}`
      if (seen.has(identity)) continue
      seen.add(identity)
      if (routes.length < RAVEN_LIMITS.draftRoutes) routes.push(route)
      else dropped.push(identity)
    }
    const unreported = [...skipped, ...dropped].filter(spec => !reportedBadRoutes.has(spec))
    if (unreported.length > 0) {
      for (const spec of unreported) reportedBadRoutes.add(spec)
      const unusable = skipped.filter(spec => unreported.includes(spec))
      const beyondBound = dropped.filter(spec => unreported.includes(spec))
      warnOperator(
        ctx,
        'Raven ignored ' + unreported.length + ' raven-research.draftRoutes entr'
        + (unreported.length === 1 ? 'y' : 'ies') + ': '
        + (unusable.length > 0
          ? unusable.map(spec => JSON.stringify(spec)).join(', ')
            + ' — each must be "provider/model", split on the FIRST slash, with a non-empty'
            + ' segment on each side. '
          : '')
        + (beyondBound.length > 0
          ? beyondBound.join(', ') + ' — beyond the ' + RAVEN_LIMITS.draftRoutes + '-route ceiling. '
          : '')
        + (routes.length === 0
          ? 'No usable route remains, so multi-model refinement is OFF and raven_task action=draft will'
            + ' report the main-agent fallback.'
          : routes.length + ' usable route(s) remain.'),
      )
    }
    return { maxTokens: current.draftMaxTokens ?? 0, routes }
  }
  const proseLayout = (): ProseLayoutOptions => {
    const current = settings()
    return {
      layout: current.proseLayout ?? 'sentence-per-line',
      format: current.proseFormat ?? 'markdown',
    }
  }
  const verifier = sourceVerifier(ctx, now, () => settings())
  const engine = createRavenEngine({
    now,
    sourceVerifier: verifier,
    sourceSearcher: sourceSearcher(ctx, () => settings()),
    searchLimits,
    draftGenerator: draftGenerator(ctx, () => settings(), name),
    draftLimits,
    proseLayout,
  })
  const workspaceEngine = createRavenWorkspaceEngine({ now, sourceVerifier: verifier })
  const pendingLogState = new Map<string, RavenTaskMeta>()

  const fetchAdvice = isHost ? webCapabilityAdvice(webCapabilityState(ctx, 'fetch'), 'fetch') : undefined
  if (fetchAdvice !== undefined) {
    warnOperator(
      ctx,
      'Raven cannot verify web Sources in this deployment: ' + fetchAdvice
      + '. Until it is composed, web Sources report unavailable. A grounding-required Task without'
      + ' an explicit local, llm-wiki, or MCP Source Policy is refused before research spend; those'
      + ' non-web origins remain usable through their recorded Markdown representations.',
    )
  }
  const searchAdvice = isHost ? webCapabilityAdvice(webCapabilityState(ctx, 'search'), 'search') : undefined
  if (searchAdvice !== undefined) {
    warnOperator(ctx, 'Raven Lead discovery is unavailable: ' + searchAdvice
      + '. raven_task action=discover will report this instead of returning Leads; the agent'
      + ' can still inspect Sources with its own tools.')
  }
  liveMounts[role] += 1
  if (liveMounts[role] > 1) {
    warnOperator(
      ctx,
      'Raven is mounted ' + liveMounts[role] + ' times with role "' + role + '" in this process.'
      + (isAgent
        ? ' The raven_task and raven_workspace tools are registered once per agent-role mount, into a different registry'
        + ' layer each time, and each mount keeps its OWN Task book -- a Checkpoint recorded through'
        + ' one mount is invisible to the other.'
        : '')
      + (isHost
        ? ' The raven-research settings namespace is registered once per host-role mount, so which'
        + ' registry layer answers a configuration read is arbitrary.'
        : '')
      + ' Mount the host bundle (cordis.patch.yml) OR the preset row'
      + ' (examples/agent-row.cordis.yml) for this role, never both. A "host" row and an "agent"'
      + ' row together are the intended split and do not collide.',
    )
  }
  try {
    const effect = asRecord(ctx)?.effect
    if (typeof effect === 'function') {
      (effect as (callback: () => () => void) => unknown).call(ctx, () => () => { liveMounts[role] -= 1 })
    }
  } catch {
    // A host without this primitive keeps the warning conservative, nothing more.
  }

  if (!isAgent) return
  ctx.systemPrompt.section({ name: 'tool:raven-task', order: RAVEN_PROMPT_ORDER, text: RAVEN_PROMPT })
  ctx.tools.register(workspaceToolDefinition(ctx, workspaceEngine, books))
  ctx.tools.register(toolDefinition(ctx, engine, books, pendingLogState))
  registerPtcDispatchLog(ctx, async (dispatch, next) => {
    const content = await next()
    if (dispatch.name !== TOOL_NAME) return content
    const record = pendingLogState.get(dispatch.subCallId)
    if (record === undefined) return content
    pendingLogState.delete(dispatch.subCallId)
    return [...content, { type: 'text', text: encodeStateLog(record) }]
  })
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const book = taskBookFor(ctx, books, agent)
    const state = book.currentTaskId === undefined ? undefined : book.tasks.get(book.currentTaskId)
    const taskContext = state !== undefined && (state.phase === 'active' || state.phase === 'stopped')
      ? activeTaskContext(state, teamMembership(ctx, agent))
      : undefined
    const guidance = (settings().guidance ?? 'auto') === 'auto' ? guidanceContext(state) : undefined
    const context = [taskContext, guidance].filter((value): value is string => value !== undefined).join('\n')
    if (context.length === 0) return decision
    return {
      kind: 'enter',
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text: context }],
          source: { kind: 'plugin', plugin: name, form: 'instructions' },
        }),
      ],
    }
  })
}
