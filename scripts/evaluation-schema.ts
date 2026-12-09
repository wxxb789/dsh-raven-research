import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'

export const EVALUATION_SCHEMA_VERSION = 1 as const

export const EVALUATION_WORKFLOWS = [
  'research',
  'general-writing',
  'academic-writing',
  'knowledge-reuse',
  'local',
  'llm-wiki',
  'mcp',
  'web',
  'steering',
  'structure-selection',
  'multi-model-drafting',
] as const

export const CORE_EVALUATION_SCENARIO_IDS = [
  'research',
  'general-writing',
  'academic-grounded',
  'knowledge-reuse',
  'mixed-origins',
  'steering-checkpoint',
  'structure-selection',
  'multi-model-drafting',
] as const

export type EvaluationWorkflow = (typeof EVALUATION_WORKFLOWS)[number]
export type EvaluationCondition = 'vanilla' | 'raven'
type EvaluationTerminalStatus = 'completed' | 'completed-with-limits' | 'failed' | 'cancelled'

export const EVALUATION_GLOBAL_TOOL_ALLOWLIST = [
  'read', 'write', 'edit', 'glob', 'grep',
  'web_search', 'web_fetch', 'mcp__raven_eval__read_resource',
] as const

export const EVALUATION_EXECUTION_TOOL_ALLOWLIST = [
  ...EVALUATION_GLOBAL_TOOL_ALLOWLIST,
  'raven_task', 'raven_workspace', 'run_code',
] as const

export const EVALUATION_REVIEW_DIMENSIONS = [
  'research-correctness',
  'claim-support-fidelity',
  'source-quality-independence',
  'coverage-contradiction-handling',
  'insight-defensibility',
  'synthesis-usefulness',
  'anti-summary',
  'argument-skeleton-quality',
  'final-prose-quality',
  'steering-retention',
  'checkpoint-usefulness',
  'stop-resume-durability',
  'knowledge-reuse',
  'completion-reliability',
  'cost-value',
  'provenance-completeness',
] as const

export type EvaluationReviewDimension = (typeof EVALUATION_REVIEW_DIMENSIONS)[number]

export interface EvaluationSource {
  id: string
  title: string
  origin: 'web' | 'local' | 'llm-wiki' | 'mcp'
  uri: string
  path: string
  sha256: string
  quality: 'primary' | 'secondary' | 'dataset' | 'user-provided'
  family: string | null
  asOf: string | null
}

export interface EvaluationExpectations {
  requiredFactIds: string[]
  contradictionIds: string[]
  /** Exact planted phrases only; this canary is not a general semantic-completeness check. */
  forbiddenArtifactQuotes: string[]
  minimumIndependentSourceFamilies: number
  minimumCheckpoints: number
  requireStopResume: boolean
  requireKnowledgeReuse: boolean
  requireStructureChoice: boolean
  requireMultiModelDraft: boolean
  allowedTerminalStatuses: EvaluationTerminalStatus[]
}

export interface EvaluationTurn {
  id: string
  delivery: 'followup' | 'steer'
  trigger: 'idle' | 'after-checkpoint' | 'after-process-restart' | 'new-session'
  content: string
}

export interface EvaluationScenario {
  schemaVersion: typeof EVALUATION_SCHEMA_VERSION
  id: string
  title: string
  description: string
  kind: 'primary' | 'ablation'
  outcome: 'research' | 'general-writing' | 'academic-writing' | 'learning'
  workflow: EvaluationWorkflow[]
  turns: EvaluationTurn[]
  sources: EvaluationSource[]
  expectations: EvaluationExpectations
  reviewDimensions: EvaluationReviewDimension[]
}

export interface EvaluationAssessorCatalog {
  schemaVersion: typeof EVALUATION_SCHEMA_VERSION
  notice: string
  facts: Array<{ id: string; statement: string; sourceIds: string[] }>
  contradictions: Array<{ id: string; factIds: string[]; handlingRule: string }>
  canary: { exactForbiddenArtifactQuote: string; rule: string }
}

export const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
export const SHA256 = /^sha256:[a-f0-9]{64}$/
const TERMINAL_STATUSES = ['completed', 'completed-with-limits', 'failed', 'cancelled'] as const
const OUTCOMES = ['research', 'general-writing', 'academic-writing', 'learning'] as const
const SOURCE_ORIGINS = ['web', 'local', 'llm-wiki', 'mcp'] as const
const SOURCE_QUALITIES = ['primary', 'secondary', 'dataset', 'user-provided'] as const

export function sha256(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

export function equalSets(left: readonly string[], right: readonly string[]): boolean {
  return new Set(left).size === left.length && new Set(right).size === right.length
    && left.length === right.length && left.every(item => right.includes(item))
}

export function strictRecord(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${label} must be an object`)
  const record = value as Record<string, unknown>
  if (Object.keys(record).some(key => !keys.includes(key)) || keys.some(key => !(key in record))) {
    throw new TypeError(`${label} has missing or unknown fields`)
  }
  return record
}

export function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${label} must be non-empty text`)
  return value
}

export function member<T extends string>(value: unknown, values: readonly T[], label: string): T {
  if (typeof value !== 'string' || !values.includes(value as T)) throw new TypeError(`${label} is invalid`)
  return value as T
}

export function uniqueTexts(value: unknown, label: string, allowEmpty = true): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) throw new TypeError(`${label} must be an array`)
  const items = value.map((item, index) => text(item, `${label}[${index}]`))
  if (new Set(items).size !== items.length) throw new TypeError(`${label} contains duplicates`)
  return items
}

export function natural(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new TypeError(`${label} must be a nonnegative safe integer`)
  return value as number
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${label} must be a boolean`)
  return value
}

function safeRelativePath(value: unknown, label: string): string {
  const path = text(value, label)
  const normalized = path.replaceAll('\\', '/')
  if (isAbsolute(path) || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new TypeError(`${label} must stay inside the evaluation root`)
  }
  if (!normalized.startsWith('fixtures/') || normalized === 'fixtures/') {
    throw new TypeError(`${label} must name a file under evaluation/fixtures`)
  }
  return normalized
}

/** Remove only Raven-owned declarations from a generated PTC SDK section. */
export function normalizeEvaluationToolsSdk(textValue: string): string {
  const lines = textValue.split('\n')
  const normalized: string[] = []
  for (let index = 0; index < lines.length;) {
    if (!/^  raven_(?:task|workspace):/u.test(lines[index] ?? '')) {
      normalized.push(lines[index] ?? '')
      index += 1
      continue
    }
    if (/^  \/\*\*.*\*\/$/u.test(normalized.at(-1) ?? '')) normalized.pop()
    index += 1
    while (index < lines.length
      && !/^  [A-Za-z0-9_$-]+:/u.test(lines[index] ?? '')
      && lines[index] !== '}'
      && !(/^  \/\*\*.*\*\/$/u.test(lines[index] ?? '')
        && /^  [A-Za-z0-9_$-]+:/u.test(lines[index + 1] ?? ''))) {
      index += 1
    }
  }
  return normalized.join('\n')
}

/** Strict, total decoder for tracked scenario manifests. */
export function decodeEvaluationScenario(value: unknown): EvaluationScenario | undefined {
  try {
    const root = strictRecord(value, [
      'schemaVersion', 'id', 'title', 'description', 'kind', 'outcome', 'workflow', 'turns',
      'sources', 'expectations', 'reviewDimensions',
    ], 'scenario')
    if (root.schemaVersion !== EVALUATION_SCHEMA_VERSION) throw new TypeError('unsupported scenario schemaVersion')
    const id = text(root.id, 'scenario.id')
    if (!SAFE_ID.test(id)) throw new TypeError('scenario.id is unsafe')
    const rawWorkflows = uniqueTexts(root.workflow, 'scenario.workflow', false)
    const workflow = rawWorkflows.map(item => member(item, EVALUATION_WORKFLOWS, 'scenario.workflow[]'))
    if (!Array.isArray(root.turns) || root.turns.length === 0) throw new TypeError('scenario.turns must be non-empty')
    const turns = root.turns.map((raw, index): EvaluationTurn => {
      const item = strictRecord(raw, ['id', 'delivery', 'trigger', 'content'], `scenario.turns[${index}]`)
      const turnId = text(item.id, `scenario.turns[${index}].id`)
      if (!SAFE_ID.test(turnId)) throw new TypeError('scenario turn id is unsafe')
      return {
        id: turnId,
        delivery: member(item.delivery, ['followup', 'steer'] as const, 'turn.delivery'),
        trigger: member(item.trigger, ['idle', 'after-checkpoint', 'after-process-restart', 'new-session'] as const, 'turn.trigger'),
        content: text(item.content, 'turn.content'),
      }
    })
    if (new Set(turns.map(turn => turn.id)).size !== turns.length) throw new TypeError('scenario turn ids are not unique')
    if (!Array.isArray(root.sources)) throw new TypeError('scenario.sources must be an array')
    const sources = root.sources.map((raw, index): EvaluationSource => {
      const item = strictRecord(raw, [
        'id', 'title', 'origin', 'uri', 'path', 'sha256', 'quality', 'family', 'asOf',
      ], `scenario.sources[${index}]`)
      const sourceId = text(item.id, `scenario.sources[${index}].id`)
      if (!SAFE_ID.test(sourceId)) throw new TypeError('scenario source id is unsafe')
      const digest = text(item.sha256, 'source.sha256')
      if (!SHA256.test(digest)) throw new TypeError('source.sha256 is invalid')
      if (item.family !== null && (typeof item.family !== 'string' || item.family.trim() === '')) {
        throw new TypeError('source.family must be non-empty text or null')
      }
      if (item.asOf !== null && (typeof item.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item.asOf))) {
        throw new TypeError('source.asOf must be YYYY-MM-DD or null')
      }
      return {
        id: sourceId,
        title: text(item.title, 'source.title'),
        origin: member(item.origin, SOURCE_ORIGINS, 'source.origin'),
        uri: text(item.uri, 'source.uri'),
        path: safeRelativePath(item.path, 'source.path'),
        sha256: digest,
        quality: member(item.quality, SOURCE_QUALITIES, 'source.quality'),
        family: item.family,
        asOf: item.asOf,
      } as EvaluationSource
    })
    if (new Set(sources.map(source => source.id)).size !== sources.length) throw new TypeError('scenario source ids are not unique')
    const expected = strictRecord(root.expectations, [
      'requiredFactIds', 'contradictionIds', 'forbiddenArtifactQuotes', 'minimumIndependentSourceFamilies',
      'minimumCheckpoints', 'requireStopResume', 'requireKnowledgeReuse', 'requireStructureChoice',
      'requireMultiModelDraft', 'allowedTerminalStatuses',
    ], 'scenario.expectations')
    const allowedTerminalStatuses = uniqueTexts(expected.allowedTerminalStatuses, 'allowedTerminalStatuses', false)
      .map(status => member(status, TERMINAL_STATUSES, 'allowedTerminalStatuses[]'))
    const expectations: EvaluationExpectations = {
      requiredFactIds: uniqueTexts(expected.requiredFactIds, 'requiredFactIds'),
      contradictionIds: uniqueTexts(expected.contradictionIds, 'contradictionIds'),
      forbiddenArtifactQuotes: uniqueTexts(expected.forbiddenArtifactQuotes, 'forbiddenArtifactQuotes'),
      minimumIndependentSourceFamilies: natural(expected.minimumIndependentSourceFamilies, 'minimumIndependentSourceFamilies'),
      minimumCheckpoints: natural(expected.minimumCheckpoints, 'minimumCheckpoints'),
      requireStopResume: bool(expected.requireStopResume, 'requireStopResume'),
      requireKnowledgeReuse: bool(expected.requireKnowledgeReuse, 'requireKnowledgeReuse'),
      requireStructureChoice: bool(expected.requireStructureChoice, 'requireStructureChoice'),
      requireMultiModelDraft: bool(expected.requireMultiModelDraft, 'requireMultiModelDraft'),
      allowedTerminalStatuses,
    }
    const reviewDimensions = uniqueTexts(root.reviewDimensions, 'scenario.reviewDimensions', false)
      .map(item => member(item, EVALUATION_REVIEW_DIMENSIONS, 'scenario.reviewDimensions[]'))
    return {
      schemaVersion: EVALUATION_SCHEMA_VERSION,
      id,
      title: text(root.title, 'scenario.title'),
      description: text(root.description, 'scenario.description'),
      kind: member(root.kind, ['primary', 'ablation'] as const, 'scenario.kind'),
      outcome: member(root.outcome, OUTCOMES, 'scenario.outcome'),
      workflow,
      turns,
      sources,
      expectations,
      reviewDimensions,
    }
  } catch {
    return undefined
  }
}

/** Strict assessor catalog decoder; this content is never included in model input. */
export function decodeEvaluationAssessorCatalog(value: unknown): EvaluationAssessorCatalog | undefined {
  try {
    const root = strictRecord(value, ['schemaVersion', 'notice', 'facts', 'contradictions', 'canary'], 'assessor catalog')
    if (root.schemaVersion !== EVALUATION_SCHEMA_VERSION) throw new TypeError('unsupported assessor catalog version')
    if (!Array.isArray(root.facts) || root.facts.length === 0) throw new TypeError('assessor facts must be non-empty')
    const facts = root.facts.map((raw, index) => {
      const item = strictRecord(raw, ['id', 'statement', 'sourceIds'], `assessor facts[${index}]`)
      const id = text(item.id, 'fact.id')
      if (!SAFE_ID.test(id)) throw new TypeError('fact.id is unsafe')
      return { id, statement: text(item.statement, 'fact.statement'), sourceIds: uniqueTexts(item.sourceIds, 'fact.sourceIds') }
    })
    if (new Set(facts.map(fact => fact.id)).size !== facts.length) throw new TypeError('assessor fact ids are not unique')
    if (!Array.isArray(root.contradictions)) throw new TypeError('assessor contradictions must be an array')
    const contradictions = root.contradictions.map((raw, index) => {
      const item = strictRecord(raw, ['id', 'factIds', 'handlingRule'], `assessor contradictions[${index}]`)
      const id = text(item.id, 'contradiction.id')
      if (!SAFE_ID.test(id)) throw new TypeError('contradiction.id is unsafe')
      return {
        id,
        factIds: uniqueTexts(item.factIds, 'contradiction.factIds', false),
        handlingRule: text(item.handlingRule, 'contradiction.handlingRule'),
      }
    })
    if (new Set(contradictions.map(item => item.id)).size !== contradictions.length) {
      throw new TypeError('assessor contradiction ids are not unique')
    }
    const canaryRecord = strictRecord(root.canary, ['exactForbiddenArtifactQuote', 'rule'], 'assessor canary')
    return {
      schemaVersion: EVALUATION_SCHEMA_VERSION,
      notice: text(root.notice, 'assessor notice'),
      facts,
      contradictions,
      canary: {
        exactForbiddenArtifactQuote: text(canaryRecord.exactForbiddenArtifactQuote, 'assessor canary quote'),
        rule: text(canaryRecord.rule, 'assessor canary rule'),
      },
    }
  } catch {
    return undefined
  }
}
