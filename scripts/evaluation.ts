import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

import {
  CORE_EVALUATION_SCENARIO_IDS,
  decodeEvaluationAssessorCatalog,
  decodeEvaluationScenario,
  EVALUATION_EXECUTION_TOOL_ALLOWLIST,
  EVALUATION_GLOBAL_TOOL_ALLOWLIST,
  EVALUATION_REVIEW_DIMENSIONS,
  EVALUATION_SCHEMA_VERSION,
  EVALUATION_WORKFLOWS,
  normalizeEvaluationToolsSdk,
  sha256,
  type EvaluationAssessorCatalog,
  type EvaluationCondition,
  type EvaluationExpectations,
  type EvaluationReviewDimension,
  type EvaluationScenario,
  type EvaluationSource,
  type EvaluationTurn,
  type EvaluationWorkflow,
} from './evaluation-schema.js'

export {
  CORE_EVALUATION_SCENARIO_IDS,
  decodeEvaluationAssessorCatalog,
  decodeEvaluationScenario,
  EVALUATION_EXECUTION_TOOL_ALLOWLIST,
  EVALUATION_GLOBAL_TOOL_ALLOWLIST,
  EVALUATION_REVIEW_DIMENSIONS,
  EVALUATION_SCHEMA_VERSION,
  EVALUATION_WORKFLOWS,
  normalizeEvaluationToolsSdk,
  type EvaluationAssessorCatalog,
  type EvaluationCondition,
  type EvaluationExpectations,
  type EvaluationReviewDimension,
  type EvaluationScenario,
  type EvaluationSource,
  type EvaluationTurn,
  type EvaluationWorkflow,
}

export {
  analyzeEvaluationReviewsForPromotion,
  decodeEvaluationReview,
  decodeEvaluationReviewBinding,
  verifyEvaluationReviews,
  type EvaluationPreference,
  type EvaluationReview,
  type EvaluationReviewBinding,
  type EvaluationReviewDisagreementResolution,
  type EvaluationReviewStatus,
} from './evaluation-review-contract.js'

export {
  evaluatePair,
  evaluatePairFromEvidence,
  verifyPairEvidence,
  type EvaluationEnvironment,
  type EvaluationEvidenceResult,
  type EvaluationEvidenceRoots,
  type EvaluationPair,
  type EvaluationReport,
  type EvaluationRun,
  type EvaluationUsage,
} from './evaluation-pair.js'

export interface EvaluationSuiteCheck {
  pass: boolean
  issues: string[]
  suiteSha256: string
  scenarioIds: string[]
  workflows: EvaluationWorkflow[]
  reviewDimensions: EvaluationReviewDimension[]
}

async function evaluationFixtureBytes(evaluationRoot: string, path: string): Promise<Buffer> {
  const fixturesRoot = resolve(evaluationRoot, 'fixtures')
  const full = resolve(evaluationRoot, path)
  const fromFixtures = relative(fixturesRoot, full)
  if (fromFixtures === '' || fromFixtures.startsWith('..') || isAbsolute(fromFixtures)) {
    throw new Error(`fixture path must stay under evaluation/fixtures: ${path}`)
  }
  const metadata = await lstat(full)
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new Error(`fixture must be a regular non-symlink file: ${path}`)
  }
  const [realFixturesRoot, realFile] = await Promise.all([realpath(fixturesRoot), realpath(full)])
  const realRelative = relative(realFixturesRoot, realFile)
  if (realRelative === '' || realRelative.startsWith('..') || isAbsolute(realRelative)) {
    throw new Error(`fixture resolves outside evaluation/fixtures: ${path}`)
  }
  return readFile(full)
}

export async function evaluationSourceSnapshotSha256(
  evaluationRoot: string,
  scenario: EvaluationScenario,
): Promise<string> {
  const entries = await Promise.all([...new Set(scenario.sources.map(source => source.path))].sort().map(async path => [
    path,
    sha256(await evaluationFixtureBytes(evaluationRoot, path)),
  ] as const))
  return sha256(Buffer.from(entries.map(([path, digest]) => `${path}\0${digest}`).join('\n')))
}

/** Hash the methodology, rubric, assessor catalog, scenario manifests, and exact referenced Source bytes. */
export async function evaluationSuiteSha256(evaluationRoot: string): Promise<string> {
  const paths = new Set(['README.md', 'rubric.md', 'assessor-facts.json'])
  const scenarioFiles = (await readdir(resolve(evaluationRoot, 'scenarios')))
    .filter(file => file.endsWith('.json'))
    .sort()
  for (const file of scenarioFiles) {
    const scenarioPath = `scenarios/${file}`
    paths.add(scenarioPath)
    const scenario = decodeEvaluationScenario(JSON.parse(await readFile(resolve(evaluationRoot, scenarioPath), 'utf8')))
    if (scenario === undefined) throw new Error(`cannot hash invalid scenario ${file}`)
    for (const source of scenario.sources) paths.add(source.path.replaceAll('\\', '/'))
  }
  const entries: string[] = []
  for (const path of [...paths].sort()) {
    const bytes = path.startsWith('fixtures/')
      ? await evaluationFixtureBytes(evaluationRoot, path)
      : await readFile(resolve(evaluationRoot, path))
    entries.push(`${path}\0sha256:${createHash('sha256').update(bytes).digest('hex')}`)
  }
  return `sha256:${createHash('sha256').update(entries.join('\n')).digest('hex')}`
}

/** Validate every tracked scenario plus its frozen Source bytes. */
export async function checkEvaluationSuite(evaluationRoot: string): Promise<EvaluationSuiteCheck> {
  const issues: string[] = []
  const scenarios: EvaluationScenario[] = []
  let catalog: EvaluationAssessorCatalog | undefined
  try {
    catalog = decodeEvaluationAssessorCatalog(JSON.parse(
      await readFile(resolve(evaluationRoot, 'assessor-facts.json'), 'utf8'),
    ))
    if (catalog === undefined) issues.push('evaluation/assessor-facts.json violates schema v1')
  } catch {
    issues.push('evaluation/assessor-facts.json is missing or invalid JSON')
  }
  let files: string[] = []
  try {
    files = (await readdir(resolve(evaluationRoot, 'scenarios')))
      .filter(file => file.endsWith('.json'))
      .sort()
  } catch {
    issues.push('evaluation/scenarios is missing or unreadable')
  }
  for (const file of files) {
    const path = resolve(evaluationRoot, 'scenarios', file)
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      issues.push(`scenario manifest is not valid JSON: ${file}`)
      continue
    }
    const scenario = decodeEvaluationScenario(parsed)
    if (scenario === undefined) {
      issues.push(`scenario manifest violates schema v1: ${file}`)
      continue
    }
    if (file !== `${scenario.id}.json`) issues.push(`scenario filename must match its id: ${file}`)
    scenarios.push(scenario)
  }
  const ids = scenarios.map(scenario => scenario.id)
  if (new Set(ids).size !== ids.length) issues.push('scenario ids are not unique')
  for (const required of CORE_EVALUATION_SCENARIO_IDS) {
    if (!ids.includes(required)) issues.push(`missing core scenario: ${required}`)
  }
  if (catalog !== undefined) {
    const factIds = new Set(catalog.facts.map(fact => fact.id))
    const contradictionIds = new Set(catalog.contradictions.map(item => item.id))
    const sourceIds = new Set(scenarios.flatMap(scenario => scenario.sources.map(source => source.id)))
    for (const fact of catalog.facts) {
      for (const sourceId of fact.sourceIds) {
        if (!sourceIds.has(sourceId)) issues.push(`assessor fact ${fact.id} references unknown source: ${sourceId}`)
      }
    }
    for (const contradiction of catalog.contradictions) {
      for (const factId of contradiction.factIds) {
        if (!factIds.has(factId)) issues.push(`assessor contradiction ${contradiction.id} references unknown fact: ${factId}`)
      }
    }
    for (const scenario of scenarios) {
      const scenarioSourceIds = new Set(scenario.sources.map(source => source.id))
      for (const factId of scenario.expectations.requiredFactIds) {
        const fact = catalog.facts.find(candidate => candidate.id === factId)
        if (fact === undefined) issues.push(`scenario ${scenario.id} requires unknown assessor fact: ${factId}`)
        else if (fact.sourceIds.length > 0 && !fact.sourceIds.some(sourceId => scenarioSourceIds.has(sourceId))) {
          issues.push(`scenario ${scenario.id} assessor fact ${factId} has no Source in that scenario`)
        }
      }
      for (const contradictionId of scenario.expectations.contradictionIds) {
        if (!contradictionIds.has(contradictionId)) {
          issues.push(`scenario ${scenario.id} requires unknown assessor contradiction: ${contradictionId}`)
        }
      }
    }
    if (!scenarios.some(scenario =>
      scenario.expectations.forbiddenArtifactQuotes.includes(catalog.canary.exactForbiddenArtifactQuote))) {
      issues.push('suite does not exercise the assessor catalog canary')
    }
  }
  const pathDigests = new Map<string, string>()
  for (const scenario of scenarios) {
    for (const source of scenario.sources) {
      const previous = pathDigests.get(source.path)
      if (previous !== undefined && previous !== source.sha256) {
        issues.push(`fixture path has conflicting digests: ${source.path}`)
      }
      pathDigests.set(source.path, source.sha256)
    }
  }
  for (const [path, expectedSha256] of pathDigests) {
    try {
      const bytes = await evaluationFixtureBytes(evaluationRoot, path)
      const actualSha256 = sha256(bytes)
      if (actualSha256 !== expectedSha256) {
        issues.push(`fixture ${path} digest mismatch: expected ${expectedSha256}, got ${actualSha256}`)
      }
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error))
    }
  }
  const workflows = EVALUATION_WORKFLOWS.filter(workflow =>
    scenarios.some(scenario => scenario.workflow.includes(workflow)))
  const reviewDimensions = EVALUATION_REVIEW_DIMENSIONS.filter(dimension =>
    scenarios.some(scenario => scenario.reviewDimensions.includes(dimension)))
  for (const workflow of EVALUATION_WORKFLOWS) {
    if (!workflows.includes(workflow)) issues.push(`suite does not cover workflow: ${workflow}`)
  }
  for (const dimension of EVALUATION_REVIEW_DIMENSIONS) {
    if (!reviewDimensions.includes(dimension)) issues.push(`suite does not review dimension: ${dimension}`)
  }
  if (!scenarios.some(scenario => scenario.expectations.forbiddenArtifactQuotes.length > 0)) {
    issues.push('suite has no planted undeclared-assertion canary')
  }
  if (!scenarios.some(scenario => scenario.expectations.requireStopResume)) issues.push('suite does not require stop/resume')
  if (!scenarios.some(scenario => scenario.expectations.requireKnowledgeReuse)) issues.push('suite does not require knowledge reuse')
  if (!scenarios.some(scenario => scenario.expectations.requireStructureChoice)) issues.push('suite does not require structure choice')
  const multi = scenarios.find(scenario => scenario.id === 'multi-model-drafting')
  if (multi !== undefined && (multi.kind !== 'ablation' || !multi.expectations.requireMultiModelDraft)) {
    issues.push('multi-model-drafting must be an explicit Raven ablation with multi-model evidence required')
  }
  let suiteSha256 = `sha256:${'0'.repeat(64)}`
  try {
    suiteSha256 = await evaluationSuiteSha256(evaluationRoot)
  } catch (error) {
    issues.push(error instanceof Error ? error.message : String(error))
  }
  return {
    pass: issues.length === 0,
    issues,
    suiteSha256,
    scenarioIds: CORE_EVALUATION_SCENARIO_IDS.filter(id => ids.includes(id)),
    workflows,
    reviewDimensions,
  }
}
