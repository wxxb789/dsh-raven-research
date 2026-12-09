import { readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, posix, relative, resolve, win32 } from 'node:path'

import {
  analyzeEvaluationReviewsForPromotion,
  CORE_EVALUATION_SCENARIO_IDS,
  decodeEvaluationAssessorCatalog,
  decodeEvaluationScenario,
  evaluationSourceSnapshotSha256,
  evaluationSuiteSha256,
  verifyEvaluationReviews,
  type EvaluationReview,
  type EvaluationReviewBinding,
} from './evaluation.js'
import {
  archiveTreeDigest,
  compareArchiveTreeTraversalOrder,
  decodeBaselineManifestV2,
  decodePromotionDecision,
  decodeRawEvaluationArchive,
  digest,
  exactRecord,
  rawArchiveFile,
  record,
  verifiedBaselineFile,
  writeRawEvaluationArchive,
  type BaselineManifestV2,
} from './evaluation-archive.js'
import {
  decodeUnblinding,
  expectedConditions,
  parseReviews,
  recomputeRunEligibility,
  verifyDecisionFiles,
  verifyModelRoutes,
  verifyRawArmArchive,
  verifyRawPromptParity,
  verifyRawRavenStateSummary,
  verifyReport,
  verifyReviewEvidence,
  verifyTaskLifecycle,
  verifyToolIsolation,
  verifyUserTurns,
} from './evaluation-baseline-checks.js'
import { evaluationAssessorChecklist, evaluationReviewInstructions } from './evaluation-review.js'
import { equalSets } from './evaluation-schema.js'
import { runProcess } from './process.js'

export {
  compareArchiveTreeTraversalOrder,
  decodeRawEvaluationArchive,
  writeRawEvaluationArchive,
}

async function verifyV2(
  root: string,
  manifest: BaselineManifestV2,
  evaluationRoot: string,
): Promise<string[]> {
  const scenarioIds = manifest.scenarios.map(item => item.scenarioId)
  const pairIds = manifest.scenarios.map(item => item.pairId)
  if (new Set(pairIds).size !== pairIds.length) throw new Error('baseline pair IDs are not unique')
  for (const scenarioId of new Set(scenarioIds)) {
    const replicates = manifest.scenarios.filter(item => item.scenarioId === scenarioId).map(item => item.replicate)
    if (new Set(replicates).size !== replicates.length) throw new Error(`${scenarioId} baseline replicate ordinals are not unique`)
  }
  if (manifest.status === 'production') {
    for (const id of CORE_EVALUATION_SCENARIO_IDS) {
      const replicates = manifest.scenarios.filter(item => item.scenarioId === id)
      if (replicates.length < 2) throw new Error(`production baseline requires two counterbalanced replicates for ${id}`)
    }
    const repositoryRoot = resolve(evaluationRoot, '..')
    const packageManifest = JSON.parse(await readFile(resolve(repositoryRoot, 'package.json'), 'utf8')) as {
      dshRaven?: { harnessCommit?: unknown }
    }
    if (packageManifest.dshRaven?.harnessCommit !== manifest.harnessCommit) {
      throw new Error('production baseline Harness commit does not match the package pin')
    }
    const head = (await runProcess('git', ['rev-parse', 'HEAD'], {
      cwd: repositoryRoot, capture: true, timeoutMs: 20_000,
    })).stdout.trim()
    await runProcess('git', ['merge-base', '--is-ancestor', manifest.ravenCommit, head], {
      cwd: repositoryRoot, capture: true, timeoutMs: 20_000,
    }).catch(() => { throw new Error('production baseline Raven commit is not an ancestor of release HEAD') })
    const changed = (await runProcess('git', ['diff', '--name-only', '-z', manifest.ravenCommit, head], {
      cwd: repositoryRoot, capture: true, timeoutMs: 20_000,
    })).stdout.split('\0').filter(Boolean)
    if (changed.some(path => !path.startsWith('evaluation/baselines/'))) {
      throw new Error('release HEAD changed product or evaluation code after the evaluated Raven commit')
    }
  }
  const rawArchiveBytes = await verifiedBaselineFile(root, manifest.rawArchive, 'raw archive')
  if (digest(rawArchiveBytes) !== manifest.rawArchiveSha256) throw new Error('raw archive digest does not match the baseline declaration')
  const rawArchiveFiles = manifest.status === 'production' ? decodeRawEvaluationArchive(rawArchiveBytes) : undefined
  const decision = decodePromotionDecision(JSON.parse(
    (await verifiedBaselineFile(root, manifest.promotionDecision, 'promotion decision')).toString('utf8'),
  ))
  if (decision.baselineId !== manifest.baselineId || decision.suiteSha256 !== manifest.suiteSha256
    || decision.rawArchiveSha256 !== manifest.rawArchiveSha256 || decision.rawArchiveUrl !== manifest.rawArchiveUrl) {
    throw new Error('promotion decision identity or archive binding mismatch')
  }
  if ((manifest.status === 'production' && decision.decision !== 'promote')
    || (manifest.status === 'protocol' && decision.decision !== 'protocol')) {
    throw new Error('promotion decision does not authorize this baseline status')
  }
  if (Date.parse(decision.decidedAt) > Date.parse(manifest.createdAt)) throw new Error('promotion decision is newer than the baseline')
  if (decision.rationale.trim() === '') throw new Error('promotion decision requires a rationale')
  verifyDecisionFiles(decision, manifest)
  if (decision.disagreements.some(resolution => !manifest.scenarios.some(entry =>
    entry.scenarioId === resolution.scenarioId && entry.pairId === resolution.pairId))) {
    throw new Error('promotion decision contains a resolution for an unknown scenario pair')
  }

  const allReviews: EvaluationReview[] = []
  const firstArms = new Map<string, string[]>()
  const environments = new Map<string, string>()
  const evidenceIdentities = new Map<string, Set<string>>()
  for (const entry of manifest.scenarios) {
    const scenarioBytes = await readFile(resolve(evaluationRoot, 'scenarios', `${entry.scenarioId}.json`))
    const scenario = decodeEvaluationScenario(JSON.parse(scenarioBytes.toString('utf8')))
    if (scenario === undefined) throw new Error(`${entry.scenarioId} current scenario is invalid`)
    const rubricBytes = await readFile(resolve(evaluationRoot, 'rubric.md'))
    const sourceSnapshotSha256 = await evaluationSourceSnapshotSha256(evaluationRoot, scenario)
    const runBytes = await verifiedBaselineFile(root, entry.runManifest, `${entry.scenarioId} run manifest`)
    if (rawArchiveFiles !== undefined
      && !runBytes.equals(rawArchiveFile(rawArchiveFiles, `${entry.rawRunRoot}/manifest.json`))) {
      throw new Error(`${entry.scenarioId} baseline run manifest differs from the raw archive`)
    }
    const run = JSON.parse(runBytes.toString('utf8')) as Record<string, unknown>
    if (rawArchiveFiles !== undefined) {
      if (rawArchiveFile(rawArchiveFiles, `${entry.rawRunRoot}/SAFE_TO_UPLOAD`).toString('utf8')
        !== 'Secret scan passed; raw evidence still requires access control.\n') {
        throw new Error(`${entry.scenarioId} raw run has no canonical upload admission receipt`)
      }
      if (archiveTreeDigest(rawArchiveFiles, `${entry.rawRunRoot}/source-snapshot`) !== run.sourceSnapshotSha256) {
        throw new Error(`${entry.scenarioId} raw Source snapshot digest does not match the run manifest`)
      }
    }
    if (!Array.isArray(run.order) || typeof run.order[0] !== 'string') throw new Error(`${entry.scenarioId} run order is invalid`)
    firstArms.set(entry.scenarioId, [...(firstArms.get(entry.scenarioId) ?? []), run.order[0]])
    const environment = JSON.stringify([
      run.provider, run.model, run.reasoningEffort, run.maxTokens, run.settingsSha256,
      run.baseCompositionSha256, run.draftRoutes, run.nodeVersion, run.platform, run.arch,
    ])
    const priorEnvironment = environments.get(entry.scenarioId)
    if (priorEnvironment !== undefined && priorEnvironment !== environment) {
      throw new Error(`${entry.scenarioId} replicates do not share one environment tuple`)
    }
    environments.set(entry.scenarioId, environment)
    if (rawArchiveFiles !== undefined) verifyRawPromptParity(rawArchiveFiles, entry.rawRunRoot, run, scenario)
    const report = JSON.parse((await verifiedBaselineFile(root, entry.report, `${entry.scenarioId} report`)).toString('utf8')) as Record<string, unknown>
    const reviewBytes = await verifiedBaselineFile(root, entry.reviews, `${entry.scenarioId} reviews`)
    const reviews = parseReviews(reviewBytes, entry.scenarioId)
    const packetBytes = await verifiedBaselineFile(root, entry.reviewPacket, `${entry.scenarioId} review packet`)
    const instructionsBytes = await verifiedBaselineFile(root, entry.reviewInstructions, `${entry.scenarioId} review instructions`)
    const lifecycleInstructionsBytes = await verifiedBaselineFile(
      root, entry.lifecycleInstructions, `${entry.scenarioId} lifecycle review instructions`,
    )
    const canonicalInstructions = evaluationReviewInstructions(scenario)
    if (instructionsBytes.toString('utf8') !== canonicalInstructions.content
      || lifecycleInstructionsBytes.toString('utf8') !== canonicalInstructions.lifecycle) {
      throw new Error(`${entry.scenarioId} review instructions are not canonical`)
    }
    const checklistBytes = await verifiedBaselineFile(root, entry.assessorChecklist, `${entry.scenarioId} assessor checklist`)
    const assessorCatalog = decodeEvaluationAssessorCatalog(JSON.parse(
      await readFile(resolve(evaluationRoot, 'assessor-facts.json'), 'utf8'),
    ))
    if (assessorCatalog === undefined) throw new Error('current assessor catalog is invalid')
    if (checklistBytes.toString('utf8') !== evaluationAssessorChecklist(scenario, assessorCatalog)) {
      throw new Error(`${entry.scenarioId} assessor checklist does not match the current scenario and catalog`)
    }
    const unblinding = decodeUnblinding(
      JSON.parse((await verifiedBaselineFile(root, entry.unblinding, `${entry.scenarioId} unblinding`)).toString('utf8')),
      entry.scenarioId,
      entry.pairId,
    )
    const exampleBytes = Object.fromEntries(await Promise.all(entry.examples.map(async example => [
      example.arm,
      await verifiedBaselineFile(root, example, `${entry.scenarioId} ${example.arm} example`),
    ]))) as Record<'A' | 'B', Buffer>
    const eventBytes = Object.fromEntries(await Promise.all(entry.eventLogs.map(async eventLog => [
      eventLog.arm,
      await verifiedBaselineFile(root, eventLog, `${entry.scenarioId} ${eventLog.arm} event log`),
    ]))) as Record<'A' | 'B', Buffer>
    const modelBytes = Object.fromEntries(await Promise.all(entry.modelLogs.map(async modelLog => [
      modelLog.arm,
      await verifiedBaselineFile(root, modelLog, `${entry.scenarioId} ${modelLog.arm} model log`),
    ]))) as Record<'A' | 'B', Buffer>
    const expectedBinding: EvaluationReviewBinding = {
      packetManifestSha256: digest(packetBytes),
      mappingCommitmentSha256: digest(`${unblinding.seedSha256}\0${JSON.stringify(unblinding.mapping)}`),
      scenarioSha256: digest(scenarioBytes),
      rubricSha256: digest(rubricBytes),
      assessorChecklistSha256: digest(checklistBytes),
      artifacts: { A: digest(exampleBytes.A), B: digest(exampleBytes.B) },
    }
    if (JSON.stringify(unblinding.binding) !== JSON.stringify(expectedBinding)) {
      throw new Error(`${entry.scenarioId} unblinding does not match the preserved review packet`)
    }
    const packet = exactRecord(JSON.parse(packetBytes.toString('utf8')), [
      'schemaVersion', 'pairId', 'scenarioId', 'scenarioSha256', 'rubricVersion', 'rubricSha256',
      'assessorChecklistSha256', 'mappingCommitmentSha256', 'artifacts', 'files', 'sources',
    ], `${entry.scenarioId} review packet`)
    for (const field of ['scenarioSha256', 'rubricSha256', 'assessorChecklistSha256', 'mappingCommitmentSha256', 'artifacts']) {
      const expected = field === 'artifacts' ? expectedBinding.artifacts : expectedBinding[field as keyof EvaluationReviewBinding]
      if (JSON.stringify(packet[field]) !== JSON.stringify(expected)) {
        throw new Error(`${entry.scenarioId} review packet ${field} binding mismatch`)
      }
    }
    if (packet.schemaVersion !== 1 || packet.rubricVersion !== 'v1'
      || packet.pairId !== entry.pairId || packet.scenarioId !== entry.scenarioId) {
      throw new Error(`${entry.scenarioId} review packet identity mismatch`)
    }
    const expectedPacketFiles: Record<string, string> = {
      'A.md': expectedBinding.artifacts.A,
      'B.md': expectedBinding.artifacts.B,
      'rubric.md': digest(rubricBytes),
      'scenario.json': digest(scenarioBytes),
      'assessor-checklist.json': digest(checklistBytes),
      'REVIEW.md': digest(instructionsBytes),
    }
    for (const source of scenario.sources) {
      expectedPacketFiles[`sources/${source.id}-${basename(source.path)}`] = digest(await readFile(resolve(evaluationRoot, source.path)))
    }
    const orderedFiles = Object.fromEntries(Object.entries(expectedPacketFiles).sort(([left], [right]) => left.localeCompare(right)))
    if (JSON.stringify(packet.files) !== JSON.stringify(orderedFiles)) {
      throw new Error(`${entry.scenarioId} review packet file manifest is not canonical`)
    }
    const expectedSources = scenario.sources.map(source => ({
      id: source.id,
      title: source.title,
      origin: source.origin,
      uri: source.uri,
      quality: source.quality,
      family: source.family,
      asOf: source.asOf,
      sha256: source.sha256,
    }))
    if (JSON.stringify(packet.sources) !== JSON.stringify(expectedSources)) {
      throw new Error(`${entry.scenarioId} review packet Source manifest is not canonical`)
    }
    if (!equalSets(Object.values(unblinding.mapping), expectedConditions(scenario))) {
      throw new Error(`${entry.scenarioId} unblinding mapping does not match run arms`)
    }
    const evidenceIdentity = digest((['A', 'B'] as const).flatMap(alias => {
      const condition = unblinding.mapping[alias]
      const files = [
        entry.examples.find(file => file.arm === alias),
        entry.eventLogs.find(file => file.arm === alias),
        entry.modelLogs.find(file => file.arm === alias),
      ]
      if (files.some(file => file === undefined)) throw new Error(`${entry.scenarioId} evidence aliases are incomplete`)
      return files.map(file => `${condition}\0${file!.sha256}`)
    }).sort().join('\n'))
    const identities = evidenceIdentities.get(entry.scenarioId) ?? new Set<string>()
    if (identities.has(evidenceIdentity)) throw new Error(`${entry.scenarioId} replicates reuse the same condition evidence`)
    identities.add(evidenceIdentity)
    evidenceIdentities.set(entry.scenarioId, identities)
    const runArms = record(run.arms, `${entry.scenarioId} run arms`)
    for (const alias of ['A', 'B'] as const) {
      const condition = unblinding.mapping[alias]
      const arm = record(runArms[condition], `${entry.scenarioId} ${condition} arm`)
      if (typeof arm.modelVisibleWorkspace !== 'string'
        || (!posix.isAbsolute(arm.modelVisibleWorkspace) && !win32.isAbsolute(arm.modelVisibleWorkspace))) {
        throw new Error(`${entry.scenarioId} ${condition} model-visible workspace is invalid`)
      }
      let rawArmRoot: string | undefined
      if (rawArchiveFiles !== undefined) {
        rawArmRoot = await verifyRawArmArchive(
          rawArchiveFiles,
          entry.rawRunRoot,
          entry.scenarioId,
          condition,
          arm,
          scenario,
          scenarioBytes,
          rubricBytes,
          evaluationRoot,
          eventBytes[alias],
          modelBytes[alias],
        )
      }
      if (manifest.status === 'production') verifyUserTurns(eventBytes[alias], scenario, `${entry.scenarioId} ${condition}`)
      const eventCounts = verifyToolIsolation(
        eventBytes[alias], arm.modelVisibleWorkspace, `${entry.scenarioId} ${condition}`,
      )
      const usage = record(arm.usage, `${entry.scenarioId} ${condition} usage`)
      const failures = record(arm.protocolFailures, `${entry.scenarioId} ${condition} protocol failures`)
      if (usage.toolCalls !== eventCounts.toolCalls || usage.ptcNestedCalls !== eventCounts.nestedCalls
        || failures.toolResults !== eventCounts.toolFailures || failures.ptcNested !== eventCounts.nestedFailures) {
        throw new Error(`${entry.scenarioId} ${condition} tool usage does not match Session events`)
      }
      verifyModelRoutes(modelBytes[alias], run, condition, arm, `${entry.scenarioId} ${condition}`)
      if (condition !== 'vanilla') {
        const task = record(arm.ravenTask, `${entry.scenarioId} ${condition} Raven Task`)
        if (typeof task.taskId !== 'string') throw new Error(`${entry.scenarioId} ${condition} Task ID is invalid`)
        if (rawArchiveFiles !== undefined) {
          if (rawArmRoot === undefined) {
            throw new Error(`${entry.scenarioId} ${condition} final Raven state is absent from raw evidence`)
          }
          verifyRawRavenStateSummary(
            rawArchiveFiles,
            rawArmRoot,
            entry.scenarioId,
            condition,
            arm,
            task,
            eventBytes[alias],
          )
        }
        verifyTaskLifecycle(eventBytes[alias], task.taskId, scenario, `${entry.scenarioId} ${condition}`)
      }
    }
    const reviewCheck = verifyEvaluationReviews(scenario, entry.pairId, reviews, manifest.status === 'production', expectedBinding)
    if (!reviewCheck.pass) throw new Error(reviewCheck.issues.join('; '))
    await verifyReviewEvidence(
      evaluationRoot,
      scenario,
      reviews,
      { A: exampleBytes.A.toString('utf8'), B: exampleBytes.B.toString('utf8') },
      { A: eventBytes.A.toString('utf8'), B: eventBytes.B.toString('utf8') },
    )
    recomputeRunEligibility(
      run,
      scenario,
      digest(scenarioBytes),
      digest(rubricBytes),
      sourceSnapshotSha256,
      manifest,
      entry.pairId,
      expectedBinding.artifacts,
      unblinding.mapping,
    )
    verifyReport(report, run, scenario, reviews, manifest.status === 'production')
    if (manifest.status === 'production') {
      const resolutions = decision.disagreements.filter(item => item.scenarioId === entry.scenarioId && item.pairId === entry.pairId)
      const promotion = analyzeEvaluationReviewsForPromotion(scenario, reviews, unblinding.mapping, resolutions)
      if (!promotion.pass) throw new Error(promotion.issues.join('; '))
    }
    allReviews.push(...reviews)
  }
  if (manifest.status === 'production') {
    for (const scenarioId of CORE_EVALUATION_SCENARIO_IDS) {
      const scenario = decodeEvaluationScenario(JSON.parse(await readFile(
        resolve(evaluationRoot, 'scenarios', `${scenarioId}.json`), 'utf8',
      )))
      if (scenario === undefined) throw new Error(`${scenarioId} current scenario is invalid`)
      const observed = firstArms.get(scenarioId) ?? []
      const expected = expectedConditions(scenario)
      const perArm = observed.length / expected.length
      if (!Number.isInteger(perArm) || perArm < 1
        || observed.some(value => !expected.includes(value))
        || expected.some(value => observed.filter(item => item === value).length !== perArm)) {
        throw new Error(`${scenarioId} production replicates are not counterbalanced`)
      }
    }
  }
  if (decision.approverIds.some(approver => allReviews.some(review => review.reviewerId === approver))) {
    throw new Error('promotion approvers must be independent from evidence reviewers')
  }
  const latestReviewAt = Math.max(...allReviews.map(review => Date.parse(review.createdAt)))
  if (!Number.isFinite(latestReviewAt) || Date.parse(decision.decidedAt) < latestReviewAt) {
    throw new Error('promotion decision predates the immutable reviews')
  }
  return [...new Set(scenarioIds)]
}

/** Validate a frozen baseline without rerunning paid model calls. */
export async function verifyEvaluationBaseline(
  manifestPathValue: string,
  evaluationRootValue = resolve('evaluation'),
): Promise<{
  pass: boolean
  status?: 'production' | 'protocol'
  scenarios?: string[]
  issues: string[]
}> {
  const issues: string[] = []
  try {
    const manifestPath = resolve(manifestPathValue)
    const evaluationRoot = resolve(evaluationRootValue)
    const root = dirname(manifestPath)
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as { schemaVersion?: unknown }
    if (parsed.schemaVersion !== 2) throw new Error('baseline schemaVersion is unsupported; use schemaVersion 2')
    const manifest = decodeBaselineManifestV2(parsed)
    const currentSuiteSha256 = await evaluationSuiteSha256(evaluationRoot)
    if (manifest.suiteSha256 !== currentSuiteSha256) throw new Error('baseline suite digest does not match current evaluation inputs')
    const scenarioIds = await verifyV2(root, manifest, evaluationRoot)
    return { pass: true, status: manifest.status, scenarios: scenarioIds, issues }
  } catch (error) {
    issues.push(error instanceof Error ? error.message : String(error))
    return { pass: false, issues }
  }
}

export async function verifyTrackedEvaluationBaselines(
  evaluationRootValue = resolve('evaluation'),
  repositoryRootValue = resolve('.'),
): Promise<{
  pass: boolean
  manifests: Array<{ path: string; pass: boolean; status?: 'production' | 'protocol'; issues: string[] }>
  issues: string[]
}> {
  const evaluationRoot = resolve(evaluationRootValue)
  const repositoryRoot = resolve(repositoryRootValue)
  const relativeEvaluationRoot = relative(repositoryRoot, evaluationRoot).replaceAll('\\', '/')
  if (relativeEvaluationRoot === '' || relativeEvaluationRoot.startsWith('../') || isAbsolute(relativeEvaluationRoot)) {
    return { pass: false, manifests: [], issues: ['evaluation root must stay inside the Git repository'] }
  }
  try {
    const listed = await runProcess('git', ['ls-files', '-z', '--', `${relativeEvaluationRoot}/baselines`], {
      cwd: repositoryRoot,
      capture: true,
      timeoutMs: 20_000,
    })
    const paths = listed.stdout.split('\0')
      .filter(path => path.endsWith('/manifest.json'))
      .sort()
    const manifests = await Promise.all(paths.map(async path => {
      const result = await verifyEvaluationBaseline(resolve(repositoryRoot, path), evaluationRoot)
      return { path, pass: result.pass, ...(result.status === undefined ? {} : { status: result.status }), issues: result.issues }
    }))
    const issues = manifests.flatMap(manifest => manifest.issues.map(issue => `${manifest.path}: ${issue}`))
    return { pass: manifests.every(manifest => manifest.pass), manifests, issues }
  } catch (error) {
    return {
      pass: false,
      manifests: [],
      issues: [`could not enumerate tracked evaluation baselines: ${error instanceof Error ? error.message : String(error)}`],
    }
  }
}
