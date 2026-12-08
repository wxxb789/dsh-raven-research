import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import {
  asObject,
  exactKeys,
  isInteger,
  isMember,
  isString,
  isTimestamp,
  jsonWithinBudget,
  SHA256_PATTERN,
  validateClaimsAndInsights,
  validateDrafts,
  validateSources,
  validateStructure,
  validPolicy,
} from './codec-validators.js'
import {
  EMPTY_SOURCE_POLICY,
  GROUNDING_POLICIES,
  LIMITATION_KINDS,
  OUTCOMES,
  RAVEN_LIMITS,
  RAVEN_SCHEMA_VERSION,
  RAVEN_STAGES,
  STRUCTURE_MODES,
  type RavenTaskState,
} from './domain.js'
import { PROSE_LAYOUTS } from './prose.js'
import { canonicalSourceUrl } from './url.js'

const PHASES = ['active', 'stopped', 'completed', 'completed-with-limits'] as const
const VERIFICATION_MODES = ['remote', 'source', 'structural-only'] as const

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

/** The schema version this build writes. Older versions are migrated forward. */
export { RAVEN_SCHEMA_VERSION } from './domain.js'

function v3ToV4CompatibilityFields() {
  return {
    structureMode: 'skip',
    structureRounds: [],
    selectedSkeleton: null,
  } as const
}

// A non-empty v3 root keeps its closing brace and gains one comma plus the
// compatibility object interior, so its exact additive JSON cost is size - 1.
const V3_TO_V4_MIGRATION_OVERHEAD_BYTES = Buffer.byteLength(
  JSON.stringify(v3ToV4CompatibilityFields()),
  'utf8',
) - 1

/**
 * Forward migrations keyed by the schema version migrated FROM.
 * Snapshots from newer builds are rejected rather than migrated backwards.
 */
const MIGRATIONS: Record<number, (state: Record<string, unknown>) => Record<string, unknown> | undefined> = {
  1: state => {
    if (!Array.isArray(state.sources)) return undefined
    const sources = state.sources.map(raw => {
      const source = asObject(raw)
      if (source === undefined || !isString(source.url)) return raw
      let url: string
      try {
        url = canonicalSourceUrl(source.url)
      } catch {
        return raw
      }
      return {
        ...source,
        url,
        resource: { origin: 'web', uri: url },
        representation: { format: 'markdown', derivation: 'converted', coverage: 'unknown', producedBy: 'web_fetch' },
      }
    })
    return { ...state, schemaVersion: 2, sourcePolicy: EMPTY_SOURCE_POLICY, sources }
  },
  2: state => {
    if (!Array.isArray(state.claims)) return undefined
    const claims = state.claims.map((raw) => {
      const claim = asObject(raw)
      if (claim === undefined
        || claim.kind !== 'analysis'
        || !Array.isArray(claim.sourceIds)
        || claim.sourceIds.length === 0) return raw
      return { ...claim, sourceIds: [], legacySourceIds: claim.sourceIds }
    })
    return { ...state, schemaVersion: 3, claims, insightCandidates: [], syntheses: [] }
  },
  3: state => ({
    ...state,
    schemaVersion: 4,
    ...v3ToV4CompatibilityFields(),
  }),
  4: state => ({ ...state, schemaVersion: 5, draftRecovery: null }),
}

function migrateToCurrent(state: Record<string, unknown>): Record<string, unknown> | undefined {
  let current = state
  let guard = 0
  while (current.schemaVersion !== RAVEN_SCHEMA_VERSION) {
    const version = current.schemaVersion
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version > RAVEN_SCHEMA_VERSION) {
      return undefined
    }
    const migrate = MIGRATIONS[version]
    if (migrate === undefined) return undefined
    const migrated = migrate(current)
    if (migrated === undefined) return undefined
    current = migrated
    guard += 1
    if (guard > RAVEN_SCHEMA_VERSION) return undefined
  }
  return current
}

/** Decode and fully validate the compact replay snapshot, migrating older versions forward. */
export function decodeRavenTaskState(value: unknown): RavenTaskState | undefined {
  const raw = asObject(value)
  const migratingV3 = raw?.schemaVersion === 3
  if (migratingV3 && !jsonWithinBudget(raw, RAVEN_LIMITS.stateBytes)) return undefined
  const state = raw === undefined ? undefined : migrateToCurrent(raw)
  // Once migrated state is serialized again its original version is no longer visible.
  // Replay therefore keeps this exact, bounded v3→v4 compatibility allowance for every
  // current snapshot; the engine still admits newly produced state against RAVEN_LIMITS.stateBytes.
  const replayStateBudget = RAVEN_LIMITS.stateBytes + V3_TO_V4_MIGRATION_OVERHEAD_BYTES
  if (state === undefined
    || !jsonWithinBudget(state, replayStateBudget)
    || !exactKeys(state, [
      'schemaVersion', 'taskId', 'ordinal', 'outcome', 'request', 'grounding', 'phase',
      'revision', 'steeringRevision', 'steering', 'checkpoints', 'sources', 'claims',
      'insightCandidates', 'syntheses', 'structureMode', 'structureRounds', 'selectedSkeleton',
      'limitations', 'latestArtifact', 'drafts', 'draftRecovery', 'verification', 'finalArtifactSha256',
      'sourcePolicy', 'startedAt', 'updatedAt',
    ])
    || state.schemaVersion !== RAVEN_SCHEMA_VERSION
    || !isString(state.taskId)
    || !isInteger(state.ordinal, 1)
    || !isMember(state.outcome, OUTCOMES)
    || !isString(state.request)
    || state.request.length > RAVEN_LIMITS.requestChars
    || !isMember(state.grounding, GROUNDING_POLICIES)
    || !validPolicy(state.sourcePolicy)
    || !isMember(state.structureMode, STRUCTURE_MODES)
    || !isMember(state.phase, PHASES)
    || !isInteger(state.revision, 1)
    || !isInteger(state.steeringRevision)
    || !Array.isArray(state.steering)
    || !Array.isArray(state.checkpoints)
    || !Array.isArray(state.sources)
    || !Array.isArray(state.claims)
    || !Array.isArray(state.insightCandidates)
    || !Array.isArray(state.syntheses)
    || !Array.isArray(state.structureRounds)
    || !Array.isArray(state.limitations)
    || state.steering.length > RAVEN_LIMITS.steeringRevisions
    || state.checkpoints.length > RAVEN_LIMITS.checkpoints
    || state.sources.length > RAVEN_LIMITS.sources
    || state.claims.length > RAVEN_LIMITS.claims
    || state.insightCandidates.length > RAVEN_LIMITS.insightCandidates
    || state.syntheses.length > RAVEN_LIMITS.synthesisRounds
    || state.structureRounds.length > RAVEN_LIMITS.structureRounds
    || state.limitations.length > RAVEN_LIMITS.limitations
    || !(state.latestArtifact === null || (isString(state.latestArtifact, false)
      && state.latestArtifact.length <= RAVEN_LIMITS.artifactChars))
    || !isTimestamp(state.startedAt)
    || !isTimestamp(state.updatedAt)
    || !new RegExp(`^rvn-[a-f0-9]{12}-${state.ordinal}$`).test(state.taskId)) return undefined

  if (state.steering.length !== state.steeringRevision) return undefined
  for (const [index, rawSteering] of state.steering.entries()) {
    const item = asObject(rawSteering)
    if (item === undefined
      || !exactKeys(item, ['revision', 'correction', 'createdAt', 'sourcePolicy', 'structureMode'])
      || item.revision !== index + 1
      || !isString(item.correction)
      || item.correction.length > RAVEN_LIMITS.correctionChars
      || !isTimestamp(item.createdAt)
      || (item.sourcePolicy !== undefined && !validPolicy(item.sourcePolicy))
      || (item.structureMode !== undefined && !isMember(item.structureMode, STRUCTURE_MODES))) return undefined
  }

  // Checkpoint identity is non-positional so trimming older descriptors preserves decodability.
  const checkpointIds = new Set<string>()
  let previousCheckpointOrdinal = 0
  for (const rawCheckpoint of state.checkpoints) {
    const item = asObject(rawCheckpoint)
    if (item === undefined
      || !exactKeys(item, [
        'checkpointId', 'ordinal', 'stage', 'summary', 'artifactSha256', 'artifactChars',
        'steeringRevision', 'selectedStructureRevision', 'createdAt', 'proseLayout',
      ])
      || !isString(item.checkpointId)
      || !item.checkpointId.startsWith(`${state.taskId}-cp-`)
      || checkpointIds.has(item.checkpointId)
      || !isInteger(item.ordinal, previousCheckpointOrdinal + 1)
      || !isMember(item.stage, RAVEN_STAGES)
      || !isString(item.summary)
      || item.summary.length > RAVEN_LIMITS.summaryChars
      || !isString(item.artifactSha256)
      || !SHA256_PATTERN.test(item.artifactSha256)
      || !isInteger(item.artifactChars)
      || !isInteger(item.steeringRevision)
      || item.steeringRevision > state.steeringRevision
      || (item.selectedStructureRevision !== undefined
        && (!isInteger(item.selectedStructureRevision, 1) || item.selectedStructureRevision > state.revision))
      || (item.proseLayout !== undefined && !isMember(item.proseLayout, PROSE_LAYOUTS))
      || !isTimestamp(item.createdAt)) return undefined
    checkpointIds.add(item.checkpointId)
    previousCheckpointOrdinal = item.ordinal
  }

  if (!validateDrafts(state)) return undefined

  const validatedSources = validateSources(state.sources)
  if (validatedSources === undefined) return undefined

  const validatedClaims = validateClaimsAndInsights(
    state.claims,
    state.insightCandidates,
    state.syntheses,
    validatedSources.sourceIds,
    validatedSources.sourceChecks,
  )
  if (validatedClaims === undefined) return undefined

  if (!validateStructure(state, validatedClaims.claimIds, validatedClaims.insightById)) return undefined

  const limitationIds = new Set<string>()
  for (const rawLimitation of state.limitations) {
    const item = asObject(rawLimitation)
    if (item === undefined
      || !exactKeys(item, ['limitationId', 'kind', 'detail', 'sourceId', 'createdAt'])
      || !isMember(item.kind, LIMITATION_KINDS)
      || !isString(item.limitationId)
      || !new RegExp(`^${item.kind}-\\d{1,9}$`).test(item.limitationId)
      || limitationIds.has(item.limitationId)
      || !isString(item.detail)
      || item.detail.length > RAVEN_LIMITS.limitationDetailChars
      || (item.sourceId !== undefined && (!isString(item.sourceId) || !validatedSources.sourceIds.has(item.sourceId)))
      || !isTimestamp(item.createdAt)) return undefined
    limitationIds.add(item.limitationId)
  }

  if (state.checkpoints.length === 0 && state.latestArtifact !== null) return undefined
  if (state.checkpoints.length > 0) {
    if (!isString(state.latestArtifact, false)) return undefined
    const latest = asObject(state.checkpoints.at(-1))
    if (latest === undefined
      || latest.artifactSha256 !== sha256(state.latestArtifact)
      || latest.artifactChars !== state.latestArtifact.length) return undefined
  }

  if (!(state.verification === null || (() => {
    const receipt = asObject(state.verification)
    return receipt !== undefined
      && exactKeys(receipt, [
        'verifiedAt', 'mode', 'checked', 'reachable', 'failed', 'unavailable', 'artifactSha256',
      ])
      && isTimestamp(receipt.verifiedAt)
      && isMember(receipt.mode, VERIFICATION_MODES)
      && isInteger(receipt.checked)
      && isInteger(receipt.reachable)
      && isInteger(receipt.failed)
      && isInteger(receipt.unavailable)
      && receipt.checked === receipt.reachable + receipt.failed + receipt.unavailable
      && receipt.checked <= state.sources.length
      && isString(receipt.artifactSha256)
      && SHA256_PATTERN.test(receipt.artifactSha256)
  })())) return undefined

  if (!(state.finalArtifactSha256 === null
    || (isString(state.finalArtifactSha256) && SHA256_PATTERN.test(state.finalArtifactSha256)))) return undefined
  const completed = state.phase === 'completed' || state.phase === 'completed-with-limits'
  if (completed && validatedClaims.repairedAnyClaim) return undefined
  if (completed) {
    if (state.structureMode !== 'skip' && state.selectedSkeleton === null) return undefined
    const verification = asObject(state.verification)
    if (state.finalArtifactSha256 === null
      || verification === undefined
      || state.latestArtifact === null
      || state.finalArtifactSha256 !== sha256(state.latestArtifact)
      || verification.artifactSha256 !== state.finalArtifactSha256) return undefined
    const latest = asObject(state.checkpoints.at(-1))
    if (latest?.steeringRevision !== state.steeringRevision) return undefined
    const selected = asObject(state.selectedSkeleton)
    if (selected !== undefined && latest?.selectedStructureRevision !== selected.selectedAtRevision) return undefined
  } else if (state.finalArtifactSha256 !== null) return undefined

  return (validatedClaims.repairedAnyClaim
    ? { ...state, claims: validatedClaims.repairedClaims }
    : state) as unknown as RavenTaskState
}
