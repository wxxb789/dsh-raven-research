import MarkdownIt, { type Token } from 'markdown-it'

import { settleWithAbort } from './abort.js'
import {
  acceptedAnalysisPremise,
  analysisLineageCycle,
  propagateAnalysisPremiseDispositions,
} from './analysis.js'
import {
  CLAIM_DISPOSITIONS,
  CLAIM_IMPORTANCE,
  CLAIM_KINDS,
  LIMITATION_KINDS,
  RAVEN_LIMITS,
  SOURCE_ORIGINS,
  SOURCE_ROLES,
  type ClaimDisposition,
  type ClaimImportance,
  type ClaimKind,
  RavenError,
  RavenTypeError,
  type RavenClaimRecord,
  type RavenExecution,
  type RavenInsightCandidate,
  type RavenLimitation,
  type RavenLimitationKind,
  type RavenSourceCheck,
  type RavenSourcePolicy,
  type RavenSourceRecord,
  type RavenSourceRepresentation,
  type RavenSourceResource,
  type RavenVerificationReceipt,
  type SourceCheckResult,
  type SourceOrigin,
  type SourceRole,
  type SourceVerifier,
} from './domain.js'
import {
  assertOnlyKeys,
  boundedText,
  compactError,
  member,
  optionalArray,
  optionalBoundedText,
  record,
  requiredText,
  stableId,
} from './engine-input.js'
import { sourceInspectionSha256 } from './source.js'
import { canonicalSourceUrl, sameSourceIdentity } from './url.js'

function canonicalUri(value: unknown, label: string, origin: SourceOrigin): string {
  const input = boundedText(value, label, RAVEN_LIMITS.sourceLocatorChars)
  if (origin === 'web') return canonicalSourceUrl(input)
  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    throw new RavenTypeError('invalid-value', label + ' must be an absolute URI')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new RavenTypeError('invalid-value', label + ' must not contain credentials')
  }
  const allowedSchemes: Record<Exclude<SourceOrigin, 'web'>, readonly string[]> = {
    local: ['file:'],
    'llm-wiki': ['file:', 'llm-wiki:'],
    mcp: ['mcp:'],
  }
  if (!allowedSchemes[origin].includes(parsed.protocol)) {
    throw new RavenTypeError('invalid-value', label + ' has a scheme incompatible with Source origin ' + origin)
  }
  return parsed.href
}

function parseRepresentation(
  value: unknown,
  resource: RavenSourceResource,
): RavenSourceRepresentation | null {
  if (value === null) {
    if (resource.origin === 'web') {
      throw new RavenTypeError('invalid-value', 'a web Source must name its Markdown conversion provenance')
    }
    return null
  }
  const input = record(value, 'source.representation')
  assertOnlyKeys(input, ['format', 'derivation', 'coverage', 'producedBy', 'inspectionCallId', 'markdown'], 'source.representation')
  if (input.format !== 'markdown') {
    throw new RavenTypeError('invalid-value', 'source.representation.format must be markdown')
  }
  const derivation = member(input.derivation, ['original', 'converted'] as const, 'source.representation.derivation')
  const coverage = member(input.coverage, ['full', 'segment', 'unknown'] as const, 'source.representation.coverage')
  const producedBy = boundedText(input.producedBy, 'source.representation.producedBy', RAVEN_LIMITS.sourceProducedByChars)
  const inspectionCallId = optionalBoundedText(input.inspectionCallId, 'source.representation.inspectionCallId', RAVEN_LIMITS.sourceInspectionCallIdChars)
  const markdown = input.markdown
  if (markdown !== undefined && typeof markdown !== 'string') {
    throw new RavenTypeError('invalid-value', 'source.representation.markdown must be a string')
  }
  if (typeof markdown === 'string' && markdown.length > RAVEN_LIMITS.sourceMarkdownChars) {
    throw new RavenTypeError('limit-exceeded', 'source.representation.markdown must be at most ' + RAVEN_LIMITS.sourceMarkdownChars + ' characters')
  }
  if (resource.origin !== 'web' && markdown === undefined) {
    throw new RavenTypeError('invalid-value', 'a non-web Markdown representation must include its exact markdown bytes')
  }
  if (resource.origin !== 'web' && inspectionCallId === undefined) {
    throw new RavenTypeError('invalid-value', 'a non-web Markdown representation must name its Harness inspectionCallId')
  }
  if (resource.origin === 'web' && coverage !== 'unknown') {
    throw new RavenTypeError('invalid-value', 'web representation coverage is determined by re-fetch and must be unknown at registration')
  }
  if (resource.origin === 'web' && inspectionCallId !== undefined) {
    throw new RavenTypeError('invalid-value', 'web Sources are independently re-fetched and must not claim an inspectionCallId')
  }
  const mediaType = resource.mediaType?.split(';', 1)[0]?.trim().toLowerCase()
  if (derivation === 'original' && mediaType !== 'text/markdown') {
    throw new RavenTypeError('invalid-value', 'an original Markdown representation requires resource.mediaType=text/markdown')
  }
  return {
    format: 'markdown',
    derivation,
    coverage,
    producedBy,
    ...(inspectionCallId === undefined ? {} : { inspectionCallId }),
    ...(markdown === undefined ? {} : { markdown }),
  }
}

function parseSourceResource(input: Record<string, unknown>): {
  resource: RavenSourceResource
  representation: RavenSourceRepresentation | null
  url: string
} {
  if (input.resource === undefined) {
    const url = canonicalUri(input.url, 'source.url', 'web')
    return {
      url,
      resource: { origin: 'web', uri: url },
      representation: { format: 'markdown', derivation: 'converted', coverage: 'unknown', producedBy: 'web_fetch' },
    }
  }
  if (!Object.hasOwn(input, 'representation')) {
    throw new RavenTypeError('invalid-value', 'a unified Source must provide representation (or null on conversion failure)')
  }
  const raw = record(input.resource, 'source.resource')
  assertOnlyKeys(raw, ['origin', 'uri', 'mediaType', 'sourceName'], 'source.resource')
  const origin = member<SourceOrigin>(raw.origin, SOURCE_ORIGINS, 'source.resource.origin')
  const uri = canonicalUri(raw.uri, 'source.resource.uri', origin)
  const mediaType = optionalBoundedText(raw.mediaType, 'source.resource.mediaType', RAVEN_LIMITS.sourceMediaTypeChars)
  const sourceName = optionalBoundedText(raw.sourceName, 'source.resource.sourceName', RAVEN_LIMITS.sourceNameChars)
  if ((origin === 'llm-wiki' || origin === 'mcp') && sourceName === undefined) {
    throw new RavenTypeError('invalid-value', 'source.resource.sourceName is required for ' + origin + ' Sources')
  }
  if ((origin === 'web' || origin === 'local') && sourceName !== undefined) {
    throw new RavenTypeError('invalid-value', 'source.resource.sourceName is not valid for ' + origin + ' Sources')
  }
  if (origin === 'mcp' && new URL(uri).hostname !== sourceName) {
    throw new RavenTypeError('invalid-value', 'an MCP resource URI authority must equal source.resource.sourceName')
  }
  if (origin === 'llm-wiki' && new URL(uri).protocol === 'llm-wiki:' && new URL(uri).hostname !== sourceName) {
    throw new RavenTypeError('invalid-value', 'an llm-wiki URI authority must equal source.resource.sourceName')
  }
  const url = input.url === undefined ? uri : canonicalUri(input.url, 'source.url', origin)
  if (url !== uri) throw new RavenError('evidence-conflict', 'source.url must equal source.resource.uri')
  const resource: RavenSourceResource = {
    origin,
    uri,
    ...(mediaType === undefined ? {} : { mediaType }),
    ...(sourceName === undefined ? {} : { sourceName }),
  }
  return { resource, representation: parseRepresentation(input.representation, resource), url }
}

const SOURCE_POLICY_KEYS = [
  'allowedWebHosts', 'blockedWebHosts', 'preferPrimary', 'localRoots', 'llmWikiRoots',
  'includedMcpSources', 'excludedMcpSources',
] as const

function policyStrings(value: unknown, label: string, transform: (value: string) => string = value => value): string[] {
  if (!Array.isArray(value)) throw new RavenTypeError('invalid-value', label + ' must be an array')
  if (value.length > RAVEN_LIMITS.sourcePolicyItems) {
    throw new RavenTypeError('limit-exceeded', label + ' may contain at most ' + RAVEN_LIMITS.sourcePolicyItems + ' items')
  }
  const parsed = value.map((item, index) => transform(boundedText(item, label + '[' + index + ']', RAVEN_LIMITS.sourcePolicyStringChars)))
  if (new Set(parsed).size !== parsed.length) throw new RavenTypeError('invalid-value', label + ' must not contain duplicates')
  return parsed
}

function policyHost(value: string): string {
  const host = value.toLowerCase()
  let parsed: URL
  try {
    parsed = new URL('https://' + host)
  } catch {
    throw new RavenTypeError('invalid-value', 'invalid Source Policy web host: ' + JSON.stringify(value))
  }
  if (parsed.hostname !== host || parsed.port !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new RavenTypeError('invalid-value', 'Source Policy web hosts must be bare host names: ' + JSON.stringify(value))
  }
  return host
}

function policyRoot(origin: 'local' | 'llm-wiki'): (value: string) => string {
  return value => canonicalUri(value, 'Source Policy root', origin)
}

export function parseSourcePolicy(value: unknown, base: RavenSourcePolicy, label = 'sourcePolicy'): RavenSourcePolicy {
  if (value === undefined) return base
  const input = record(value, label)
  assertOnlyKeys(input, SOURCE_POLICY_KEYS, label)
  const next: RavenSourcePolicy = {
    allowedWebHosts: input.allowedWebHosts === undefined ? base.allowedWebHosts : policyStrings(input.allowedWebHosts, label + '.allowedWebHosts', policyHost),
    blockedWebHosts: input.blockedWebHosts === undefined ? base.blockedWebHosts : policyStrings(input.blockedWebHosts, label + '.blockedWebHosts', policyHost),
    preferPrimary: input.preferPrimary === undefined ? base.preferPrimary : (() => {
      if (typeof input.preferPrimary !== 'boolean') throw new RavenTypeError('invalid-value', label + '.preferPrimary must be a boolean')
      return input.preferPrimary
    })(),
    localRoots: input.localRoots === undefined ? base.localRoots : policyStrings(input.localRoots, label + '.localRoots', policyRoot('local')),
    llmWikiRoots: input.llmWikiRoots === undefined ? base.llmWikiRoots : policyStrings(input.llmWikiRoots, label + '.llmWikiRoots', policyRoot('llm-wiki')),
    includedMcpSources: input.includedMcpSources === undefined ? base.includedMcpSources : policyStrings(input.includedMcpSources, label + '.includedMcpSources'),
    excludedMcpSources: input.excludedMcpSources === undefined ? base.excludedMcpSources : policyStrings(input.excludedMcpSources, label + '.excludedMcpSources'),
  }
  if (next.allowedWebHosts.some(host => next.blockedWebHosts.includes(host))) {
    throw new RavenTypeError('invalid-value', 'sourcePolicy cannot both allow and block the same web host')
  }
  if (next.includedMcpSources.some(name => next.excludedMcpSources.includes(name))) {
    throw new RavenTypeError('invalid-value', 'sourcePolicy cannot both include and exclude the same MCP source')
  }
  return next
}

function hostMatches(host: string, rule: string): boolean {
  return host === rule || host.endsWith('.' + rule)
}

function uriWithin(uri: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    if (uri === root) return true
    const prefix = root.endsWith('/') ? root : root + '/'
    return uri.startsWith(prefix)
  })
}

export function sourcePolicyViolation(source: RavenSourceRecord, policy: RavenSourcePolicy): string | undefined {
  const { origin, uri, sourceName } = source.resource
  if (origin === 'web') {
    const host = new URL(uri).hostname.toLowerCase()
    if (policy.blockedWebHosts.some(rule => hostMatches(host, rule))) return 'web host ' + host + ' is blocked'
    if (policy.allowedWebHosts.length > 0 && !policy.allowedWebHosts.some(rule => hostMatches(host, rule))) {
      return 'web host ' + host + ' is outside allowedWebHosts'
    }
  }
  if (origin === 'local') {
    if (policy.localRoots.length === 0) return 'no localRoots are included by this Task'
    if (!uriWithin(uri, policy.localRoots)) return 'local resource is outside localRoots'
  }
  if (origin === 'llm-wiki') {
    if (policy.llmWikiRoots.length === 0) return 'no llmWikiRoots are included by this Task'
    if (!uriWithin(uri, policy.llmWikiRoots)) return 'llm-wiki resource is outside llmWikiRoots'
  }
  if (origin === 'mcp') {
    if (sourceName === undefined) return 'MCP resource has no sourceName'
    if (policy.includedMcpSources.length === 0 && policy.excludedMcpSources.length === 0) {
      return 'no MCP sources are included by this Task'
    }
    if (policy.excludedMcpSources.includes(sourceName)) return 'MCP source ' + sourceName + ' is excluded'
    if (policy.includedMcpSources.length > 0 && !policy.includedMcpSources.includes(sourceName)) {
      return 'MCP source ' + sourceName + ' is outside includedMcpSources'
    }
  }
  return undefined
}

export function parseSources(
  value: unknown,
  existing: readonly RavenSourceRecord[],
  inspectedAt: string,
): RavenSourceRecord[] {
  const byId = new Map(existing.map(source => [source.sourceId, source]))
  const idByIdentity = new Map(existing.map(source => [source.resource.uri, source.sourceId]))
  for (const raw of optionalArray(value, 'sources')) {
    const input = record(raw, 'source')
    assertOnlyKeys(input, [
      'sourceId', 'url', 'resource', 'representation', 'title', 'locator', 'excerpt', 'role', 'sourceFamily', 'asOf',
    ], 'source')
    const sourceId = stableId(input.sourceId, 'source.sourceId')
    const { resource, representation, url } = parseSourceResource(input)
    const identity = resource.uri
    const otherId = idByIdentity.get(identity)
    if (otherId !== undefined && otherId !== sourceId) {
      throw new RavenError('evidence-conflict', `source resource ${resource.origin}:${resource.uri} is already registered as ${otherId}`)
    }
    const current = byId.get(sourceId)
    if (current !== undefined
      && (current.resource.uri !== identity
        || JSON.stringify(current.resource) !== JSON.stringify(resource))) {
      throw new RavenError('evidence-conflict', `source ID ${sourceId} is already bound to ${current.resource.origin}:${current.resource.uri}`)
    }
    const sourceFamily = optionalBoundedText(input.sourceFamily, 'source.sourceFamily', RAVEN_LIMITS.sourceFamilyChars)
    const asOf = optionalBoundedText(input.asOf, 'source.asOf', RAVEN_LIMITS.sourceAsOfChars)
    const next: RavenSourceRecord = {
      sourceId,
      url,
      resource,
      representation,
      title: boundedText(input.title, 'source.title', RAVEN_LIMITS.sourceTitleChars),
      locator: boundedText(input.locator, 'source.locator', RAVEN_LIMITS.sourceLocatorChars),
      excerpt: boundedText(input.excerpt, 'source.excerpt', RAVEN_LIMITS.sourceExcerptChars),
      role: input.role === undefined
        ? 'secondary'
        : member<SourceRole>(input.role, SOURCE_ROLES, 'source.role'),
      ...(sourceFamily === undefined ? {} : { sourceFamily }),
      ...(asOf === undefined ? {} : { asOf }),
      inspectedAt,
      check: { status: 'unchecked' },
    }
    if (current !== undefined) {
      const sameEvidence = current.url === next.url
        && JSON.stringify(current.resource) === JSON.stringify(next.resource)
        && JSON.stringify(current.representation) === JSON.stringify(next.representation)
        && current.title === next.title
        && current.locator === next.locator
        && current.excerpt === next.excerpt
        && current.role === next.role
        && current.sourceFamily === next.sourceFamily
        && current.asOf === next.asOf
      // A Source the verifier refused (`failed` or `unavailable`) may be repaired under
      // the same ID and returned to `unchecked` for re-verification.
      const refused = current.check.status === 'failed' || current.check.status === 'unavailable'
      if (!sameEvidence && !refused) {
        throw new RavenError(
          'evidence-conflict',
          `source ID ${sourceId} cannot be rewritten while its check is ${current.check.status};`
          + ' register changed evidence under a new Source ID, or repair this one after a check refuses it',
        )
      }
      byId.set(sourceId, sameEvidence ? current : next)
    } else {
      byId.set(sourceId, next)
    }
    idByIdentity.set(identity, sourceId)
  }
  if (byId.size > RAVEN_LIMITS.sources) {
    throw new RavenError('limit-exceeded', `Raven Task may retain at most ${RAVEN_LIMITS.sources} Sources`)
  }
  return [...byId.values()]
}

export function parseClaims(
  value: unknown,
  existing: readonly RavenClaimRecord[],
  knownSourceIds: ReadonlySet<string>,
  insightCandidates: readonly RavenInsightCandidate[],
): RavenClaimRecord[] {
  const existingById = new Map(existing.map(claim => [claim.claimId, claim]))
  const byId = new Map(existingById)
  const candidateById = new Map(insightCandidates.map(insight => [insight.insightId, insight]))
  for (const raw of optionalArray(value, 'claims')) {
    const input = record(raw, 'claim')
    assertOnlyKeys(input, [
      'claimId', 'text', 'kind', 'importance', 'disposition', 'sourceIds', 'insightId',
      'derivedFromClaimIds', 'assumptions', 'contradicts',
    ], 'claim')
    const claimId = stableId(input.claimId, 'claim.claimId')
    const text = boundedText(input.text, 'claim.text', RAVEN_LIMITS.claimTextChars)
    const current = byId.get(claimId)
    if (current !== undefined && current.text !== text) {
      throw new RavenError('evidence-conflict', `claim ID ${claimId} cannot be reused for different text`)
    }
    const sourceIds = optionalArray(input.sourceIds, 'claim.sourceIds')
      .map(sourceId => stableId(sourceId, 'claim.sourceIds[]'))
    if (sourceIds.length > RAVEN_LIMITS.sources) {
      throw new RavenError('limit-exceeded', `claim.sourceIds may contain at most ${RAVEN_LIMITS.sources} Source IDs`)
    }
    if (new Set(sourceIds).size !== sourceIds.length) {
      throw new RavenError('evidence-conflict', `claim ${claimId} contains duplicate Source IDs`)
    }
    for (const sourceId of sourceIds) {
      if (!knownSourceIds.has(sourceId)) throw new RavenError('evidence-conflict', `claim ${claimId} references unknown source ${sourceId}`)
    }
    const kind = member<ClaimKind>(input.kind, CLAIM_KINDS, 'claim.kind')
    const importance = member<ClaimImportance>(input.importance, CLAIM_IMPORTANCE, 'claim.importance')
    const disposition = member<ClaimDisposition>(input.disposition, CLAIM_DISPOSITIONS, 'claim.disposition')
    if (current !== undefined && current.kind !== kind) {
      throw new RavenError('evidence-conflict', `claim ID ${claimId} cannot change kind`)
    }
    const insightId = input.insightId === undefined ? undefined : stableId(input.insightId, 'claim.insightId')
    const derivedFromClaimIds = optionalArray(input.derivedFromClaimIds, 'claim.derivedFromClaimIds')
      .map(other => stableId(other, 'claim.derivedFromClaimIds[]'))
    const assumptions = optionalArray(input.assumptions, 'claim.assumptions')
      .map((assumption, index) => boundedText(
        assumption,
        `claim.assumptions[${index}]`,
        RAVEN_LIMITS.insightAssumptionChars,
      ))
    if (derivedFromClaimIds.length > RAVEN_LIMITS.claims) {
      throw new RavenError('limit-exceeded', `claim.derivedFromClaimIds may name at most ${RAVEN_LIMITS.claims} Claim IDs`)
    }
    if (assumptions.length > RAVEN_LIMITS.insightAssumptions) {
      throw new RavenError('limit-exceeded', `claim.assumptions may contain at most ${RAVEN_LIMITS.insightAssumptions} assumptions`)
    }
    if (new Set(derivedFromClaimIds).size !== derivedFromClaimIds.length) {
      throw new RavenError('evidence-conflict', `claim ${claimId} contains duplicate analysis-premise links`)
    }
    if (new Set(assumptions).size !== assumptions.length) {
      throw new RavenError('evidence-conflict', `claim ${claimId} contains duplicate assumptions`)
    }
    if (derivedFromClaimIds.includes(claimId)) {
      throw new RavenError('evidence-conflict', `analysis claim ${claimId} cannot derive from itself`)
    }
    if (current?.insightId !== undefined
      && (current.insightId !== insightId
        || JSON.stringify(current.derivedFromClaimIds ?? []) !== JSON.stringify(derivedFromClaimIds)
        || JSON.stringify(current.assumptions ?? []) !== JSON.stringify(assumptions))) {
      throw new RavenError('evidence-conflict', `analysis lineage for claim ${claimId} is immutable`)
    }
    if (kind === 'external') {
      if ((disposition === 'supported' || disposition === 'qualified') && sourceIds.length === 0) {
        throw new RavenError('evidence-conflict', `external claim ${claimId} requires at least one source`)
      }
      if (input.insightId !== undefined
        || input.derivedFromClaimIds !== undefined
        || input.assumptions !== undefined) {
        throw new RavenError(
          'evidence-conflict',
          `Insight Candidate ${insightId ?? 'unknown'} cannot be promoted as external fact; promote it as kind=analysis with explicit Claim lineage`,
        )
      }
    } else if (sourceIds.length > 0) {
      throw new RavenError('evidence-conflict', `analysis claim ${claimId} must use Claim lineage rather than direct Source IDs`)
    }
    const contradicts = optionalArray(input.contradicts, 'claim.contradicts')
      .map(other => stableId(other, 'claim.contradicts[]'))
    if (contradicts.length > RAVEN_LIMITS.claims) {
      throw new RavenError('limit-exceeded', `claim.contradicts may name at most ${RAVEN_LIMITS.claims} Claim IDs`)
    }
    if (new Set(contradicts).size !== contradicts.length) {
      throw new RavenError('evidence-conflict', `claim ${claimId} contains duplicate contradiction links`)
    }
    if (contradicts.includes(claimId)) throw new RavenError('evidence-conflict', `claim ${claimId} cannot contradict itself`)
    byId.set(claimId, {
      claimId,
      text,
      kind,
      importance,
      disposition,
      sourceIds,
      ...(current?.legacySourceIds === undefined
        || input.insightId !== undefined
        || input.derivedFromClaimIds !== undefined
        || input.assumptions !== undefined
        ? {}
        : { legacySourceIds: current.legacySourceIds }),
      ...(insightId === undefined ? {} : { insightId }),
      ...(derivedFromClaimIds.length === 0 ? {} : { derivedFromClaimIds }),
      ...(assumptions.length === 0 ? {} : { assumptions }),
      ...(contradicts.length === 0 ? {} : { contradicts }),
    })
  }
  for (const claim of byId.values()) {
    for (const other of claim.contradicts ?? []) {
      if (!byId.has(other)) throw new RavenError('evidence-conflict', `claim ${claim.claimId} contradicts unknown Claim ${other}`)
    }
    if (claim.kind !== 'analysis') continue
    const acceptedMaterial = claim.importance === 'material' && acceptedAnalysisPremise(claim)
    const previous = existingById.get(claim.claimId)
    const retainedLegacyAcceptance = previous?.kind === 'analysis'
      && previous.importance === 'material'
      && acceptedAnalysisPremise(previous)
      && previous.insightId === undefined
    if (acceptedMaterial && claim.insightId === undefined && !retainedLegacyAcceptance) {
      throw new RavenError(
        'evidence-conflict',
        `material analysis claim ${claim.claimId} requires an explicitly recorded Insight Candidate and Claim lineage`,
      )
    }
    if (claim.insightId === undefined) continue
    const candidate = candidateById.get(claim.insightId)
    if (candidate === undefined) {
      throw new RavenError('evidence-conflict', `analysis claim ${claim.claimId} references unknown Insight Candidate ${claim.insightId}`)
    }
    if (claim.text !== candidate.text
      || JSON.stringify(claim.derivedFromClaimIds ?? []) !== JSON.stringify(candidate.claimIds)
      || JSON.stringify(claim.assumptions ?? []) !== JSON.stringify(candidate.assumptions)) {
      throw new RavenError(
        'evidence-conflict',
        `analysis claim ${claim.claimId} must preserve Insight Candidate ${candidate.insightId} text, Claim lineage, and assumptions exactly`,
      )
    }
    const firstPromotion = previous?.insightId === undefined
    for (const premiseId of candidate.claimIds) {
      const premise = byId.get(premiseId)
      if (premise === undefined) {
        throw new RavenError('evidence-conflict', `analysis claim ${claim.claimId} derives from unknown Claim ${premiseId}`)
      }
      if (firstPromotion && acceptedMaterial && !acceptedAnalysisPremise(premise)) {
        throw new RavenError(
          'evidence-conflict',
          `Insight Candidate ${candidate.insightId} cannot be promoted because premise Claim ${premiseId} is ${premise.disposition}`,
        )
      }
    }
  }
  const claims = [...byId.values()]
  const cycle = analysisLineageCycle(claims)
  if (cycle !== undefined) {
    throw new RavenError('evidence-conflict', `analysis Claim lineage contains a cycle at ${cycle}`)
  }
  if (claims.length > RAVEN_LIMITS.claims) {
    throw new RavenError('limit-exceeded', `Raven Task may retain at most ${RAVEN_LIMITS.claims} Claims`)
  }
  return propagateAnalysisPremiseDispositions(claims).claims
}

function limitationFoldKey(kind: RavenLimitationKind, detail: string, sourceId?: string): string {
  const normalized = detail
    .toLowerCase()
    .replaceAll(/\d+/g, '#')
    .replaceAll(/[^a-z#\u4E00-\u9FFF]+/g, ' ')
    .trim()
    .slice(0, 160)
  return `${kind}\u0000${sourceId ?? ''}\u0000${normalized}`
}

interface LimitationAppend {
  readonly limitations: RavenLimitation[]
  readonly dropped: number
}

function nextLimitationOrdinal(existing: readonly RavenLimitation[]): number {
  let highest = 0
  for (const item of existing) {
    const ordinal = Number.parseInt(item.limitationId.slice(item.limitationId.lastIndexOf('-') + 1), 10)
    if (Number.isSafeInteger(ordinal) && ordinal > highest) highest = ordinal
  }
  return highest + 1
}

export function appendLimitations(
  existing: readonly RavenLimitation[],
  additions: readonly Omit<RavenLimitation, 'limitationId' | 'createdAt'>[],
  createdAt: string,
): LimitationAppend {
  const limitations = [...existing]
  const seen = new Set(limitations.map(item => limitationFoldKey(item.kind, item.detail, item.sourceId)))
  let ordinal = nextLimitationOrdinal(limitations)
  let dropped = 0
  for (const addition of additions) {
    const key = limitationFoldKey(addition.kind, addition.detail, addition.sourceId)
    if (seen.has(key)) continue
    if (limitations.length >= RAVEN_LIMITS.limitations) {
      dropped += 1
      continue
    }
    seen.add(key)
    limitations.push({
      limitationId: `${addition.kind}-${ordinal}`,
      kind: addition.kind,
      detail: addition.detail,
      ...(addition.sourceId === undefined ? {} : { sourceId: addition.sourceId }),
      createdAt,
    })
    ordinal += 1
  }
  return { limitations, dropped }
}

export function limitationCapIssue(dropped: number): string[] {
  return dropped === 0
    ? []
    : [`${dropped} Limitation(s) could not be recorded: the Task already holds the maximum of`
      + ` ${RAVEN_LIMITS.limitations}. The Task is unaffected; older Limitations still describe the same failures.`]
}

export function parseLimitations(
  value: unknown,
  existing: readonly RavenLimitation[],
  knownSourceIds: ReadonlySet<string>,
  createdAt: string,
): LimitationAppend {
  const additions: Omit<RavenLimitation, 'limitationId' | 'createdAt'>[] = []
  for (const raw of optionalArray(value, 'failures')) {
    const input = record(raw, 'failure')
    assertOnlyKeys(input, ['kind', 'detail', 'sourceId'], 'failure')
    const kind = member<RavenLimitationKind>(input.kind, LIMITATION_KINDS, 'failure.kind')
    const detail = boundedText(input.detail, 'failure.detail', RAVEN_LIMITS.limitationDetailChars)
    const sourceId = input.sourceId === undefined
      ? undefined
      : stableId(input.sourceId, 'failure.sourceId')
    if (sourceId !== undefined && !knownSourceIds.has(sourceId)) {
      throw new RavenError('evidence-conflict', `failure references unknown source ${sourceId}`)
    }
    additions.push({ kind, detail, ...(sourceId === undefined ? {} : { sourceId }) })
  }
  return appendLimitations(existing, additions, createdAt)
}

export function propagateSourceChecks(
  claims: readonly RavenClaimRecord[],
  limitations: readonly RavenLimitation[],
  sources: readonly RavenSourceRecord[],
  createdAt: string,
): { claims: RavenClaimRecord[]; limitations: RavenLimitation[]; droppedLimitations: number } {
  const checkById = new Map(sources.map(source => [source.sourceId, source.check]))
  const sourcePropagatedClaims = claims.map((claim): RavenClaimRecord => {
    if (claim.kind !== 'external') return claim
    const hasUsableSupport = claim.sourceIds.some(sourceId => checkById.get(sourceId)?.status === 'reachable')
    if (claim.disposition === 'deferred' && claim.deferredFrom !== undefined && hasUsableSupport) {
      const { deferredFrom, ...restored } = claim
      return { ...restored, disposition: deferredFrom }
    }
    if ((claim.disposition === 'supported' || claim.disposition === 'qualified') && !hasUsableSupport) {
      return { ...claim, disposition: 'deferred', deferredFrom: claim.disposition }
    }
    return claim
  })
  const propagatedClaims = propagateAnalysisPremiseDispositions(sourcePropagatedClaims).claims
  const activeLimitations = limitations.filter((item) => {
    if (item.kind !== 'source' || item.sourceId === undefined) return true
    const generated = item.detail.startsWith(`Source ${item.sourceId} failed verification:`)
    return !generated || checkById.get(item.sourceId)?.status !== 'reachable'
  })
  const alreadyRecorded = new Set(activeLimitations
    .filter(item => item.kind === 'source' && item.sourceId !== undefined)
    .map(item => item.sourceId))
  const additions = sources
    .filter(source => source.check.status !== 'unchecked'
      && source.check.status !== 'reachable'
      && !alreadyRecorded.has(source.sourceId))
    .map(source => ({
      kind: 'source' as const,
      sourceId: source.sourceId,
      detail: `Source ${source.sourceId} failed verification: ${source.check.status === 'unchecked' ? 'unchecked' : source.check.detail ?? source.check.status}`,
    }))
  const appended = appendLimitations(activeLimitations, additions, createdAt)
  return {
    claims: propagatedClaims,
    limitations: appended.limitations,
    droppedLimitations: appended.dropped,
  }
}

function citationIds(artifact: string): string[] {
  return [...artifact.matchAll(/\[@([A-Za-z0-9][A-Za-z0-9._-]{0,63})\]/g)]
    .map(match => match[1])
    .filter((id): id is string => id !== undefined)
}

const markdownParser = new MarkdownIt('commonmark')
const FRONTMATTER_OPEN = /^---$/
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)$/

function stripFrontmatter(artifact: string): string {
  const source = artifact.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '')
  const lines = source.split('\n')
  if (!FRONTMATTER_OPEN.test(lines[0] ?? '')) return source
  const close = lines.findIndex((line, index) => index > 0 && FRONTMATTER_CLOSE.test(line))
  return close === -1 ? source : lines.slice(close + 1).join('\n')
}

function scannableInlineText(children: readonly Token[] | null): string {
  let text = ''
  for (const child of children ?? []) {
    switch (child.type) {
      case 'code_inline':
        text += ' '
        break
      case 'link_open': {
        const href = child.attrGet('href')
        if (typeof href === 'string') text += ` ${href} `
        break
      }
      case 'image': {
        const src = child.attrGet('src')
        if (typeof src === 'string') text += ` ${src} `
        text += scannableInlineText(child.children)
        break
      }
      case 'em_open':
      case 'em_close':
      case 'strong_open':
      case 'strong_close':
        text += child.markup
        break
      case 'softbreak':
      case 'hardbreak':
        text += '\n'
        break
      default:
        text += child.content
    }
  }
  return text
}

/** Read URL-bearing prose: frontmatter, fenced and indented code, and inline code are not prose; link definitions emit no token. */
function citationScannableText(artifact: string): string {
  const segments: string[] = []
  for (const token of markdownParser.parse(stripFrontmatter(artifact), {})) {
    if (token.type === 'fence' || token.type === 'code_block') continue
    if (token.type === 'inline') segments.push(scannableInlineText(token.children))
    else if (token.content.length > 0) segments.push(token.content)
  }
  return segments.join('\n')
}

function urlIsAuthorized(url: URL, knownUrls: ReadonlySet<string>): boolean {
  const withoutFragment = new URL(url.href)
  withoutFragment.hash = ''
  const bases = [url.href, withoutFragment.href]
  const candidates = new Set(bases)
  for (const base of bases) {
    const parsed = new URL(base)
    parsed.pathname = parsed.pathname.endsWith('/') && parsed.pathname !== '/'
      ? parsed.pathname.slice(0, -1)
      : `${parsed.pathname}/`
    candidates.add(parsed.href)
  }
  for (const candidate of candidates) {
    if (knownUrls.has(candidate)) return true
  }
  return false
}

export function validateArtifactCitations(
  artifact: string,
  sources: readonly RavenSourceRecord[],
  claims: readonly RavenClaimRecord[],
): void {
  const cited = new Set(citationIds(artifact))
  const known = new Set(sources.map(source => source.sourceId))
  for (const sourceId of cited) {
    if (!known.has(sourceId)) throw new RavenError('evidence-conflict', `artifact cites unknown source ${sourceId}`)
  }
  const knownUrls = new Set(sources.map(source => source.url))
  for (const match of citationScannableText(artifact).matchAll(/(?:https?|file|llm-wiki|mcp):\/\/[^\s<>\]]+/g)) {
    const rawUrl = match[0].replace(/[),.;!?]+$/, '')
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      throw new RavenError('evidence-conflict', `artifact contains invalid external URL ${rawUrl}`)
    }
    if (!urlIsAuthorized(url, knownUrls)) {
      throw new RavenError('evidence-conflict', `artifact contains unregistered external URL ${rawUrl}`)
    }
  }
  for (const claim of claims) {
    if (claim.kind !== 'external' || claim.importance !== 'material') continue
    if (claim.disposition !== 'supported' && claim.disposition !== 'qualified') continue
    if (!claim.sourceIds.some(sourceId => cited.has(sourceId))) {
      throw new RavenError('evidence-conflict', `material claim ${claim.claimId} has no source citation in the artifact`)
    }
  }
}

export function relevantSources(
  artifact: string,
  sources: readonly RavenSourceRecord[],
  claims: readonly RavenClaimRecord[],
): RavenSourceRecord[] {
  const relevantIds = new Set(citationIds(artifact))
  for (const claim of claims) {
    if (claim.kind !== 'external') continue
    if (claim.disposition !== 'supported' && claim.disposition !== 'qualified') continue
    for (const sourceId of claim.sourceIds) relevantIds.add(sourceId)
  }
  return sources.filter(source => relevantIds.has(source.sourceId))
}

function validatedVerifierResults(
  selected: readonly RavenSourceRecord[],
  value: unknown,
): SourceCheckResult[] {
  if (!Array.isArray(value)) throw new Error('source verifier protocol response must be an array')
  const expected = new Set(selected.map(source => source.sourceId))
  const requestedById = new Map(selected.map(source => [source.sourceId, source]))
  const seen = new Set<string>()
  const results: SourceCheckResult[] = []
  for (const raw of value) {
    const result = record(raw, 'source verifier result')
    assertOnlyKeys(result, ['sourceId', 'status', 'checkedAt', 'statusCode', 'resolvedUrl', 'detail'], 'source verifier result')
    const sourceId = requiredText(result.sourceId, 'source verifier result.sourceId')
    if (!expected.has(sourceId)) throw new Error(`source verifier protocol returned unknown source ${sourceId}`)
    if (seen.has(sourceId)) throw new Error(`source verifier protocol returned duplicate source ${sourceId}`)
    seen.add(sourceId)
    const status = member(result.status, ['reachable', 'failed', 'unavailable'] as const, 'source verifier result.status')
    const resultCheckedAt = requiredText(result.checkedAt, 'source verifier result.checkedAt')
    if (!Number.isFinite(Date.parse(resultCheckedAt))) {
      throw new Error(`source verifier protocol returned invalid checkedAt for ${sourceId}`)
    }
    let statusCode: number | undefined
    if (result.statusCode !== undefined) {
      if (!Number.isSafeInteger(result.statusCode)
        || (result.statusCode as number) < 100
        || (result.statusCode as number) > 599) {
        throw new Error(`source verifier protocol returned invalid statusCode for ${sourceId}`)
      }
      statusCode = result.statusCode as number
    }
    const requested = requestedById.get(sourceId)
    if (requested === undefined) throw new Error(`source verifier protocol lost request for ${sourceId}`)
    let resolvedUrl: string | undefined
    if (result.resolvedUrl !== undefined) resolvedUrl = canonicalSourceUrl(requiredText(result.resolvedUrl, 'source verifier result.resolvedUrl'))
    const detail = optionalBoundedText(result.detail, 'source verifier result.detail', RAVEN_LIMITS.limitationDetailChars)
    if (requested.resource.origin === 'web') {
      if (status !== 'unavailable' && (statusCode === undefined || resolvedUrl === undefined)) {
        throw new Error(`source verifier protocol omitted HTTP identity for ${sourceId}`)
      }
      if (status === 'reachable' && (statusCode === undefined || statusCode < 200 || statusCode >= 400)) {
        throw new Error(`source verifier protocol marked non-success HTTP status reachable for ${sourceId}`)
      }
      if (status === 'reachable' && resolvedUrl !== undefined && !sameSourceIdentity(requested.url, resolvedUrl)) {
        throw new Error(`source verifier protocol marked a cross-host redirect reachable for ${sourceId}`)
      }
    } else if (statusCode !== undefined || resolvedUrl !== undefined) {
      throw new Error(`source verifier protocol returned HTTP identity for non-web source ${sourceId}`)
    }
    if (status !== 'reachable' && detail === undefined) {
      throw new Error(`source verifier protocol omitted failure detail for ${sourceId}`)
    }
    results.push({
      sourceId,
      status,
      checkedAt: resultCheckedAt,
      ...(statusCode === undefined ? {} : { statusCode }),
      ...(resolvedUrl === undefined ? {} : { resolvedUrl }),
      ...(detail === undefined ? {} : { detail }),
    })
  }
  const missing = [...expected].filter(sourceId => !seen.has(sourceId))
  if (missing.length > 0) throw new Error(`source verifier protocol omitted source(s): ${missing.join(', ')}`)
  return results
}

export async function checkSources(
  verifier: SourceVerifier,
  allSources: readonly RavenSourceRecord[],
  selected: readonly RavenSourceRecord[],
  policy: RavenSourcePolicy,
  artifactSha256: string,
  checkedAt: string,
  execution: RavenExecution,
): Promise<{ sources: RavenSourceRecord[]; receipt: RavenVerificationReceipt }> {
  const signal = execution.signal
  let observed: readonly SourceCheckResult[]
  const allowed = selected.filter(source => sourcePolicyViolation(source, policy) === undefined)
  const policyResults: SourceCheckResult[] = selected.flatMap((source) => {
    const violation = sourcePolicyViolation(source, policy)
    return violation === undefined ? [] : [{
      sourceId: source.sourceId,
      status: 'unavailable' as const,
      checkedAt,
      detail: `Task Source Policy excludes ${source.resource.origin} resource ${source.resource.uri}: ${violation}`,
    }]
  })
  try {
    const raw: unknown = await settleWithAbort(verifier.verify(allowed.map(source => ({
      sourceId: source.sourceId,
      url: source.url,
      resource: source.resource,
      representation: source.representation,
      ...(source.inspectionSha256 === undefined ? {} : { inspectionSha256: source.inspectionSha256 }),
      locator: source.locator,
      excerpt: source.excerpt,
    })), signal, execution), signal)
    try {
      observed = [...policyResults, ...validatedVerifierResults(allowed, raw)]
    } catch (error) {
      throw new RavenError('verifier-protocol', `source verifier protocol error: ${compactError(error)}`, { cause: error })
    }
  } catch (error) {
    signal.throwIfAborted()
    const message = compactError(error)
    const detail = message.includes('source verifier protocol')
      ? message
      : `source verifier unavailable: ${message}`
    observed = [...policyResults, ...allowed.map(source => ({
      sourceId: source.sourceId,
      status: 'unavailable' as const,
      checkedAt,
      detail,
    }))]
  }
  signal.throwIfAborted()
  const byId = new Map(observed.map(result => [result.sourceId, result]))
  const selectedIds = new Set(selected.map(source => source.sourceId))
  const sources = allSources.map((source): RavenSourceRecord => {
    if (!selectedIds.has(source.sourceId)) return source
    const result = byId.get(source.sourceId)
    const check: RavenSourceCheck = result === undefined
      ? { status: 'unavailable', checkedAt, detail: 'source verifier returned no result' }
      : {
          status: result.status,
          checkedAt: result.checkedAt,
          ...(result.statusCode === undefined ? {} : { statusCode: result.statusCode }),
          ...(result.resolvedUrl === undefined ? {} : { resolvedUrl: result.resolvedUrl }),
          ...(result.detail === undefined ? {} : { detail: result.detail }),
        }
    const inspectionSha256 = source.resource.origin !== 'web'
      && source.representation !== null
      && result?.status === 'reachable'
      ? sourceInspectionSha256(source.resource, source.representation)
      : source.inspectionSha256
    return {
      ...source,
      ...(inspectionSha256 === undefined ? {} : { inspectionSha256 }),
      check,
    }
  })
  const checks = sources.filter(source => selectedIds.has(source.sourceId)).map(source => source.check)
  const reachable = checks.filter(check => check.status === 'reachable').length
  const failed = checks.filter(check => check.status === 'failed').length
  const unavailable = checks.filter(check => check.status === 'unavailable').length
  return {
    sources,
    receipt: {
      verifiedAt: checkedAt,
      mode: selected.some(source => source.resource.origin !== 'web')
        ? 'source'
        : selected.length > 0 && reachable + failed > 0 ? 'remote' : 'structural-only',
      checked: selected.length,
      reachable,
      failed,
      unavailable,
      artifactSha256,
    },
  }
}
