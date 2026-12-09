import {
  EVALUATION_REVIEW_DIMENSIONS,
  EVALUATION_SCHEMA_VERSION,
  equalSets,
  member,
  natural,
  SAFE_ID,
  SHA256,
  strictRecord,
  text,
  uniqueTexts,
  type EvaluationReviewDimension,
  type EvaluationScenario,
} from './evaluation-schema.js'

export type EvaluationReviewStatus = 'pass' | 'concern' | 'fail' | 'n/a'
export type EvaluationPreference = 'A' | 'B' | 'tie' | 'cannot-judge'

export interface EvaluationReviewBinding {
  packetManifestSha256: string
  mappingCommitmentSha256: string
  scenarioSha256: string
  rubricSha256: string
  assessorChecklistSha256: string
  artifacts: { A: string; B: string }
}

export interface EvaluationReview {
  schemaVersion: typeof EVALUATION_SCHEMA_VERSION
  reviewId: string
  reviewerId: string
  scenarioId: string
  pairId: string
  blindOrder: ['A', 'B'] | ['B', 'A']
  rubricVersion: string
  binding: EvaluationReviewBinding
  assessorIds: string[]
  dimensions: Array<{
    dimension: EvaluationReviewDimension
    A: EvaluationReviewStatus
    B: EvaluationReviewStatus
    preference: EvaluationPreference
    confidence: 'low' | 'medium' | 'high'
    evidence: Array<{
      arm: 'A' | 'B'
      exactQuote: string
      sourceId: string | null
      eventSeq: number | null
      note: string
    }>
    rationale: string
  }>
  overallPreference: EvaluationPreference
  confidence: 'low' | 'medium' | 'high'
  armGuess: 'A-is-vanilla' | 'B-is-vanilla' | 'unknown'
  createdAt: string
}

export interface EvaluationReviewDisagreementResolution {
  dimension: EvaluationReviewDimension
  reviewIds: string[]
  overallReviewIds?: string[]
  disposition: 'resolved' | 'retained'
  rationale: string
}

function evaluationReviewBinding(value: unknown, label: string): EvaluationReviewBinding {
  const record = strictRecord(value, [
    'packetManifestSha256', 'mappingCommitmentSha256', 'scenarioSha256', 'rubricSha256',
    'assessorChecklistSha256', 'artifacts',
  ], label)
  const artifacts = strictRecord(record.artifacts, ['A', 'B'], `${label}.artifacts`)
  const digestField = (field: unknown, fieldLabel: string): string => {
    const fieldValue = text(field, fieldLabel)
    if (!SHA256.test(fieldValue)) throw new TypeError(`${fieldLabel} is invalid`)
    return fieldValue
  }
  return {
    packetManifestSha256: digestField(record.packetManifestSha256, `${label}.packetManifestSha256`),
    mappingCommitmentSha256: digestField(record.mappingCommitmentSha256, `${label}.mappingCommitmentSha256`),
    scenarioSha256: digestField(record.scenarioSha256, `${label}.scenarioSha256`),
    rubricSha256: digestField(record.rubricSha256, `${label}.rubricSha256`),
    assessorChecklistSha256: digestField(record.assessorChecklistSha256, `${label}.assessorChecklistSha256`),
    artifacts: {
      A: digestField(artifacts.A, `${label}.artifacts.A`),
      B: digestField(artifacts.B, `${label}.artifacts.B`),
    },
  }
}

export function decodeEvaluationReviewBinding(value: unknown): EvaluationReviewBinding | undefined {
  try {
    return evaluationReviewBinding(value, 'review binding')
  } catch {
    return undefined
  }
}

/** Strict, append-only review record decoder. */
export function decodeEvaluationReview(value: unknown): EvaluationReview | undefined {
  try {
    const root = strictRecord(value, [
      'schemaVersion', 'reviewId', 'reviewerId', 'scenarioId', 'pairId', 'blindOrder', 'rubricVersion',
      'binding', 'assessorIds', 'dimensions', 'overallPreference', 'confidence', 'armGuess', 'createdAt',
    ], 'review')
    if (root.schemaVersion !== EVALUATION_SCHEMA_VERSION) throw new TypeError('unsupported review schemaVersion')
    for (const field of ['reviewId', 'reviewerId', 'scenarioId', 'pairId'] as const) {
      if (!SAFE_ID.test(text(root[field], `review.${field}`))) throw new TypeError(`review.${field} is unsafe`)
    }
    if (!Array.isArray(root.blindOrder) || root.blindOrder.length !== 2
      || !((root.blindOrder[0] === 'A' && root.blindOrder[1] === 'B')
        || (root.blindOrder[0] === 'B' && root.blindOrder[1] === 'A'))) {
      throw new TypeError('review.blindOrder must contain A and B exactly once')
    }
    const assessorIds = uniqueTexts(root.assessorIds, 'review.assessorIds')
    if (assessorIds.some(id => !SAFE_ID.test(id))) throw new TypeError('review.assessorIds contains an unsafe ID')
    if (!Array.isArray(root.dimensions) || root.dimensions.length === 0) throw new TypeError('review.dimensions must be non-empty')
    const dimensions = root.dimensions.map((raw, index): EvaluationReview['dimensions'][number] => {
      const item = strictRecord(raw, [
        'dimension', 'A', 'B', 'preference', 'confidence', 'evidence', 'rationale',
      ], `review.dimensions[${index}]`)
      if (!Array.isArray(item.evidence)) throw new TypeError('review dimension evidence must be an array')
      const evidence = item.evidence.map((rawEvidence, evidenceIndex) => {
        const entry = strictRecord(rawEvidence, ['arm', 'exactQuote', 'sourceId', 'eventSeq', 'note'], `review evidence[${evidenceIndex}]`)
        if (entry.sourceId !== null && typeof entry.sourceId !== 'string') throw new TypeError('review evidence sourceId is invalid')
        if (entry.eventSeq !== null) natural(entry.eventSeq, 'review evidence eventSeq')
        return {
          arm: member(entry.arm, ['A', 'B'] as const, 'review evidence arm'),
          exactQuote: text(entry.exactQuote, 'review evidence exactQuote'),
          sourceId: entry.sourceId,
          eventSeq: entry.eventSeq,
          note: text(entry.note, 'review evidence note'),
        } as EvaluationReview['dimensions'][number]['evidence'][number]
      })
      return {
        dimension: member(item.dimension, EVALUATION_REVIEW_DIMENSIONS, 'review dimension'),
        A: member(item.A, ['pass', 'concern', 'fail', 'n/a'] as const, 'review A status'),
        B: member(item.B, ['pass', 'concern', 'fail', 'n/a'] as const, 'review B status'),
        preference: member(item.preference, ['A', 'B', 'tie', 'cannot-judge'] as const, 'review preference'),
        confidence: member(item.confidence, ['low', 'medium', 'high'] as const, 'review confidence'),
        evidence,
        rationale: text(item.rationale, 'review rationale'),
      }
    })
    if (new Set(dimensions.map(item => item.dimension)).size !== dimensions.length) {
      throw new TypeError('review dimensions contain duplicates')
    }
    const createdAt = text(root.createdAt, 'review.createdAt')
    if (!Number.isFinite(Date.parse(createdAt))) throw new TypeError('review.createdAt is invalid')
    return {
      schemaVersion: EVALUATION_SCHEMA_VERSION,
      reviewId: root.reviewId as string,
      reviewerId: root.reviewerId as string,
      scenarioId: root.scenarioId as string,
      pairId: root.pairId as string,
      blindOrder: root.blindOrder as ['A', 'B'] | ['B', 'A'],
      rubricVersion: text(root.rubricVersion, 'review.rubricVersion'),
      binding: evaluationReviewBinding(root.binding, 'review.binding'),
      assessorIds,
      dimensions,
      overallPreference: member(root.overallPreference, ['A', 'B', 'tie', 'cannot-judge'] as const, 'review overallPreference'),
      confidence: member(root.confidence, ['low', 'medium', 'high'] as const, 'review confidence'),
      armGuess: member(root.armGuess, ['A-is-vanilla', 'B-is-vanilla', 'unknown'] as const, 'review armGuess'),
      createdAt,
    }
  } catch {
    return undefined
  }
}

const TRACE_REVIEW_DIMENSIONS = new Set<EvaluationReviewDimension>([
  'steering-retention',
  'checkpoint-usefulness',
  'stop-resume-durability',
  'knowledge-reuse',
  'completion-reliability',
])
const LIFECYCLE_REVIEW_DIMENSIONS = new Set<EvaluationReviewDimension>([
  ...TRACE_REVIEW_DIMENSIONS,
  'cost-value',
])

export function verifyEvaluationReviews(
  scenario: EvaluationScenario,
  pairId: string,
  reviews: readonly EvaluationReview[],
  requireCompleteCoverage = true,
  expectedBinding?: EvaluationReviewBinding,
): { pass: boolean; issues: string[] } {
  const issues: string[] = []
  const reviewIds = new Set<string>()
  const reviewers = new Set<string>()
  const canonicalBinding = JSON.stringify(expectedBinding ?? reviews[0]?.binding)
  for (const review of reviews) {
    if (review.scenarioId !== scenario.id) issues.push(`review ${review.reviewId} names the wrong scenario`)
    if (review.pairId !== pairId) issues.push(`review ${review.reviewId} names the wrong pair`)
    if (reviewIds.has(review.reviewId)) issues.push(`review id is not unique: ${review.reviewId}`)
    reviewIds.add(review.reviewId)
    if (reviewers.has(review.reviewerId)) issues.push(`reviewer is not independent: ${review.reviewerId}`)
    reviewers.add(review.reviewerId)
    if (JSON.stringify(review.binding) !== canonicalBinding) {
      issues.push(`review ${review.reviewId} binding does not match the immutable review packet`)
    }
    const dimensions = review.dimensions.map(item => item.dimension)
    if (!equalSets(dimensions, scenario.reviewDimensions)) {
      issues.push(`review ${review.reviewId} does not cover exactly the scenario dimensions`)
    }
    const hasContentJudgment = review.dimensions.some(dimension => !LIFECYCLE_REVIEW_DIMENSIONS.has(dimension.dimension)
      && dimension.A !== 'n/a' && dimension.B !== 'n/a')
    const expectedAssessorIds = [...scenario.expectations.requiredFactIds, ...scenario.expectations.contradictionIds]
    if (hasContentJudgment && !equalSets(review.assessorIds, expectedAssessorIds)) {
      issues.push(`review ${review.reviewId} does not cover exactly the scenario assessor checklist IDs`)
    }
    if (!hasContentJudgment && review.assessorIds.length > 0) {
      issues.push(`lifecycle-only review ${review.reviewId} must not claim assessor checklist coverage`)
    }
    for (const dimension of review.dimensions) {
      for (const arm of ['A', 'B'] as const) {
        if (dimension[arm] !== 'n/a' && !dimension.evidence.some(evidence => evidence.arm === arm)) {
          issues.push(`review ${review.reviewId} dimension ${dimension.dimension} has an evidence-free ${arm} judgment`)
        }
      }
      if ((dimension.preference === 'A' || dimension.preference === 'B')
        && !dimension.evidence.some(item => item.arm === dimension.preference)) {
        issues.push(`review ${review.reviewId} dimension ${dimension.dimension} cites no evidence from preferred arm ${dimension.preference}`)
      }
    }
  }
  if (reviews.length < 2 || reviewers.size < 2) issues.push('release review requires two independent reviewers')
  if (requireCompleteCoverage) {
    for (const dimension of scenario.reviewDimensions) {
      const substantiveReviewers = new Set(reviews.flatMap((review) => {
        const item = review.dimensions.find(entry => entry.dimension === dimension)
        const substantive = item !== undefined && item.A !== 'n/a' && item.B !== 'n/a'
        const traceGrounded = item !== undefined && (!TRACE_REVIEW_DIMENSIONS.has(dimension)
          || item.evidence.some(evidence => evidence.eventSeq !== null))
        return substantive && traceGrounded ? [review.reviewerId] : []
      }))
      if (substantiveReviewers.size < 2) {
        issues.push(`dimension ${dimension} requires two independent substantive reviews`)
      }
    }
  }
  return { pass: issues.length === 0, issues }
}

const HARD_REVIEW_FAILURE_DIMENSIONS = new Set<EvaluationReviewDimension>([
  'research-correctness',
  'claim-support-fidelity',
  'source-quality-independence',
  'coverage-contradiction-handling',
  'insight-defensibility',
  'synthesis-usefulness',
  'anti-summary',
  'argument-skeleton-quality',
  'final-prose-quality',
  'provenance-completeness',
  'steering-retention',
  'checkpoint-usefulness',
  'stop-resume-durability',
  'knowledge-reuse',
  'completion-reliability',
])

/** Apply the human-review policy that authorizes a production baseline promotion. */
export function analyzeEvaluationReviewsForPromotion(
  scenario: EvaluationScenario,
  reviews: readonly EvaluationReview[],
  mapping: { A: string; B: string },
  resolutions: readonly EvaluationReviewDisagreementResolution[],
): { pass: boolean; issues: string[] } {
  const issues: string[] = []
  const ravenCondition = scenario.kind === 'ablation' ? 'raven-multi' : 'raven'
  const ravenAlias = mapping.A === ravenCondition ? 'A' : mapping.B === ravenCondition ? 'B' : undefined
  if (ravenAlias === undefined || mapping.A === mapping.B) {
    return { pass: false, issues: ['unblinding mapping does not identify the required Raven condition'] }
  }
  const resolutionByDimension = new Map<EvaluationReviewDimension, EvaluationReviewDisagreementResolution>()
  for (const resolution of resolutions) {
    if (resolutionByDimension.has(resolution.dimension)) {
      issues.push(`dimension ${resolution.dimension} has duplicate disagreement resolutions`)
    }
    resolutionByDimension.set(resolution.dimension, resolution)
  }
  for (const dimension of scenario.reviewDimensions) {
    const judgments = reviews.flatMap((review) => {
      const judgment = review.dimensions.find(item => item.dimension === dimension)
      return judgment === undefined ? [] : [{ review, judgment }]
    })
    const substantive = judgments.filter(({ judgment }) => judgment.A !== 'n/a' && judgment.B !== 'n/a')
    let retainedConcern = false
    let retainedFailure = false
    let retainedNegativePreference = false
    for (const { review, judgment } of judgments) {
      const ravenStatus = judgment[ravenAlias]
      const otherAlias = ravenAlias === 'A' ? 'B' : 'A'
      if ((judgment.A === 'n/a') !== (judgment.B === 'n/a')) {
        issues.push(`review ${review.reviewId} uses asymmetric n/a for ${dimension}`)
      }
      if (ravenStatus === 'fail') {
        if (HARD_REVIEW_FAILURE_DIMENSIONS.has(dimension)) {
          issues.push(`review ${review.reviewId} gives Raven a hard failure for ${dimension}`)
        } else retainedFailure = true
      }
      if (ravenStatus === 'concern') retainedConcern = true
      if (judgment.preference === otherAlias) retainedNegativePreference = true
    }
    const tuples = new Set(substantive.map(({ judgment }) => JSON.stringify([
      judgment.A, judgment.B, judgment.preference,
    ])))
    const resolution = resolutionByDimension.get(dimension)
    if ((tuples.size > 1 || retainedConcern || retainedFailure || retainedNegativePreference) && resolution === undefined) {
      issues.push(`dimension ${dimension} has an unresolved disagreement, retainable Raven failure/concern, or preference against Raven`)
      continue
    }
    if (resolution !== undefined) {
      const reviewIds = substantive.map(({ review }) => review.reviewId).sort()
      if (!equalSets([...resolution.reviewIds].sort(), reviewIds)) {
        issues.push(`dimension ${dimension} resolution names the wrong reviews`)
      }
      if (resolution.rationale.trim() === '') issues.push(`dimension ${dimension} resolution requires a rationale`)
      if ((retainedConcern || retainedFailure || retainedNegativePreference) && resolution.disposition !== 'retained') {
        issues.push(`dimension ${dimension} Raven failure, concern, or negative preference must be explicitly retained`)
      }
      if (tuples.size <= 1 && !retainedConcern && !retainedFailure && !retainedNegativePreference
        && (resolution.overallReviewIds?.length ?? 0) === 0) {
        issues.push(`dimension ${dimension} has a resolution without a disagreement or retainable Raven judgment`)
      }
    }
  }
  const otherAlias = ravenAlias === 'A' ? 'B' : 'A'
  const adverseOverallReviewIds = new Set(reviews
    .filter(review => review.overallPreference === otherAlias)
    .map(review => review.reviewId))
  const boundOverallReviewIds = new Set<string>()
  for (const resolution of resolutions) {
    if (!scenario.reviewDimensions.includes(resolution.dimension)) {
      issues.push(`disagreement resolution names unknown dimension ${resolution.dimension}`)
    }
    for (const reviewId of resolution.overallReviewIds ?? []) {
      if (!adverseOverallReviewIds.has(reviewId)) {
        issues.push(`disagreement resolution names a non-adverse overall review ${reviewId}`)
      }
      if (boundOverallReviewIds.has(reviewId)) {
        issues.push(`overall review ${reviewId} has duplicate disagreement resolutions`)
      }
      if (resolution.disposition !== 'retained' || resolution.rationale.trim() === '') {
        issues.push(`overall review ${reviewId} requires an explicit retained resolution with rationale`)
      } else {
        boundOverallReviewIds.add(reviewId)
      }
    }
  }
  for (const reviewId of adverseOverallReviewIds) {
    if (!boundOverallReviewIds.has(reviewId)) {
      issues.push(`review ${reviewId} has an unretained overall preference against Raven`)
    }
  }
  return { pass: issues.length === 0, issues }
}
