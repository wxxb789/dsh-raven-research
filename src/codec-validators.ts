import { Buffer } from 'node:buffer'

import {
  analysisLineageCycle,
  propagateAnalysisPremiseDispositions,
  semanticTextFold,
  semanticTextSimilarity,
  skeletonSemanticText,
} from './analysis.js'
import {
  CLAIM_DISPOSITIONS,
  CLAIM_IMPORTANCE,
  CLAIM_KINDS,
  DRAFT_PATHS,
  DRAFT_RECOMMENDATIONS,
  DRAFT_STATUSES,
  INSIGHT_CONFIDENCE,
  INSIGHT_KINDS,
  INSIGHT_PATTERNS,
  RAVEN_LIMITS,
  SKELETON_RECOMMENDATION_KINDS,
  SKELETON_SELECTION_ACTORS,
  SOURCE_ORIGINS,
  SOURCE_ROLES,
  STRUCTURE_MODES,
  SUMMARY_DEBT_LEVELS,
  SYNTHESIS_PURPOSES,
  type RavenArgumentSkeleton,
  type RavenClaimRecord,
  type RavenInsightCandidate,
  type RavenSourceCheck,
  type RavenSourcePolicy,
  type RavenSourceRepresentation,
  type RavenSourceResource,
} from './domain.js'
import { sourceInspectionSha256 } from './source.js'
import { canonicalSourceUrl, sameSourceIdentity } from './url.js'

const CHECK_STATUSES = ['reachable', 'failed', 'unavailable'] as const
export const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/
export const STABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

export function isString(value: unknown, nonEmpty = true): value is string {
  return typeof value === 'string' && (!nonEmpty || value.trim().length > 0)
}

export function isInteger(value: unknown, minimum = 0): value is number {
  return Number.isSafeInteger(value) && (value as number) >= minimum
}

export function isMember<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === 'string' && values.includes(value as T)
}

export function isTimestamp(value: unknown): value is string {
  return isString(value) && Number.isFinite(Date.parse(value))
}

function validUrl(value: unknown): value is string {
  if (!isString(value)) return false
  try {
    canonicalSourceUrl(value)
    return true
  } catch {
    return false
  }
}

export function uniqueStrings(value: unknown, valid: (item: string) => boolean = () => true): value is string[] {
  return Array.isArray(value)
    && value.every(item => isString(item) && valid(item))
    && new Set(value).size === value.length
}

function sameStrings(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value)
    && value.length === expected.length
    && value.every((item, index) => item === expected[index])
}

export function jsonWithinBudget(value: unknown, maximum: number): boolean {
  const stack: unknown[] = [value]
  let bytes = 0
  const add = (count: number) => {
    bytes += count
    return bytes <= maximum
  }
  while (stack.length > 0) {
    const item = stack.pop()
    if (item === null || item === undefined || typeof item === 'function' || typeof item === 'symbol') {
      if (!add(4)) return false
      continue
    }
    if (typeof item === 'string') {
      if (!add(Buffer.byteLength(JSON.stringify(item), 'utf8'))) return false
      continue
    }
    if (typeof item === 'number' || typeof item === 'boolean' || typeof item === 'bigint') {
      let encoded: string
      try {
        encoded = JSON.stringify(item) ?? 'null'
      } catch {
        return false
      }
      if (!add(Buffer.byteLength(encoded, 'utf8'))) return false
      continue
    }
    if (typeof item !== 'object') return false
    if (Array.isArray(item)) {
      if (!add(2 + Math.max(0, item.length - 1))) return false
      for (const child of item) stack.push(child)
      continue
    }
    const entries = Object.entries(item)
    if (!add(2 + Math.max(0, entries.length - 1))) return false
    for (const [key, child] of entries) {
      if (!add(Buffer.byteLength(JSON.stringify(key), 'utf8') + 1)) return false
      stack.push(child)
    }
  }
  return true
}

function validUri(value: unknown, origin: string): value is string {
  if (!isString(value) || value.length > RAVEN_LIMITS.sourceLocatorChars) return false
  if (origin === 'web') return validUrl(value)
  try {
    const parsed = new URL(value)
    const schemeMatches = origin === 'local'
      ? parsed.protocol === 'file:'
      : origin === 'llm-wiki'
        ? parsed.protocol === 'file:' || parsed.protocol === 'llm-wiki:'
        : origin === 'mcp' && parsed.protocol === 'mcp:'
    return parsed.username === '' && parsed.password === '' && parsed.href === value && schemeMatches
  } catch {
    return false
  }
}

function validPolicyHost(value: string): boolean {
  if (value !== value.trim() || value !== value.toLowerCase()) return false
  try {
    const parsed = new URL(`https://${value}`)
    return parsed.hostname === value && parsed.port === '' && parsed.pathname === '/' && parsed.search === '' && parsed.hash === ''
  } catch {
    return false
  }
}

function validPolicyRoot(value: string, origin: 'local' | 'llm-wiki'): boolean {
  if (value !== value.trim() || !validUri(value, origin)) return false
  return new URL(value).href === value
}

export function validPolicy(value: unknown): value is RavenSourcePolicy {
  const policy = asObject(value)
  if (policy === undefined || !exactKeys(policy, [
    'allowedWebHosts', 'blockedWebHosts', 'preferPrimary', 'localRoots', 'llmWikiRoots',
    'includedMcpSources', 'excludedMcpSources',
  ]) || typeof policy.preferPrimary !== 'boolean') return false
  const lists = ['allowedWebHosts', 'blockedWebHosts', 'localRoots', 'llmWikiRoots', 'includedMcpSources', 'excludedMcpSources'] as const
  for (const key of lists) {
    if (!uniqueStrings(policy[key], item => item.length <= RAVEN_LIMITS.sourcePolicyStringChars)
      || policy[key].length > RAVEN_LIMITS.sourcePolicyItems) return false
  }
  const typed = policy as unknown as RavenSourcePolicy
  if (typed.allowedWebHosts.some(host => !validPolicyHost(host))
    || typed.blockedWebHosts.some(host => !validPolicyHost(host))
    || typed.localRoots.some(root => !validPolicyRoot(root, 'local'))
    || typed.llmWikiRoots.some(root => !validPolicyRoot(root, 'llm-wiki'))
    || typed.includedMcpSources.some(name => name !== name.trim())
    || typed.excludedMcpSources.some(name => name !== name.trim())) return false
  const overlaps = (left: readonly string[], right: readonly string[]) => left.some(item => right.includes(item))
  return !overlaps(typed.allowedWebHosts, typed.blockedWebHosts)
    && !overlaps(typed.includedMcpSources, typed.excludedMcpSources)
}

function validRepresentation(value: unknown, resourceValue: unknown): boolean {
  const resource = asObject(resourceValue)
  if (resource === undefined || !isMember(resource.origin, SOURCE_ORIGINS)) return false
  if (value === null) return resource.origin !== 'web'
  const representation = asObject(value)
  if (representation === undefined
    || !exactKeys(representation, ['format', 'derivation', 'coverage', 'producedBy', 'inspectionCallId', 'markdown'])
    || representation.format !== 'markdown'
    || !isMember(representation.derivation, ['original', 'converted'] as const)
    || !isMember(representation.coverage, ['full', 'segment', 'unknown'] as const)
    || !isString(representation.producedBy)
    || representation.producedBy.length > RAVEN_LIMITS.sourceProducedByChars
    || (representation.inspectionCallId !== undefined
      && (!isString(representation.inspectionCallId) || representation.inspectionCallId.length > RAVEN_LIMITS.sourceInspectionCallIdChars))
    || (representation.markdown !== undefined
      && (!isString(representation.markdown, false) || representation.markdown.length > RAVEN_LIMITS.sourceMarkdownChars))
    || (resource.origin !== 'web' && (representation.markdown === undefined || representation.inspectionCallId === undefined))
    || (resource.origin === 'web' && (representation.inspectionCallId !== undefined || representation.coverage !== 'unknown'))) return false
  const mediaType = typeof resource.mediaType === 'string'
    ? resource.mediaType.split(';', 1)[0]?.trim().toLowerCase()
    : undefined
  return representation.derivation !== 'original' || mediaType === 'text/markdown'
}

function validCheck(value: unknown, sourceUrl: string, origin: string): value is RavenSourceCheck {
  const check = asObject(value)
  if (check === undefined || !isString(check.status)) return false
  if (check.status === 'unchecked') return exactKeys(check, ['status']) && Object.keys(check).length === 1
  if (!exactKeys(check, ['status', 'checkedAt', 'statusCode', 'resolvedUrl', 'detail'])) return false
  if (!isMember(check.status, CHECK_STATUSES) || !isTimestamp(check.checkedAt)) return false
  if (check.statusCode !== undefined && (!isInteger(check.statusCode, 100) || check.statusCode > 599)) return false
  if (check.resolvedUrl !== undefined && !validUrl(check.resolvedUrl)) return false
  if (check.detail !== undefined && !isString(check.detail)) return false
  if (check.status === 'reachable' && origin === 'web') {
    if (!isInteger(check.statusCode, 200)
      || check.statusCode >= 400
      || !validUrl(check.resolvedUrl)
      || !sameSourceIdentity(sourceUrl, check.resolvedUrl)) return false
  }
  if (origin !== 'web' && (check.statusCode !== undefined || check.resolvedUrl !== undefined)) return false
  if (check.status === 'failed' && origin === 'web'
    && (!isInteger(check.statusCode, 100) || !validUrl(check.resolvedUrl) || !isString(check.detail))) return false
  if (check.status === 'failed' && origin !== 'web' && !isString(check.detail)) return false
  if (check.status === 'unavailable' && !isString(check.detail)) return false
  return true
}

export function validateSources(rawSources: readonly unknown[]): {
  readonly sourceIds: Set<string>
  readonly sourceChecks: Map<string, RavenSourceCheck>
} | undefined {
  const sourceIds = new Set<string>()
  const sourceIdentities = new Set<string>()
  const sourceChecks = new Map<string, RavenSourceCheck>()
  for (const raw of rawSources) {
    const item = asObject(raw)
    if (item === undefined
      || !exactKeys(item, [
        'sourceId', 'url', 'resource', 'representation', 'inspectionSha256', 'title', 'locator', 'excerpt', 'role',
        'sourceFamily', 'asOf', 'inspectedAt', 'check',
      ])
      || !isString(item.sourceId)
      || !STABLE_ID_PATTERN.test(item.sourceId)
      || sourceIds.has(item.sourceId)
      || !isString(item.url)) return undefined

    const resource = asObject(item.resource)
    if (resource === undefined
      || !exactKeys(resource, ['origin', 'uri', 'mediaType', 'sourceName'])
      || !isMember(resource.origin, SOURCE_ORIGINS)
      || !validUri(resource.uri, resource.origin)
      || sourceIdentities.has(resource.uri)
      || item.url !== resource.uri
      || (resource.mediaType !== undefined && (!isString(resource.mediaType) || resource.mediaType !== resource.mediaType.trim() || resource.mediaType.length > RAVEN_LIMITS.sourceMediaTypeChars))
      || (resource.sourceName !== undefined && (!isString(resource.sourceName) || resource.sourceName !== resource.sourceName.trim() || resource.sourceName.length > RAVEN_LIMITS.sourceNameChars))
      || ((resource.origin === 'llm-wiki' || resource.origin === 'mcp') && !isString(resource.sourceName))
      || ((resource.origin === 'web' || resource.origin === 'local') && resource.sourceName !== undefined)
      || (resource.origin === 'mcp' && new URL(resource.uri).hostname !== resource.sourceName)
      || (resource.origin === 'llm-wiki' && new URL(resource.uri).protocol === 'llm-wiki:'
        && new URL(resource.uri).hostname !== resource.sourceName)) return undefined

    if (!validRepresentation(item.representation, item.resource)
      || (item.inspectionSha256 !== undefined && (!isString(item.inspectionSha256) || !SHA256_PATTERN.test(item.inspectionSha256)))
      || (resource.origin === 'web' && item.inspectionSha256 !== undefined)
      || (resource.origin !== 'web'
        && asObject(item.check)?.status === 'reachable'
        && item.inspectionSha256 === undefined)
      || !isString(item.title)
      || item.title.length > RAVEN_LIMITS.sourceTitleChars
      || !isString(item.locator)
      || item.locator.length > RAVEN_LIMITS.sourceLocatorChars
      || !isString(item.excerpt)
      || item.excerpt.length > RAVEN_LIMITS.sourceExcerptChars
      || !isMember(item.role, SOURCE_ROLES)
      || (item.sourceFamily !== undefined
        && (!isString(item.sourceFamily) || item.sourceFamily.length > RAVEN_LIMITS.sourceFamilyChars))
      || (item.asOf !== undefined
        && (!isString(item.asOf) || item.asOf.length > RAVEN_LIMITS.sourceAsOfChars))
      || !isTimestamp(item.inspectedAt)
      || !validCheck(item.check, item.url, resource.origin)) return undefined

    if (item.inspectionSha256 !== undefined) {
      if (item.representation === null
        || item.inspectionSha256 !== sourceInspectionSha256(
          item.resource as unknown as RavenSourceResource,
          item.representation as unknown as RavenSourceRepresentation,
        )) return undefined
    }
    sourceIds.add(item.sourceId)
    sourceIdentities.add(resource.uri)
    sourceChecks.set(item.sourceId, item.check)
  }
  return { sourceIds, sourceChecks }
}

export function validateClaimsAndInsights(
  rawClaims: readonly unknown[],
  rawInsights: readonly unknown[],
  rawSyntheses: readonly unknown[],
  sourceIds: ReadonlySet<string>,
  sourceChecks: ReadonlyMap<string, RavenSourceCheck>,
): {
  readonly claimIds: Set<string>
  readonly insightById: Map<string, RavenInsightCandidate>
  readonly repairedClaims: Record<string, unknown>[]
  readonly repairedAnyClaim: boolean
} | undefined {
  let repairedClaims: Record<string, unknown>[] = []
  let repairedAnyClaim = false
  const claimIds = new Set<string>()
  for (const raw of rawClaims) {
    const item = asObject(raw)
    if (item === undefined
      || !exactKeys(item, [
        'claimId', 'text', 'kind', 'importance', 'disposition', 'deferredFrom', 'sourceIds',
        'legacySourceIds', 'insightId', 'derivedFromClaimIds', 'assumptions', 'contradicts',
      ])
      || !isString(item.claimId)
      || !STABLE_ID_PATTERN.test(item.claimId)
      || claimIds.has(item.claimId)
      || !isString(item.text)
      || item.text.length > RAVEN_LIMITS.claimTextChars
      || !isMember(item.kind, CLAIM_KINDS)
      || !isMember(item.importance, CLAIM_IMPORTANCE)
      || !isMember(item.disposition, CLAIM_DISPOSITIONS)
      || (item.deferredFrom !== undefined
        && (item.disposition !== 'deferred'
          || !isMember(item.deferredFrom, ['supported', 'qualified'] as const)))
      || !uniqueStrings(item.sourceIds, id => STABLE_ID_PATTERN.test(id) && sourceIds.has(id))
      || (item.legacySourceIds !== undefined
        && (item.kind !== 'analysis'
          || item.sourceIds.length > 0
          || item.insightId !== undefined
          || item.derivedFromClaimIds !== undefined
          || item.assumptions !== undefined
          || !uniqueStrings(item.legacySourceIds, id => STABLE_ID_PATTERN.test(id) && sourceIds.has(id))
          || item.legacySourceIds.length === 0
          || item.legacySourceIds.length > RAVEN_LIMITS.sources))
      || (item.insightId !== undefined && (!isString(item.insightId) || !STABLE_ID_PATTERN.test(item.insightId)))
      || (item.derivedFromClaimIds !== undefined
        && (!uniqueStrings(item.derivedFromClaimIds, id => STABLE_ID_PATTERN.test(id) && id !== item.claimId)
          || item.derivedFromClaimIds.length > RAVEN_LIMITS.claims))
      || (item.assumptions !== undefined
        && (!uniqueStrings(item.assumptions, assumption => assumption.length <= RAVEN_LIMITS.insightAssumptionChars)
          || item.assumptions.length > RAVEN_LIMITS.insightAssumptions))
      || (item.kind === 'external'
        && (item.insightId !== undefined || item.derivedFromClaimIds !== undefined || item.assumptions !== undefined))
      || (item.kind === 'analysis' && item.sourceIds.length > 0)
      || (item.contradicts !== undefined
        && (!uniqueStrings(item.contradicts, id => STABLE_ID_PATTERN.test(id) && id !== item.claimId)
          || item.contradicts.length > RAVEN_LIMITS.claims))) return undefined
    const unsupportable = item.kind === 'external'
      && (item.disposition === 'supported' || item.disposition === 'qualified')
      && (item.sourceIds.length === 0
        || !item.sourceIds.some(sourceId => sourceChecks.get(sourceId)?.status === 'reachable'))
    if (unsupportable) {
      repairedAnyClaim = true
      repairedClaims.push({ ...item, disposition: 'deferred', deferredFrom: item.disposition })
    } else if (item.kind === 'external' && item.disposition === 'deferred'
      && item.deferredFrom !== undefined
      && item.sourceIds.some(sourceId => sourceChecks.get(sourceId)?.status === 'reachable')) {
      repairedAnyClaim = true
      const { deferredFrom, ...restored } = item
      repairedClaims.push({ ...restored, disposition: deferredFrom })
    } else {
      repairedClaims.push(item)
    }
    claimIds.add(item.claimId)
  }
  const analysisPropagation = propagateAnalysisPremiseDispositions(
    repairedClaims as unknown as RavenClaimRecord[],
  )
  repairedClaims = analysisPropagation.claims as unknown as Record<string, unknown>[]
  repairedAnyClaim ||= analysisPropagation.changed
  const repairedClaimById = new Map(repairedClaims.map(item => [item.claimId as string, item]))
  for (const raw of rawClaims) {
    const item = asObject(raw)
    if (item === undefined) return undefined
    const contradicts = item.contradicts
    if (Array.isArray(contradicts)
      && contradicts.some(other => typeof other !== 'string' || !claimIds.has(other))) return undefined
    const derivedFrom = item.derivedFromClaimIds
    if (Array.isArray(derivedFrom)
      && derivedFrom.some(other => typeof other !== 'string' || !claimIds.has(other))) return undefined
  }

  const insightById = new Map<string, RavenInsightCandidate>()
  for (const raw of rawInsights) {
    const item = asObject(raw)
    if (item === undefined
      || !exactKeys(item, [
        'insightId', 'text', 'kind', 'pattern', 'claimIds', 'assumptions', 'rationale',
        'wouldChangeMind', 'confidence', 'competesWith', 'createdAt',
      ])
      || !isString(item.insightId)
      || !STABLE_ID_PATTERN.test(item.insightId)
      || insightById.has(item.insightId)
      || !isString(item.text)
      || item.text.length > RAVEN_LIMITS.insightTextChars
      || !isMember(item.kind, INSIGHT_KINDS)
      || !isMember(item.pattern, INSIGHT_PATTERNS)
      || !uniqueStrings(item.claimIds, id => STABLE_ID_PATTERN.test(id) && claimIds.has(id))
      || item.claimIds.length === 0
      || item.claimIds.length > RAVEN_LIMITS.claims
      || !uniqueStrings(item.assumptions, assumption => assumption.length <= RAVEN_LIMITS.insightAssumptionChars)
      || item.assumptions.length > RAVEN_LIMITS.insightAssumptions
      || !isString(item.rationale)
      || item.rationale.length > RAVEN_LIMITS.insightRationaleChars
      || !isString(item.wouldChangeMind)
      || item.wouldChangeMind.length > RAVEN_LIMITS.insightWouldChangeMindChars
      || !isMember(item.confidence, INSIGHT_CONFIDENCE)
      || (item.competesWith !== undefined
        && (!uniqueStrings(item.competesWith, id => STABLE_ID_PATTERN.test(id) && id !== item.insightId)
          || item.competesWith.length > RAVEN_LIMITS.insightCandidates))
      || !isTimestamp(item.createdAt)) return undefined
    const insight = item as unknown as RavenInsightCandidate
    insightById.set(insight.insightId, insight)
  }
  for (const insight of insightById.values()) {
    if ((insight.competesWith ?? []).some(other => !insightById.has(other))) return undefined
  }
  for (const claim of repairedClaims) {
    if (claim.kind !== 'analysis' || claim.insightId === undefined) continue
    const insight = insightById.get(claim.insightId as string)
    if (insight === undefined
      || claim.text !== insight.text
      || !sameStrings(claim.derivedFromClaimIds ?? [], insight.claimIds)
      || !sameStrings(claim.assumptions ?? [], insight.assumptions)) return undefined
    if ((claim.disposition === 'supported' || claim.disposition === 'qualified')
      && insight.claimIds.some((claimId) => {
        const premise = repairedClaimById.get(claimId)
        return premise === undefined
          || (premise.disposition !== 'supported' && premise.disposition !== 'qualified')
      })) return undefined
  }

  if (analysisLineageCycle(repairedClaims as unknown as RavenClaimRecord[]) !== undefined) return undefined

  let previousSynthesisOrdinal = 0
  for (const raw of rawSyntheses) {
    const item = asObject(raw)
    if (item === undefined
      || !exactKeys(item, [
        'ordinal', 'scope', 'purpose', 'claimIds', 'insightIds', 'summaryDebt',
        'summaryDebtDetail', 'createdAt',
      ])
      || !isInteger(item.ordinal, previousSynthesisOrdinal + 1)
      || !isString(item.scope)
      || item.scope.length > RAVEN_LIMITS.synthesisScopeChars
      || !isMember(item.purpose, SYNTHESIS_PURPOSES)
      || !uniqueStrings(item.claimIds, id => STABLE_ID_PATTERN.test(id) && claimIds.has(id))
      || item.claimIds.length === 0
      || item.claimIds.length > RAVEN_LIMITS.claims
      || !uniqueStrings(item.insightIds, id => STABLE_ID_PATTERN.test(id) && insightById.has(id))
      || item.insightIds.length > RAVEN_LIMITS.insightCandidates
      || !isMember(item.summaryDebt, SUMMARY_DEBT_LEVELS)
      || !isString(item.summaryDebtDetail)
      || item.summaryDebtDetail.length > RAVEN_LIMITS.insightRationaleChars
      || !isTimestamp(item.createdAt)) return undefined
    const scoped = new Set(item.claimIds)
    if (item.insightIds.some((insightId) => {
      const insight = insightById.get(insightId)
      return insight === undefined || insight.claimIds.some(claimId => !scoped.has(claimId))
    })) return undefined
    previousSynthesisOrdinal = item.ordinal
  }

  return { claimIds, insightById, repairedClaims, repairedAnyClaim }
}

function validStructureTextList(value: unknown, allowEmpty = false): value is string[] {
  return Array.isArray(value)
    && value.length <= RAVEN_LIMITS.skeletonItems
    && (allowEmpty || value.length > 0)
    && uniqueStrings(value, item => item.length <= RAVEN_LIMITS.skeletonTextChars)
}

function validStructureIds(value: unknown, known: Pick<ReadonlySet<string>, 'has'>): value is string[] {
  return Array.isArray(value)
    && value.length <= RAVEN_LIMITS.skeletonItems
    && uniqueStrings(value, id => STABLE_ID_PATTERN.test(id) && known.has(id))
}

function validArgumentSkeleton(
  value: unknown,
  claimIds: Pick<ReadonlySet<string>, 'has'>,
  insightIds: Pick<ReadonlySet<string>, 'has'>,
): boolean {
  const skeleton = asObject(value)
  if (skeleton === undefined
    || !exactKeys(skeleton, [
      'frame', 'thesis', 'centralQuestion', 'reasoningFlow', 'sections',
      'unresolvedWeaknesses', 'readerTakeaway',
    ])
    || !isString(skeleton.frame)
    || skeleton.frame.length > RAVEN_LIMITS.skeletonTextChars
    || !isString(skeleton.thesis)
    || skeleton.thesis.length > RAVEN_LIMITS.skeletonTextChars
    || !isString(skeleton.centralQuestion)
    || skeleton.centralQuestion.length > RAVEN_LIMITS.skeletonTextChars
    || !validStructureTextList(skeleton.reasoningFlow)
    || !Array.isArray(skeleton.sections)
    || skeleton.sections.length === 0
    || skeleton.sections.length > RAVEN_LIMITS.skeletonSections
    || !validStructureTextList(skeleton.unresolvedWeaknesses, true)
    || !isString(skeleton.readerTakeaway)
    || skeleton.readerTakeaway.length > RAVEN_LIMITS.skeletonTextChars) return false
  const sectionIds = new Set<string>()
  let hasReasoningLink = false
  for (const raw of skeleton.sections) {
    const section = asObject(raw)
    if (section === undefined
      || !exactKeys(section, [
        'sectionId', 'title', 'purpose', 'claimIds', 'insightIds', 'evidenceNeeds', 'counterarguments',
      ])
      || !isString(section.sectionId)
      || !STABLE_ID_PATTERN.test(section.sectionId)
      || sectionIds.has(section.sectionId)
      || !isString(section.title)
      || section.title.length > RAVEN_LIMITS.skeletonTextChars
      || !isString(section.purpose)
      || section.purpose.length > RAVEN_LIMITS.skeletonTextChars
      || !validStructureIds(section.claimIds, claimIds)
      || !validStructureIds(section.insightIds, insightIds)
      || !validStructureTextList(section.evidenceNeeds, true)
      || !Array.isArray(section.counterarguments)
      || section.counterarguments.length > RAVEN_LIMITS.skeletonItems) return false
    sectionIds.add(section.sectionId)
    hasReasoningLink ||= section.claimIds.length > 0 || section.insightIds.length > 0
    for (const rawCounter of section.counterarguments) {
      const counter = asObject(rawCounter)
      if (counter === undefined
        || !exactKeys(counter, ['text', 'claimIds', 'insightIds'])
        || !isString(counter.text)
        || counter.text.length > RAVEN_LIMITS.skeletonTextChars
        || !validStructureIds(counter.claimIds, claimIds)
        || !validStructureIds(counter.insightIds, insightIds)) return false
      hasReasoningLink ||= counter.claimIds.length > 0 || counter.insightIds.length > 0
    }
  }
  return hasReasoningLink
}

export function validateStructure(
  state: Record<string, unknown>,
  claimIds: ReadonlySet<string>,
  insightById: ReadonlyMap<string, RavenInsightCandidate>,
): boolean {
  const structureRounds = state.structureRounds as readonly unknown[]
  const steeringRevision = state.steeringRevision as number
  const revision = state.revision as number
  const structureMode = state.structureMode as typeof STRUCTURE_MODES[number]

  let previousStructureOrdinal = 0
  let latestStructureCandidates = new Map<string, Record<string, unknown>>()
  let latestStructureSteeringRevision: number | undefined
  for (const raw of structureRounds) {
    const item = asObject(raw)
    if (item === undefined
      || !exactKeys(item, [
        'ordinal', 'steeringRevision', 'candidates', 'battle', 'recommendation', 'createdAt',
      ])
      || !isInteger(item.ordinal, previousStructureOrdinal + 1)
      || !isInteger(item.steeringRevision)
      || item.steeringRevision > steeringRevision
      || !Array.isArray(item.candidates)
      || item.candidates.length < 2
      || item.candidates.length > RAVEN_LIMITS.skeletonCandidates
      || !Array.isArray(item.battle)
      || item.battle.length !== item.candidates.length
      || !isTimestamp(item.createdAt)) return false
    const candidates = new Map<string, Record<string, unknown>>()
    const frames = new Set<string>()
    const theses = new Set<string>()
    for (const rawCandidate of item.candidates) {
      const candidate = asObject(rawCandidate)
      const skeleton = asObject(candidate?.skeleton)
      if (candidate === undefined
        || skeleton === undefined
        || !exactKeys(candidate, ['candidateId', 'label', 'skeleton'])
        || !isString(candidate.candidateId)
        || !STABLE_ID_PATTERN.test(candidate.candidateId)
        || candidates.has(candidate.candidateId)
        || !isString(candidate.label)
        || candidate.label.length > RAVEN_LIMITS.skeletonTextChars
        || !validArgumentSkeleton(candidate.skeleton, claimIds, insightById)) return false
      const frame = semanticTextFold(skeleton.frame as string)
      const thesis = semanticTextFold(skeleton.thesis as string)
      if (frames.has(frame) || theses.has(thesis)) return false
      frames.add(frame)
      theses.add(thesis)
      candidates.set(candidate.candidateId, candidate)
    }
    const candidateList = [...candidates.values()]
    for (const [index, candidate] of candidateList.entries()) {
      for (const other of candidateList.slice(index + 1)) {
        if (semanticTextSimilarity(
          skeletonSemanticText(candidate.skeleton as unknown as RavenArgumentSkeleton),
          skeletonSemanticText(other.skeleton as unknown as RavenArgumentSkeleton),
        ) >= 0.85) return false
      }
    }
    const battled = new Set<string>()
    for (const rawBattle of item.battle) {
      const entry = asObject(rawBattle)
      if (entry === undefined
        || !exactKeys(entry, [
          'candidateId', 'explainsBetter', 'failsToExplain', 'conventionalWisdom', 'evidenceRequired',
          'assumptions', 'nonObviousInsights', 'mergeableElements',
        ])
        || !isString(entry.candidateId)
        || !candidates.has(entry.candidateId)
        || battled.has(entry.candidateId)
        || !validStructureTextList(entry.explainsBetter)
        || !validStructureTextList(entry.failsToExplain)
        || !validStructureTextList(entry.conventionalWisdom)
        || !validStructureTextList(entry.evidenceRequired)
        || !validStructureTextList(entry.assumptions)
        || !validStructureTextList(entry.nonObviousInsights)
        || !validStructureTextList(entry.mergeableElements)) return false
      battled.add(entry.candidateId)
    }
    const recommendation = asObject(item.recommendation)
    if (recommendation === undefined
      || !exactKeys(recommendation, ['kind', 'candidateIds', 'rationale'])
      || !isMember(recommendation.kind, SKELETON_RECOMMENDATION_KINDS)
      || !Array.isArray(recommendation.candidateIds)
      || recommendation.candidateIds.length === 0
      || recommendation.candidateIds.length > RAVEN_LIMITS.skeletonCandidates
      || !uniqueStrings(recommendation.candidateIds, id => STABLE_ID_PATTERN.test(id) && candidates.has(id))
      || (recommendation.kind === 'candidate' && recommendation.candidateIds.length !== 1)
      || !isString(recommendation.rationale)
      || recommendation.rationale.length > RAVEN_LIMITS.skeletonTextChars) return false
    previousStructureOrdinal = item.ordinal
    latestStructureCandidates = candidates
    latestStructureSteeringRevision = item.steeringRevision
  }

  if (state.selectedSkeleton !== null) {
    const selected = asObject(state.selectedSkeleton)
    if (selected === undefined
      || structureMode === 'skip'
      || latestStructureCandidates.size === 0
      || latestStructureSteeringRevision !== steeringRevision
      || !exactKeys(selected, [
        'kind', 'chosenBy', 'candidateIds', 'skeleton', 'rationale', 'selectedAtRevision',
        'steeringRevision', 'selectedAt',
      ])
      || !isMember(selected.kind, SKELETON_RECOMMENDATION_KINDS)
      || !isMember(selected.chosenBy, SKELETON_SELECTION_ACTORS)
      || (structureMode === 'collaborative' && selected.chosenBy !== 'user')
      || (structureMode === 'autonomous' && selected.chosenBy !== 'raven')
      || !Array.isArray(selected.candidateIds)
      || selected.candidateIds.length === 0
      || selected.candidateIds.length > RAVEN_LIMITS.skeletonCandidates
      || !uniqueStrings(selected.candidateIds, id => STABLE_ID_PATTERN.test(id) && latestStructureCandidates.has(id))
      || (selected.kind === 'candidate' && selected.candidateIds.length !== 1)
      || !validArgumentSkeleton(selected.skeleton, claimIds, insightById)
      || !isString(selected.rationale)
      || selected.rationale.length > RAVEN_LIMITS.skeletonTextChars
      || !isInteger(selected.selectedAtRevision, 1)
      || selected.selectedAtRevision > revision
      || selected.steeringRevision !== steeringRevision
      || !isTimestamp(selected.selectedAt)) return false
    if (selected.kind === 'candidate') {
      const candidate = latestStructureCandidates.get((selected.candidateIds as string[])[0] as string)
      if (candidate === undefined || JSON.stringify(candidate.skeleton) !== JSON.stringify(selected.skeleton)) return false
    }
  }

  return true
}

function validDraftRoute(value: unknown): value is { readonly provider: string; readonly model: string } {
  const route = asObject(value)
  return route !== undefined
    && exactKeys(route, ['provider', 'model'])
    && isString(route.provider)
    && isString(route.model)
}

export function validateDrafts(state: Record<string, unknown>): boolean {
  const steeringRevision = state.steeringRevision as number
  const revision = state.revision as number

  if (state.drafts !== undefined) {
    if (!Array.isArray(state.drafts) || state.drafts.length > RAVEN_LIMITS.draftRounds) return false
    let previousOrdinal = 0
    for (const raw of state.drafts) {
      const item = asObject(raw)
      if (item === undefined
        || !exactKeys(item, [
          'ordinal', 'instruction', 'requestedAt', 'routes', 'steeringRevision',
          'selectedStructureRevision', 'sectionId', 'path', 'recommendation',
          'comparisonRoute', 'synthesisRoute', 'synthesizedFromRoutes',
        ])
        || !isInteger(item.ordinal, previousOrdinal + 1)
        || !isString(item.instruction)
        || item.instruction.length > RAVEN_LIMITS.draftInstructionChars
        || !isTimestamp(item.requestedAt)
        || !Array.isArray(item.routes)
        || item.routes.length > RAVEN_LIMITS.draftRoutes) return false
      previousOrdinal = item.ordinal
      const routeKeys = new Set<string>()
      const draftedRouteKeys = new Set<string>()
      for (const rawRoute of item.routes) {
        const route = asObject(rawRoute)
        if (route === undefined
          || !exactKeys(route, ['provider', 'model', 'status', 'chars'])
          || !isString(route.provider)
          || !isString(route.model)
          || !isMember(route.status, DRAFT_STATUSES)
          || !isInteger(route.chars)
          || route.chars > RAVEN_LIMITS.draftVariantChars) return false
        const key = `${route.provider}\n${route.model}`
        if (routeKeys.has(key)
          || (route.status === 'drafted' && route.chars === 0)
          || (route.status === 'failed' && route.chars !== 0)) return false
        routeKeys.add(key)
        if (route.status === 'drafted') draftedRouteKeys.add(key)
      }
      const modernFields = [
        item.steeringRevision, item.selectedStructureRevision, item.sectionId, item.recommendation,
        item.comparisonRoute, item.synthesisRoute, item.synthesizedFromRoutes,
      ]
      if (item.path === undefined) {
        if (modernFields.some(value => value !== undefined)) return false
        continue
      }
      if (!isMember(item.path, DRAFT_PATHS)
        || !isInteger(item.steeringRevision)
        || item.steeringRevision > steeringRevision
        || (item.sectionId !== undefined && (!isString(item.sectionId) || !STABLE_ID_PATTERN.test(item.sectionId)))
        || (item.selectedStructureRevision !== undefined
          && (!isInteger(item.selectedStructureRevision, 1) || item.selectedStructureRevision > revision))
        || ((item.sectionId === undefined) !== (item.selectedStructureRevision === undefined))) return false
      if ((item.path === 'main-agent' && draftedRouteKeys.size !== 0)
        || (item.path === 'single-model' && draftedRouteKeys.size !== 1)
        || (item.path === 'multi-model' && draftedRouteKeys.size < 2)) return false

      const comparisonRoute = item.comparisonRoute
      if ((item.recommendation === undefined) !== (comparisonRoute === undefined)) return false
      if (comparisonRoute !== undefined) {
        if (!isMember(item.recommendation, DRAFT_RECOMMENDATIONS) || !validDraftRoute(comparisonRoute)) return false
        if (!draftedRouteKeys.has(`${comparisonRoute.provider}\n${comparisonRoute.model}`)) return false
      }

      const synthesisRoute = item.synthesisRoute
      const synthesized = item.synthesizedFromRoutes
      if ((synthesisRoute === undefined) !== (synthesized === undefined)) return false
      if (synthesisRoute !== undefined) {
        if (item.recommendation !== 'proceed'
          || !validDraftRoute(synthesisRoute)
          || !Array.isArray(synthesized)
          || synthesized.length < 2
          || synthesized.length > RAVEN_LIMITS.draftRoutes) return false
        const synthesizedKeys = new Set<string>()
        for (const route of synthesized) {
          if (!validDraftRoute(route)) return false
          const key = `${route.provider}\n${route.model}`
          if (synthesizedKeys.has(key) || !draftedRouteKeys.has(key)) return false
          synthesizedKeys.add(key)
        }
        if (!draftedRouteKeys.has(`${synthesisRoute.provider}\n${synthesisRoute.model}`)) return false
      }
    }
  }

  if (state.draftRecovery !== null) {
    const recovery = asObject(state.draftRecovery)
    if (recovery === undefined
      || !exactKeys(recovery, [
        'draftOrdinal', 'recommendation', 'sectionId', 'requiredAtRevision', 'recoveredAtRevision',
      ])
      || !isInteger(recovery.draftOrdinal, 1)
      || !isMember(recovery.recommendation, DRAFT_RECOMMENDATIONS)
      || recovery.recommendation === 'proceed'
      || (recovery.sectionId !== undefined && (!isString(recovery.sectionId) || !STABLE_ID_PATTERN.test(recovery.sectionId)))
      || !isInteger(recovery.requiredAtRevision, 1)
      || recovery.requiredAtRevision > revision
      || (recovery.recoveredAtRevision !== undefined
        && (!isInteger(recovery.recoveredAtRevision, recovery.requiredAtRevision)
          || recovery.recoveredAtRevision > revision))) return false
    const sourceRound = Array.isArray(state.drafts)
      ? state.drafts.map(asObject).find(round => round?.ordinal === recovery.draftOrdinal)
      : undefined
    if (sourceRound === undefined
      || sourceRound.recommendation !== recovery.recommendation
      || sourceRound.sectionId !== recovery.sectionId) return false
  }

  return true
}
