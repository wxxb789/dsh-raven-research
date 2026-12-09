import { Buffer } from 'node:buffer'

import {
  appendBoundedSynthesisRound,
  assessSummaryDebt,
  outstandingSummaryDebt,
  semanticTextFold,
  semanticTextSimilarity,
  skeletonSemanticText,
} from './analysis.js'
import {
  INSIGHT_CONFIDENCE,
  INSIGHT_KINDS,
  INSIGHT_PATTERNS,
  RAVEN_LIMITS,
  SKELETON_RECOMMENDATION_KINDS,
  SKELETON_SELECTION_ACTORS,
  SYNTHESIS_PURPOSES,
  type InsightConfidence,
  type InsightKind,
  type InsightPattern,
  type RavenArgumentSkeleton,
  type RavenClaimRecord,
  type RavenDispatchResult,
  RavenError,
  type RavenInsightCandidate,
  type RavenSelectedSkeleton,
  type RavenSkeletonBattleEntry,
  type RavenSkeletonCandidate,
  type RavenSkeletonCounterargument,
  type RavenSkeletonRecommendation,
  type RavenSkeletonSection,
  type RavenStructureRound,
  type RavenSynthesisRound,
  type RavenTaskState,
  RavenTypeError,
  type SkeletonRecommendationKind,
  type SkeletonSelectionActor,
  type SynthesisPurpose,
} from './domain.js'
import {
  assertOnlyKeys,
  boundedText,
  member,
  optionalArray,
  record,
  requiredArray,
  stableId,
} from './engine-input.js'

function parseInsightCandidates(
  value: unknown,
  existing: readonly RavenInsightCandidate[],
  knownClaims: ReadonlyMap<string, RavenClaimRecord>,
  roundClaimIds: ReadonlySet<string>,
  createdAt: string,
): { readonly all: RavenInsightCandidate[]; readonly round: RavenInsightCandidate[] } {
  const byId = new Map(existing.map(insight => [insight.insightId, insight]))
  const round: RavenInsightCandidate[] = []
  const roundIds = new Set<string>()
  for (const raw of requiredArray(value, 'insights')) {
    const input = record(raw, 'insight')
    assertOnlyKeys(input, [
      'insightId', 'text', 'kind', 'pattern', 'claimIds', 'assumptions', 'rationale',
      'wouldChangeMind', 'confidence', 'competesWith',
    ], 'insight')
    const insightId = stableId(input.insightId, 'insight.insightId')
    if (roundIds.has(insightId)) {
      throw new RavenError('evidence-conflict', `synthesis round contains duplicate Insight Candidate ${insightId}`)
    }
    roundIds.add(insightId)
    const claimIds = requiredArray(input.claimIds, 'insight.claimIds')
      .map(claimId => stableId(claimId, 'insight.claimIds[]'))
    if (claimIds.length === 0) {
      throw new RavenTypeError('invalid-value', `Insight Candidate ${insightId} must name at least one premise Claim`)
    }
    if (claimIds.length > RAVEN_LIMITS.claims) {
      throw new RavenError('limit-exceeded', `insight.claimIds may name at most ${RAVEN_LIMITS.claims} Claim IDs`)
    }
    if (new Set(claimIds).size !== claimIds.length) {
      throw new RavenError('evidence-conflict', `Insight Candidate ${insightId} contains duplicate premise Claim IDs`)
    }
    for (const claimId of claimIds) {
      if (!knownClaims.has(claimId)) {
        throw new RavenError('evidence-conflict', `Insight Candidate ${insightId} references unknown Claim ${claimId}`)
      }
      if (!roundClaimIds.has(claimId)) {
        throw new RavenError('evidence-conflict', `Insight Candidate ${insightId} uses Claim ${claimId} outside this synthesis scope`)
      }
    }
    const assumptions = requiredArray(input.assumptions, 'insight.assumptions')
      .map((assumption, index) => boundedText(
        assumption,
        `insight.assumptions[${index}]`,
        RAVEN_LIMITS.insightAssumptionChars,
      ))
    if (assumptions.length > RAVEN_LIMITS.insightAssumptions) {
      throw new RavenError(
        'limit-exceeded',
        `insight.assumptions may contain at most ${RAVEN_LIMITS.insightAssumptions} assumptions`,
      )
    }
    if (new Set(assumptions).size !== assumptions.length) {
      throw new RavenError('evidence-conflict', `Insight Candidate ${insightId} contains duplicate assumptions`)
    }
    const competesWith = optionalArray(input.competesWith, 'insight.competesWith')
      .map(other => stableId(other, 'insight.competesWith[]'))
    if (competesWith.length > RAVEN_LIMITS.insightCandidates) {
      throw new RavenError(
        'limit-exceeded',
        `insight.competesWith may name at most ${RAVEN_LIMITS.insightCandidates} Insight IDs`,
      )
    }
    if (new Set(competesWith).size !== competesWith.length) {
      throw new RavenError('evidence-conflict', `Insight Candidate ${insightId} contains duplicate competing links`)
    }
    if (competesWith.includes(insightId)) {
      throw new RavenError('evidence-conflict', `Insight Candidate ${insightId} cannot compete with itself`)
    }
    const candidate: RavenInsightCandidate = {
      insightId,
      text: boundedText(input.text, 'insight.text', RAVEN_LIMITS.insightTextChars),
      kind: member<InsightKind>(input.kind, INSIGHT_KINDS, 'insight.kind'),
      pattern: member<InsightPattern>(input.pattern, INSIGHT_PATTERNS, 'insight.pattern'),
      claimIds,
      assumptions,
      rationale: boundedText(input.rationale, 'insight.rationale', RAVEN_LIMITS.insightRationaleChars),
      wouldChangeMind: boundedText(
        input.wouldChangeMind,
        'insight.wouldChangeMind',
        RAVEN_LIMITS.insightWouldChangeMindChars,
      ),
      confidence: member<InsightConfidence>(input.confidence, INSIGHT_CONFIDENCE, 'insight.confidence'),
      ...(competesWith.length === 0 ? {} : { competesWith }),
      createdAt,
    }
    const current = byId.get(insightId)
    if (current !== undefined) {
      const { createdAt: _createdAt, ...currentContent } = current
      const { createdAt: _nextCreatedAt, ...nextContent } = candidate
      if (JSON.stringify(currentContent) !== JSON.stringify(nextContent)) {
        throw new RavenError('evidence-conflict', `Insight Candidate ID ${insightId} cannot be reused for different reasoning`)
      }
      round.push(current)
    } else {
      byId.set(insightId, candidate)
      round.push(candidate)
    }
  }
  for (const insight of byId.values()) {
    for (const other of insight.competesWith ?? []) {
      if (!byId.has(other)) {
        throw new RavenError('evidence-conflict', `Insight Candidate ${insight.insightId} competes with unknown Insight Candidate ${other}`)
      }
    }
  }
  if (byId.size > RAVEN_LIMITS.insightCandidates) {
    throw new RavenError(
      'limit-exceeded',
      `Raven Task may retain at most ${RAVEN_LIMITS.insightCandidates} Insight Candidates`,
    )
  }
  return { all: [...byId.values()], round }
}

function structureTextList(
  value: unknown,
  label: string,
  options: { readonly empty?: boolean } = {},
): string[] {
  const items = requiredArray(value, label)
  if (items.length > RAVEN_LIMITS.skeletonItems) {
    throw new RavenTypeError('limit-exceeded', `${label} may contain at most ${RAVEN_LIMITS.skeletonItems} items`)
  }
  if (options.empty !== true && items.length === 0) {
    throw new RavenTypeError('invalid-value', `${label} must contain at least one item`)
  }
  const parsed = items.map((item, index) => boundedText(
    item,
    `${label}[${index}]`,
    RAVEN_LIMITS.skeletonTextChars,
  ))
  if (new Set(parsed).size !== parsed.length) {
    throw new RavenError('evidence-conflict', `${label} must not contain duplicates`)
  }
  return parsed
}

function linkedStructureIds(
  value: unknown,
  label: string,
  known: Pick<ReadonlySet<string>, 'has'>,
): string[] {
  const raw = requiredArray(value, label)
  if (raw.length > RAVEN_LIMITS.skeletonItems) {
    throw new RavenTypeError('limit-exceeded', `${label} may contain at most ${RAVEN_LIMITS.skeletonItems} IDs`)
  }
  const ids = raw.map((item, index) => stableId(item, `${label}[${index}]`))
  if (new Set(ids).size !== ids.length) {
    throw new RavenError('evidence-conflict', `${label} must not contain duplicate IDs`)
  }
  for (const id of ids) {
    if (!known.has(id)) throw new RavenError('evidence-conflict', `${label} references unknown ID ${id}`)
  }
  return ids
}

function parseSkeletonCounterargument(
  value: unknown,
  label: string,
  claimIds: ReadonlySet<string>,
  insightIds: ReadonlySet<string>,
): RavenSkeletonCounterargument {
  const input = record(value, label)
  assertOnlyKeys(input, ['text', 'claimIds', 'insightIds'], label)
  return {
    text: boundedText(input.text, `${label}.text`, RAVEN_LIMITS.skeletonTextChars),
    claimIds: linkedStructureIds(input.claimIds, `${label}.claimIds`, claimIds),
    insightIds: linkedStructureIds(input.insightIds, `${label}.insightIds`, insightIds),
  }
}

function parseArgumentSkeleton(
  value: unknown,
  label: string,
  claimIds: ReadonlySet<string>,
  insightIds: ReadonlySet<string>,
): RavenArgumentSkeleton {
  const input = record(value, label)
  assertOnlyKeys(input, [
    'frame', 'thesis', 'centralQuestion', 'reasoningFlow', 'sections',
    'unresolvedWeaknesses', 'readerTakeaway',
  ], label)
  const rawSections = requiredArray(input.sections, `${label}.sections`)
  if (rawSections.length === 0) {
    throw new RavenTypeError('invalid-value', `${label}.sections must contain at least one purposeful section`)
  }
  if (rawSections.length > RAVEN_LIMITS.skeletonSections) {
    throw new RavenTypeError(
      'limit-exceeded',
      `${label}.sections may contain at most ${RAVEN_LIMITS.skeletonSections} sections`,
    )
  }
  const sectionIds = new Set<string>()
  const sections: RavenSkeletonSection[] = rawSections.map((raw, index) => {
    const sectionLabel = `${label}.sections[${index}]`
    const section = record(raw, sectionLabel)
    assertOnlyKeys(section, [
      'sectionId', 'title', 'purpose', 'claimIds', 'insightIds', 'evidenceNeeds', 'counterarguments',
    ], sectionLabel)
    const sectionId = stableId(section.sectionId, `${sectionLabel}.sectionId`)
    if (sectionIds.has(sectionId)) {
      throw new RavenError('evidence-conflict', `${label} contains duplicate section ID ${sectionId}`)
    }
    sectionIds.add(sectionId)
    const rawCounters = requiredArray(section.counterarguments, `${sectionLabel}.counterarguments`)
    if (rawCounters.length > RAVEN_LIMITS.skeletonItems) {
      throw new RavenTypeError(
        'limit-exceeded',
        `${sectionLabel}.counterarguments may contain at most ${RAVEN_LIMITS.skeletonItems} items`,
      )
    }
    return {
      sectionId,
      title: boundedText(section.title, `${sectionLabel}.title`, RAVEN_LIMITS.skeletonTextChars),
      purpose: boundedText(section.purpose, `${sectionLabel}.purpose`, RAVEN_LIMITS.skeletonTextChars),
      claimIds: linkedStructureIds(section.claimIds, `${sectionLabel}.claimIds`, claimIds),
      insightIds: linkedStructureIds(section.insightIds, `${sectionLabel}.insightIds`, insightIds),
      evidenceNeeds: structureTextList(
        section.evidenceNeeds,
        `${sectionLabel}.evidenceNeeds`,
        { empty: true },
      ),
      counterarguments: rawCounters.map((counter, counterIndex) => parseSkeletonCounterargument(
        counter,
        `${sectionLabel}.counterarguments[${counterIndex}]`,
        claimIds,
        insightIds,
      )),
    }
  })
  const hasReasoningLink = sections.some(section => section.claimIds.length > 0
    || section.insightIds.length > 0
    || section.counterarguments.some(counter => counter.claimIds.length > 0 || counter.insightIds.length > 0))
  if (!hasReasoningLink) {
    throw new RavenError(
      'evidence-conflict',
      `${label} must retain at least one recorded Claim or Insight link; create a context Claim before structuring ungrounded writing`,
    )
  }
  return {
    frame: boundedText(input.frame, `${label}.frame`, RAVEN_LIMITS.skeletonTextChars),
    thesis: boundedText(input.thesis, `${label}.thesis`, RAVEN_LIMITS.skeletonTextChars),
    centralQuestion: boundedText(
      input.centralQuestion,
      `${label}.centralQuestion`,
      RAVEN_LIMITS.skeletonTextChars,
    ),
    reasoningFlow: structureTextList(input.reasoningFlow, `${label}.reasoningFlow`),
    sections,
    unresolvedWeaknesses: structureTextList(
      input.unresolvedWeaknesses,
      `${label}.unresolvedWeaknesses`,
      { empty: true },
    ),
    readerTakeaway: boundedText(
      input.readerTakeaway,
      `${label}.readerTakeaway`,
      RAVEN_LIMITS.skeletonTextChars,
    ),
  }
}

function parseSkeletonCandidates(
  value: unknown,
  claims: readonly RavenClaimRecord[],
  insights: readonly RavenInsightCandidate[],
): RavenSkeletonCandidate[] {
  const input = requiredArray(value, 'candidates')
  if (input.length < 2 || input.length > RAVEN_LIMITS.skeletonCandidates) {
    throw new RavenTypeError(
      'invalid-value',
      `candidates must contain 2-${RAVEN_LIMITS.skeletonCandidates} materially different argument architectures`,
    )
  }
  const knownClaims = new Set(claims.map(claim => claim.claimId))
  const knownInsights = new Set(insights.map(insight => insight.insightId))
  const ids = new Set<string>()
  const candidates = input.map((raw, index): RavenSkeletonCandidate => {
    const label = `candidates[${index}]`
    const item = record(raw, label)
    assertOnlyKeys(item, ['candidateId', 'label', 'skeleton'], label)
    const candidateId = stableId(item.candidateId, `${label}.candidateId`)
    if (ids.has(candidateId)) throw new RavenError('evidence-conflict', `duplicate Skeleton Candidate ID ${candidateId}`)
    ids.add(candidateId)
    return {
      candidateId,
      label: boundedText(item.label, `${label}.label`, RAVEN_LIMITS.skeletonTextChars),
      skeleton: parseArgumentSkeleton(item.skeleton, `${label}.skeleton`, knownClaims, knownInsights),
    }
  })
  const frames = candidates.map(candidate => semanticTextFold(candidate.skeleton.frame))
  if (new Set(frames).size !== frames.length) {
    throw new RavenError('evidence-conflict', 'Skeleton Candidates must use materially different frames, not renamed copies')
  }
  const theses = candidates.map(candidate => semanticTextFold(candidate.skeleton.thesis))
  if (new Set(theses).size !== theses.length) {
    throw new RavenError('evidence-conflict', 'Skeleton Candidates must make materially different theses, not cosmetic rearrangements')
  }
  for (const [index, candidate] of candidates.entries()) {
    for (const other of candidates.slice(index + 1)) {
      if (semanticTextSimilarity(
        skeletonSemanticText(candidate.skeleton),
        skeletonSemanticText(other.skeleton),
      ) >= 0.85) {
        throw new RavenError(
          'evidence-conflict',
          `Skeleton Candidates ${candidate.candidateId} and ${other.candidateId} are lexical near-duplicates; use genuinely different explanatory frames`,
        )
      }
    }
  }
  return candidates
}

function parseSkeletonBattle(
  value: unknown,
  candidateIds: ReadonlySet<string>,
): RavenSkeletonBattleEntry[] {
  const input = requiredArray(value, 'battle')
  if (input.length !== candidateIds.size) {
    throw new RavenTypeError('invalid-value', 'battle must critique every Skeleton Candidate exactly once')
  }
  const seen = new Set<string>()
  return input.map((raw, index): RavenSkeletonBattleEntry => {
    const label = `battle[${index}]`
    const item = record(raw, label)
    assertOnlyKeys(item, [
      'candidateId', 'explainsBetter', 'failsToExplain', 'conventionalWisdom', 'evidenceRequired',
      'assumptions', 'nonObviousInsights', 'mergeableElements',
    ], label)
    const candidateId = stableId(item.candidateId, `${label}.candidateId`)
    if (!candidateIds.has(candidateId)) {
      throw new RavenError('evidence-conflict', `${label} references unknown Skeleton Candidate ${candidateId}`)
    }
    if (seen.has(candidateId)) {
      throw new RavenError('evidence-conflict', `battle critiques Skeleton Candidate ${candidateId} more than once`)
    }
    seen.add(candidateId)
    return {
      candidateId,
      explainsBetter: structureTextList(item.explainsBetter, `${label}.explainsBetter`),
      failsToExplain: structureTextList(item.failsToExplain, `${label}.failsToExplain`),
      conventionalWisdom: structureTextList(item.conventionalWisdom, `${label}.conventionalWisdom`),
      evidenceRequired: structureTextList(item.evidenceRequired, `${label}.evidenceRequired`),
      assumptions: structureTextList(item.assumptions, `${label}.assumptions`),
      nonObviousInsights: structureTextList(item.nonObviousInsights, `${label}.nonObviousInsights`),
      mergeableElements: structureTextList(item.mergeableElements, `${label}.mergeableElements`),
    }
  })
}

function parseSkeletonRecommendation(
  value: unknown,
  candidateIds: Pick<ReadonlySet<string>, 'has'>,
  label = 'recommendation',
): RavenSkeletonRecommendation {
  const input = record(value, label)
  assertOnlyKeys(input, ['kind', 'candidateIds', 'rationale'], label)
  const kind = member<SkeletonRecommendationKind>(
    input.kind,
    SKELETON_RECOMMENDATION_KINDS,
    `${label}.kind`,
  )
  const rawIds = requiredArray(input.candidateIds, `${label}.candidateIds`)
  if (rawIds.length === 0 || rawIds.length > RAVEN_LIMITS.skeletonCandidates) {
    throw new RavenTypeError(
      'invalid-value',
      `${label}.candidateIds must name 1-${RAVEN_LIMITS.skeletonCandidates} candidates`,
    )
  }
  const ids = rawIds.map((id, index) => stableId(id, `${label}.candidateIds[${index}]`))
  if (new Set(ids).size !== ids.length) {
    throw new RavenError('evidence-conflict', `${label}.candidateIds must not contain duplicates`)
  }
  for (const id of ids) {
    if (!candidateIds.has(id)) throw new RavenError('evidence-conflict', `${label} references unknown Candidate ${id}`)
  }
  if (kind === 'candidate' && ids.length !== 1) {
    throw new RavenTypeError('invalid-value', `${label} kind=candidate must name exactly one candidateId`)
  }
  const rationale = boundedText(input.rationale, `${label}.rationale`, RAVEN_LIMITS.skeletonTextChars)
  return kind === 'candidate'
    ? { kind, candidateIds: [ids[0] as string], rationale }
    : { kind, candidateIds: ids, rationale }
}

export function selectedStructureIssue(state: RavenTaskState): string | undefined {
  if (state.structureMode === 'skip') return undefined
  if (state.selectedSkeleton === null) {
    return 'a selected argument architecture is required before drafting substantive prose; select one current candidate or a deliberate hybrid'
  }
  if (state.selectedSkeleton.steeringRevision !== state.steeringRevision) {
    return 'the selected argument architecture predates the latest Steering Revision; re-run Structure Studio before drafting'
  }
  return undefined
}

export function structureRecoveryIssues(state: RavenTaskState): string[] {
  if (state.structureMode === 'skip' || state.selectedSkeleton !== null) return []
  const latest = state.structureRounds.at(-1)
  if (latest === undefined) return ['Structure Studio has no current Skeleton Candidates; generate and battle them before drafting.']
  return latest.steeringRevision === state.steeringRevision
    ? []
    : ['The latest Structure Studio round predates the current Steering Revision; generate and battle new Skeleton Candidates.']
}

export function summaryDebtIssues(state: RavenTaskState): string[] {
  return outstandingSummaryDebt(state.syntheses)
    .map(round => `Outstanding ${round.summaryDebt} summary debt for ${round.scope}: ${round.summaryDebtDetail}`)
}

function assertCandidateSelectionHeadroom(
  state: RavenTaskState,
  round: RavenStructureRound,
  selectedAt: string,
): void {
  const maximum = RAVEN_LIMITS.stateBytes - RAVEN_LIMITS.stateCompletionReserveBytes
  const selectedAtRevision = state.revision + 1
  const chosenBy: SkeletonSelectionActor = state.structureMode === 'collaborative' ? 'user' : 'raven'
  for (const candidate of round.candidates) {
    const projected: RavenTaskState = {
      ...state,
      revision: selectedAtRevision,
      selectedSkeleton: {
        kind: 'candidate',
        chosenBy,
        candidateIds: [candidate.candidateId],
        skeleton: candidate.skeleton,
        rationale: 'x'.repeat(RAVEN_LIMITS.skeletonTextChars),
        selectedAtRevision,
        steeringRevision: state.steeringRevision,
        selectedAt,
      },
    }
    if (Buffer.byteLength(JSON.stringify(projected), 'utf8') > maximum) {
      throw new RavenError(
        'limit-exceeded',
        `Structure Studio round ${round.ordinal} leaves insufficient Task-state headroom to select Candidate ${candidate.candidateId}; shorten the Candidates or remove older structural detail before recording this round`,
      )
    }
  }
}

export function executeSynthesize(
  state: RavenTaskState,
  args: Record<string, unknown>,
  now: () => string,
  markDraftRecovery: (
    state: RavenTaskState,
    recommendation: 'research' | 'synthesis' | 'structure',
    recoveredAtRevision: number,
  ) => RavenTaskState['draftRecovery'],
): RavenDispatchResult {
  const scope = boundedText(args.scope, 'scope', RAVEN_LIMITS.synthesisScopeChars)
  const purpose = member<SynthesisPurpose>(args.purpose, SYNTHESIS_PURPOSES, 'purpose')
  const claimIds = requiredArray(args.claimIds, 'claimIds')
    .map(claimId => stableId(claimId, 'claimIds[]'))
  if (claimIds.length === 0) {
    throw new RavenTypeError('invalid-value', 'claimIds must name at least one recorded Claim to assess')
  }
  if (claimIds.length > RAVEN_LIMITS.claims) {
    throw new RavenError('limit-exceeded', `claimIds may name at most ${RAVEN_LIMITS.claims} Claims`)
  }
  const roundClaimIds = new Set(claimIds)
  if (roundClaimIds.size !== claimIds.length) {
    throw new RavenError('evidence-conflict', 'claimIds contains duplicate Claim IDs')
  }
  const claimById = new Map(state.claims.map(claim => [claim.claimId, claim]))
  const roundClaims = claimIds.map((claimId) => {
    const claim = claimById.get(claimId)
    if (claim === undefined) throw new RavenError('evidence-conflict', `synthesis scope references unknown Claim ${claimId}`)
    return claim
  })
  const at = now()
  const parsed = parseInsightCandidates(
    args.insights,
    state.insightCandidates,
    claimById,
    roundClaimIds,
    at,
  )
  const debt = assessSummaryDebt(purpose, scope, roundClaims, parsed.round)
  const synthesis: RavenSynthesisRound = {
    ordinal: (state.syntheses.at(-1)?.ordinal ?? 0) + 1,
    scope,
    purpose,
    claimIds,
    insightIds: parsed.round.map(insight => insight.insightId),
    summaryDebt: debt.level,
    summaryDebtDetail: debt.detail,
    createdAt: at,
  }
  const syntheses = appendBoundedSynthesisRound(
    state.syntheses,
    synthesis,
    RAVEN_LIMITS.synthesisRounds,
  )
  if (syntheses === undefined) {
    throw new RavenError(
      'limit-exceeded',
      `Raven Task may retain at most ${RAVEN_LIMITS.synthesisRounds} synthesis rounds without discarding outstanding per-scope summary debt`,
    )
  }
  const revision = state.revision + 1
  const next: RavenTaskState = {
    ...state,
    revision,
    insightCandidates: parsed.all,
    draftRecovery: markDraftRecovery(state, 'synthesis', revision),
    syntheses,
    verification: null,
    finalArtifactSha256: null,
    updatedAt: at,
  }
  return {
    status: 'active',
    state: next,
    message: `Raven Task ${state.taskId}: recorded ${parsed.round.length} Insight Candidate(s) for ${scope}.`,
    issues: [
      'Insight Candidates are interpretations, not facts or accepted analysis; promote one only as kind=analysis with its exact Claim lineage and assumptions.',
      ...(debt.level === 'none' ? [] : [debt.detail]),
    ],
    synthesis: { round: synthesis, candidates: parsed.round },
  }
}

export function executeStructure(
  state: RavenTaskState,
  args: Record<string, unknown>,
  now: () => string,
): RavenDispatchResult {
  if (state.structureMode === 'skip') {
    throw new RavenError(
      'task-phase',
      'Structure Studio is skipped for this Task; use steer to choose collaborative or autonomous structure work first',
    )
  }
  const candidates = parseSkeletonCandidates(args.candidates, state.claims, state.insightCandidates)
  const candidateIds = new Set(candidates.map(candidate => candidate.candidateId))
  const battle = parseSkeletonBattle(args.battle, candidateIds)
  const recommendation = parseSkeletonRecommendation(args.recommendation, candidateIds)
  const at = now()
  const structureRound: RavenStructureRound = {
    ordinal: (state.structureRounds.at(-1)?.ordinal ?? 0) + 1,
    steeringRevision: state.steeringRevision,
    candidates,
    battle,
    recommendation,
    createdAt: at,
  }
  const structureRounds = [...state.structureRounds, structureRound]
  if (structureRounds.length > RAVEN_LIMITS.structureRounds) structureRounds.shift()
  const next: RavenTaskState = {
    ...state,
    revision: state.revision + 1,
    structureRounds,
    selectedSkeleton: null,
    verification: null,
    finalArtifactSha256: null,
    updatedAt: at,
  }
  assertCandidateSelectionHeadroom(next, structureRound, at)
  return {
    status: 'active',
    state: next,
    message: `Raven Task ${state.taskId}: compared ${candidates.length} materially different argument architectures.`,
    issues: [state.structureMode === 'collaborative'
      ? 'Present only the strongest compact alternatives, their tradeoffs, and Raven’s recommendation; discuss naturally with the user rather than exposing the full internal battle.'
      : 'The user delegated this choice: select Raven’s strongest candidate or hybrid without adding an approval pause.'],
    studio: structureRound,
  }
}

export function executeSelectStructure(
  state: RavenTaskState,
  args: Record<string, unknown>,
  now: () => string,
  markDraftRecovery: (
    state: RavenTaskState,
    recommendation: 'research' | 'synthesis' | 'structure',
    recoveredAtRevision: number,
  ) => RavenTaskState['draftRecovery'],
): RavenDispatchResult {
  if (state.structureMode === 'skip') {
    throw new RavenError('task-phase', 'Structure Studio is skipped for this Task; there is no architecture to select')
  }
  const latest = state.structureRounds.at(-1)
  if (latest === undefined || latest.steeringRevision !== state.steeringRevision) {
    throw new RavenError(
      'task-phase',
      'generate and battle current Skeleton Candidates after the latest Steering Revision before selecting one',
    )
  }
  const chosenBy = member<SkeletonSelectionActor>(
    args.chosenBy,
    SKELETON_SELECTION_ACTORS,
    'chosenBy',
  )
  if (state.structureMode === 'collaborative' && chosenBy !== 'user') {
    throw new RavenError(
      'task-phase',
      'collaborative Structure Studio selection must reflect the user discussion; use steer structureMode=autonomous when the user delegates the choice',
    )
  }
  if (state.structureMode === 'autonomous' && chosenBy !== 'raven') {
    throw new RavenError(
      'task-phase',
      'autonomous Structure Studio selection is Raven-owned; use steer structureMode=collaborative when the user takes the choice back',
    )
  }
  const latestById = new Map(latest.candidates.map(candidate => [candidate.candidateId, candidate]))
  const kind: SkeletonRecommendationKind = args.hybrid === undefined ? 'candidate' : 'hybrid'
  const recommendation = parseSkeletonRecommendation({
    kind,
    candidateIds: args.candidateIds,
    rationale: args.rationale,
  }, latestById, 'selection')
  const skeleton = args.hybrid === undefined
    ? latestById.get(recommendation.candidateIds[0] as string)?.skeleton
    : parseArgumentSkeleton(
        args.hybrid,
        'hybrid',
        new Set(state.claims.map(claim => claim.claimId)),
        new Set(state.insightCandidates.map(insight => insight.insightId)),
      )
  if (skeleton === undefined) {
    throw new RavenError('evidence-conflict', 'selection references a Skeleton Candidate that is not in the latest round')
  }
  const at = now()
  const selectedAtRevision = state.revision + 1
  const selection: RavenSelectedSkeleton = {
    ...recommendation,
    chosenBy,
    skeleton,
    selectedAtRevision,
    steeringRevision: state.steeringRevision,
    selectedAt: at,
  }
  const next: RavenTaskState = {
    ...state,
    revision: selectedAtRevision,
    selectedSkeleton: selection,
    draftRecovery: markDraftRecovery(state, 'structure', selectedAtRevision),
    verification: null,
    finalArtifactSha256: null,
    updatedAt: at,
  }
  return {
    status: 'active',
    state: next,
    message: `Raven Task ${state.taskId}: selected a ${kind} argument architecture; substantive drafting may begin.`,
    issues: [
      'Draft against the selected thesis, reasoning flow, section purposes, Claim/Insight links, counterarguments, evidence gaps, and reader takeaway—not headings alone.',
    ],
    selection,
  }
}
