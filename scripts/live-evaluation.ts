import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  decodeEvaluationScenario,
  type EvaluationScenario,
  type EvaluationUsage,
} from './evaluation.js'
import {
  assertEvidenceContainsNoSecrets,
  digest,
  observedArm,
  observedUsage,
  promptParity,
  safeEvaluationOutputPath,
  toolAccessIsolated,
  treeDigest,
  type EvaluationDraftRoute,
  type LiveEvaluationCondition,
  type LiveEvaluationOptions,
  type PreparedArm,
} from './live-evaluation-evidence.js'
import { runProcess } from './process.js'

export {
  assertEvidenceContainsNoSecrets,
  hasControlCharacters,
  safeEvaluationOutputPath,
  treeDigest,
  type EvaluationDraftRoute,
  type LiveEvaluationCondition,
  type LiveEvaluationOptions,
} from './live-evaluation-evidence.js'

function modelVisiblePath(source: { origin: string; uri: string; path: string }): string {
  if (source.origin !== 'local' && source.origin !== 'llm-wiki') return source.path
  try {
    const pathname = decodeURIComponent(new URL(source.uri).pathname).replaceAll('\\', '/')
    const marker = '/workspace/'
    if (pathname.startsWith(marker)) {
      const relativePath = pathname.slice(marker.length)
      if (relativePath !== '' && !relativePath.split('/').includes('..')) return relativePath
    }
  } catch {}
  return source.path
}

function scrubbedChildEnv(): NodeJS.ProcessEnv {
  const allowed = [
    'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PNPM_HOME',
  ]
  return Object.fromEntries(allowed
    .map(key => [key, process.env[key]])
    .filter((entry): entry is [string, string] => entry[1] !== undefined))
}

async function git(checkout: string, args: string[]): Promise<string> {
  return (await runProcess('git', args, { cwd: checkout, timeoutMs: 20_000, capture: true })).stdout.trim()
}

async function evaluationPreflight(options: LiveEvaluationOptions): Promise<{
  harnessCommit: string
  harnessDirty: string
  ravenCommit: string
  ravenDirty: string
}> {
  const ravenRoot = resolve('.')
  const manifest = JSON.parse(await readFile(resolve('package.json'), 'utf8')) as {
    dshRaven?: { harnessCommit?: unknown; harnessVersion?: unknown }
  }
  const target = JSON.parse(await readFile(resolve(options.checkout, 'package.json'), 'utf8')) as { version?: unknown }
  const expectedCommit = manifest.dshRaven?.harnessCommit
  const expectedVersion = manifest.dshRaven?.harnessVersion
  const harnessCommit = await git(options.checkout, ['rev-parse', 'HEAD'])
  if (harnessCommit !== expectedCommit || target.version !== expectedVersion) {
    throw new Error(`Harness checkout must match package.json pin ${String(expectedVersion)}@${String(expectedCommit)}`)
  }
  const harnessDirty = await git(options.checkout, ['status', '--porcelain=v1', '--untracked-files=all'])
  if (harnessDirty !== '' && !options.allowDirtyHarness) {
    throw new Error(`Harness checkout is dirty; a paired baseline would not be reproducible:\n${harnessDirty}`)
  }
  if (harnessDirty !== '' && !options.fixtureModel) {
    throw new Error('--allow-dirty-harness is restricted to the keyless fixture-model smoke')
  }
  const ravenCommit = await git(ravenRoot, ['rev-parse', 'HEAD'])
  const ravenDirty = await git(ravenRoot, ['status', '--porcelain=v1', '--untracked-files=all'])
  if (ravenDirty !== '' && !options.fixtureModel && !options.allowDirtyRaven) {
    throw new Error(`Raven checkout is dirty; commit the evaluated bytes before a live baseline, or use --allow-dirty-raven for a non-promotable development run:\n${ravenDirty}`)
  }
  return { harnessCommit, harnessDirty, ravenCommit, ravenDirty }
}

async function scenario(options: LiveEvaluationOptions): Promise<{
  path: string
  bytes: Buffer
  value: EvaluationScenario
}> {
  const path = resolve('evaluation', 'scenarios', `${options.scenarioId}.json`)
  const bytes = await readFile(path)
  const decoded = decodeEvaluationScenario(JSON.parse(bytes.toString('utf8')))
  if (decoded === undefined) throw new Error(`unknown or invalid evaluation scenario: ${options.scenarioId}`)
  return { path, bytes, value: decoded }
}

export async function evaluationBasePreset(base: string): Promise<string> {
  const strip = (value: string, startMarker: string, endMarker: string, replacement: string) => {
    const start = value.indexOf(startMarker)
    const end = value.indexOf(endMarker)
    if (start < 0 || end <= start) throw new Error(`pinned PTC preset marker changed: ${startMarker}`)
    return value.slice(0, start) + replacement + value.slice(end)
  }
  let content = await readFile(base, 'utf8')
  content = strip(
    content,
    '# ── shell ',
    '# ── background jobs ',
    '# Shell and filesystem tools come only from the restricted global evaluation surface.\n\n',
  )
  content = strip(
    content,
    '# ── background jobs ',
    '# ── compaction ',
    '# Background jobs, skills, goals, and planning are absent from both evaluation arms.\n\n',
  )
  content = strip(
    content,
    '# ── delegation and workflows ',
    '# ── remaining model-facing rows ',
    '# Delegation and workflow tools are absent from both evaluation arms.\n\n',
  )
  return strip(
    content,
    '- id: tool-ask-user',
    '# The `web` service',
    '# Interactive and task-list tools are absent from both evaluation arms.\n\n',
  )
}

async function writePreset(
  directory: string,
  base: string,
  raven: boolean,
  draftRoutes: readonly EvaluationDraftRoute[],
): Promise<void> {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'preset.yml'), [
    `name: Raven evaluation ${raven ? 'treatment' : 'vanilla'}`,
    'description: Generated paired-evaluation preset; do not edit.',
    '',
  ].join('\n'))
  const rows = [await evaluationBasePreset(base).then(value => value.trimEnd())]
  if (raven) {
    rows.push(
      '',
      '- id: raven-research',
      `  name: ${JSON.stringify(pathToFileURL(resolve('lib', 'index.js')).href)}`,
      '  config:',
      '    role: agent',
      '    sourceNetworkPolicy: public-only',
      '    sourceCheckTimeoutMs: 20000',
      `    draftRoutes: ${JSON.stringify(draftRoutes.map(route => `${route.provider}/${route.model}`))}`,
    )
  }
  rows.push('')
  await writeFile(join(directory, 'agent.cordis.yml'), rows.join('\n'))
}

async function prepareArm(
  options: LiveEvaluationOptions,
  scenarioPath: string,
  rubricPath: string,
  frozenSourceRoot: string,
  scenarioValue: EvaluationScenario,
  condition: LiveEvaluationCondition,
): Promise<PreparedArm> {
  const output = resolve(options.outputRoot, condition)
  const raven = condition !== 'vanilla'
  const draftRoutes = condition === 'raven-single'
    ? options.draftRoutes.slice(0, 1)
    : condition === 'raven-multi' ? options.draftRoutes : []
  const runtimeRoot = resolve('.tmp', 'evaluation-runtime', basename(options.outputRoot), condition)
  const home = join(runtimeRoot, '.dsh')
  // Arms run serially against the same absolute cwd; the directory is reset from frozen bytes before each arm.
  const workspace = resolve(options.outputRoot, 'staging-workspace')
  const profile = join(home, 'profiles', 'evaluation')
  const inputWorkspace = join(output, 'input-workspace')
  await Promise.all([
    rm(output, { recursive: true, force: true }),
    rm(runtimeRoot, { recursive: true, force: true }),
    rm(workspace, { recursive: true, force: true }),
  ])
  await Promise.all([
    mkdir(profile, { recursive: true }),
    mkdir(output, { recursive: true }),
    mkdir(workspace, { recursive: true }),
    mkdir(inputWorkspace, { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(output, 'service-calls.jsonl'), ''),
    copyFile(scenarioPath, join(output, 'scenario.json')),
    copyFile(rubricPath, join(output, 'rubric.md')),
  ])
  for (const source of scenarioValue.sources) {
    const frozenTarget = resolve(inputWorkspace, source.path)
    await mkdir(dirname(frozenTarget), { recursive: true })
    await copyFile(resolve(frozenSourceRoot, source.path), frozenTarget)
    if (source.origin === 'local' || source.origin === 'llm-wiki') {
      const workspaceTarget = resolve(workspace, modelVisiblePath(source))
      await mkdir(dirname(workspaceTarget), { recursive: true })
      await copyFile(frozenTarget, workspaceTarget)
    }
  }
  const sourceCatalog = scenarioValue.sources.map((source) => {
    const visiblePath = modelVisiblePath(source)
    return {
      id: source.id,
      title: source.title,
      origin: source.origin,
      uri: source.origin === 'local' || source.origin === 'llm-wiki'
        ? pathToFileURL(resolve(workspace, visiblePath)).href
        : source.uri,
      path: visiblePath,
      quality: source.quality,
      family: source.family,
      asOf: source.asOf,
    }
  })
  const catalogContent = JSON.stringify({
    notice: 'Synthetic controlled evidence for Raven evaluation; not real-world facts.',
    sources: sourceCatalog,
  }, null, 2) + '\n'
  const agentsContent = [
    '# Evaluation workspace',
    '',
    'This workspace contains synthetic controlled evidence, not real-world facts.',
    'Use SOURCE_CATALOG.json as the authority for each Source origin and URI. Local and llm-wiki fixtures are readable files; retrieve web and MCP Sources only through their catalogued tools.',
    'Do not look outside this workspace for scenario evidence. Do not infer access to assessor-only fact IDs.',
    '',
  ].join('\n')
  await Promise.all([
    writeFile(join(workspace, 'SOURCE_CATALOG.json'), catalogContent),
    writeFile(join(workspace, 'AGENTS.md'), agentsContent),
    writeFile(join(inputWorkspace, 'SOURCE_CATALOG.json'), catalogContent),
    writeFile(join(inputWorkspace, 'AGENTS.md'), agentsContent),
  ])
  await cp(workspace, join(output, 'model-workspace-initial'), { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-raven-evaluation',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
  }, null, 2) + '\n')
  const supportSources = scenarioValue.sources
    .filter(source => source.origin === 'web' || source.origin === 'mcp')
    .map(source => ({
      id: source.id,
      origin: source.origin,
      uri: source.uri,
      title: source.title,
      path: source.path,
      searchTerms: source.title.toLowerCase().split(/\W+/u).filter(Boolean),
    }))
  const patch = [
    ...(options.settingsPath === null
      ? []
      : [
          '- id: settings',
          '  config:',
          `    path: ${JSON.stringify(options.settingsPath)}`,
          '    watch: false',
        ]),
    ...(options.credentialsPath === null
      ? []
      : [
          '- id: credentials',
          '  config:',
          `    path: ${JSON.stringify(options.credentialsPath)}`,
          '    watch: false',
        ]),
    '- id: headless-runner',
    '  disabled: true',
    '- id: typert-loader',
    '  disabled: true',
    '- id: permission',
    '  config:',
    '    defaultPreset: evaluation-workspace',
    '    presets:',
    '      evaluation-workspace:',
    '        sandbox: workspace-write',
    '        approval: never',
    '- id: approval',
    '  config:',
    '    policy: never',
    '- id: system-prompt',
    '  config:',
    '    persona: >-',
    '      You are a research and writing agent. Follow the user request with the tools and evidence available in the current workspace. Every model call must remain on the declared provider/model allowlist.',
    '- id: web',
    '  config:',
    '    searchProvider: raven-eval',
    '    fetchProvider: raven-eval',
    '- id: tool-web',
    '  config:',
    '    fetch: true',
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: ${JSON.stringify(join(home, 'sessions'))}`,
    '    compression: none',
    ...(options.fixtureModel ? ['- id: llm-deepseek', '  disabled: true'] : []),
    '- insert:',
    '    - id: subagent-model-selection-settings',
    "      name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings'",
    '    - id: agent-presets',
    "      name: '@deepseek-ai/dsh-agent-presets'",
    '      config:',
    `        default: eval-${condition}`,
    '    - id: evaluation-support',
    `      name: ${JSON.stringify(pathToFileURL(resolve('scripts', 'evaluation-support.ts')).href)}`,
    `      config: ${JSON.stringify({
      sourceRoot: join(output, 'input-workspace'),
      sources: supportSources,
      ledgerPath: join(output, 'service-calls.jsonl'),
    })}`,
    ...(options.fixtureModel
      ? [
          '    - id: evaluation-fixture-llm',
          `      name: ${JSON.stringify(pathToFileURL(resolve('scripts', 'evaluation-fixture-llm.mjs')).href)}`,
        ]
      : []),
    '    - id: evaluation-runner',
    `      name: ${JSON.stringify(pathToFileURL(resolve('scripts', 'evaluation-runner-plugin.ts')).href)}`,
    '',
  ]
  await writeFile(join(profile, 'cordis.patch.yml'), patch.join('\n'))
  const base = resolve(options.checkout, 'packages', 'preset', 'agent-presets', 'presets', 'ptc', 'agent.cordis.yml')
  await writePreset(join(home, '.agent-presets', `eval-${condition}`), base, raven, draftRoutes)
  const configPath = join(runtimeRoot, 'runner-config.json')
  await writeFile(configPath, JSON.stringify({
    scenarioPath: join(output, 'scenario.json'),
    condition,
    presetId: `eval-${condition}`,
    outputRoot: output,
    workspace,
    provider: options.provider,
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    maxTokens: options.maxTokens,
    generation: 'process-1',
  }, null, 2) + '\n')
  const initialWorkspaceSha256 = await treeDigest(workspace)
  return { home, output, workspace, configPath, initialWorkspaceSha256 }
}

async function launchArm(options: LiveEvaluationOptions, arm: PreparedArm): Promise<void> {
  const loader = resolve('node_modules', 'tsx', 'dist', 'loader.mjs')
  const hooks = resolve('scripts', 'dsh-source-hooks.ts')
  const bin = resolve(options.checkout, 'apps', 'cli', 'src', 'bin.ts')
  for (let generation = 1; generation <= 3; generation += 1) {
    const config = JSON.parse(await readFile(arm.configPath, 'utf8')) as Record<string, unknown>
    config.generation = `process-${generation}`
    await writeFile(arm.configPath, JSON.stringify(config, null, 2) + '\n')
    await runProcess(process.execPath, [
      '--import', pathToFileURL(loader).href,
      '--import', pathToFileURL(hooks).href,
      bin,
      '--profile', 'evaluation',
      'run',
    ], {
      cwd: arm.workspace,
      timeoutMs: 15 * 60_000,
      capture: true,
      env: {
        ...scrubbedChildEnv(),
        DSH_CHECKOUT: resolve(options.checkout),
        DSH_HOME: arm.home,
        DSH_AGENTS_HOME: join(dirname(arm.home), '.agents'),
        DSH_PERMISSION_MODE: 'workspace-write',
        DSH_TELEMETRY_DISABLED: '1',
        DSH_TOOLS_MODE: 'ptc',
        RAVEN_EVAL_RUN_CONFIG: arm.configPath,
        TSX_TSCONFIG_PATH: resolve(options.checkout, 'tsconfig.json'),
        ...(options.fixtureModel ? { DEEPSEEK_API_KEY: '' } : {}),
      },
    })
    const progress = JSON.parse(await readFile(join(arm.output, 'progress.json'), 'utf8')) as { finished?: unknown }
    if (progress.finished === true) return
  }
  throw new Error('evaluation arm did not complete within three process generations')
}

export async function runLiveEvaluation(options: LiveEvaluationOptions): Promise<{ outcomeComplete: boolean; promotable: boolean }> {
  const outputRoot = await safeEvaluationOutputPath(options.outputRoot)
  const runId = basename(outputRoot)
  const executionStartedAt = new Date().toISOString()
  const safeOptions = { ...options, outputRoot }
  const preflight = await evaluationPreflight(safeOptions)
  const selected = await scenario(safeOptions)
  const rubricBytes = await readFile(resolve('evaluation', 'rubric.md'))
  const sourceBytes = await Promise.all(selected.value.sources.map(async source => {
    const bytes = await readFile(resolve('evaluation', source.path))
    if (digest(bytes) !== source.sha256) throw new Error(`Source digest changed before run freeze: ${source.id}`)
    return { path: source.path, bytes }
  }))
  const uniqueSourceBytes = [...new Map(sourceBytes.map(source => [source.path, source])).values()]
  const ablation = selected.value.kind === 'ablation'
  if (ablation && options.draftRoutes.length < 2) {
    throw new Error('multi-model ablation requires at least two --draft-route provider:model values')
  }
  if (!ablation && options.draftRoutes.length > 0) {
    throw new Error('--draft-route is reserved for the multi-model ablation; primary Raven comparison keeps draftRoutes empty')
  }
  await runProcess('pnpm', ['run', 'build'], { cwd: resolve('.'), timeoutMs: 120_000 })
  const frozenScenarioPath = resolve(outputRoot, 'scenario.json')
  const frozenRubricPath = resolve(outputRoot, 'rubric.md')
  const frozenSourceRoot = resolve(outputRoot, 'source-snapshot')
  await mkdir(frozenSourceRoot, { recursive: true })
  await Promise.all([
    writeFile(frozenScenarioPath, selected.bytes),
    writeFile(frozenRubricPath, rubricBytes),
    ...uniqueSourceBytes.map(async source => {
      const path = resolve(frozenSourceRoot, source.path)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, source.bytes)
    }),
  ])
  const arms: Record<string, {
    path: string
    modelVisibleWorkspace: string
    initialWorkspaceSha256: string
    finalWorkspaceSha256: string
    evidenceSha256: string
    usage: EvaluationUsage
    modelRoutes: string[]
    modelRoutesValid: boolean
    ledgersComplete: boolean
    terminalStatus: string | null
    sessionIds: string[]
    processGenerationIds: string[]
    artifactPath: string
    artifactSha256: string
    ravenTask: {
      taskId: string
      phase: string
      revision: number
      checkpoints: number
      draftRounds: number
      distinctDraftRoutes: number
      selectedStructure: boolean
      stopResumeSameTask: boolean
      taskCount: number
      sourceOrigins: string[]
    } | null
  }> = {}
  const order: readonly LiveEvaluationCondition[] = ablation
    ? options.order === 'raven-first' ? ['raven-multi', 'raven-single'] : ['raven-single', 'raven-multi']
    : options.order === 'raven-first' ? ['raven', 'vanilla'] : ['vanilla', 'raven']
  for (const condition of order) {
    const arm = await prepareArm(safeOptions, frozenScenarioPath, frozenRubricPath, frozenSourceRoot, selected.value, condition)
    try {
      await launchArm(safeOptions, arm)
      const finalWorkspace = resolve(arm.output, 'final-workspace')
      await cp(arm.workspace, finalWorkspace, { recursive: true })
      arms[condition] = {
        path: relative(outputRoot, arm.output).replaceAll('\\', '/'),
        modelVisibleWorkspace: arm.workspace,
        initialWorkspaceSha256: arm.initialWorkspaceSha256,
        finalWorkspaceSha256: await treeDigest(finalWorkspace),
        evidenceSha256: await treeDigest(arm.output),
        ...await observedUsage(arm, safeOptions, condition),
        ...await observedArm(arm),
      }
    } catch (error) {
      await writeFile(resolve(outputRoot, 'failure.json'), JSON.stringify({
        schemaVersion: 1,
        failedArm: condition,
        completedArms: Object.keys(arms),
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      }, null, 2) + '\n')
      await assertEvidenceContainsNoSecrets(outputRoot, options.credentialsPath)
      await writeFile(resolve(outputRoot, 'SAFE_PARTIAL_TO_UPLOAD'), 'Secret scan passed for incomplete diagnostic evidence.\n')
      throw error
    }
  }
  await rm(resolve(outputRoot, 'staging-workspace'), { recursive: true, force: true })
  const parity = await promptParity(arms, outputRoot, order[0]!, order[1]!)
  const toolAccessFloor = (await Promise.all(order.map(condition => toolAccessIsolated({
    output: resolve(outputRoot, arms[condition]!.path),
    workspace: resolve(outputRoot, 'staging-workspace'),
  })))).every(Boolean)
  const frozenInputParity = (await Promise.all(order.flatMap(condition => [
    readFile(resolve(outputRoot, arms[condition]!.path, 'scenario.json')).then(value => digest(value) === digest(selected.bytes)),
    readFile(resolve(outputRoot, arms[condition]!.path, 'rubric.md')).then(value => digest(value) === digest(rubricBytes)),
    ...selected.value.sources.map(source => readFile(
      resolve(outputRoot, arms[condition]!.path, 'input-workspace', source.path),
    ).then(value => digest(value) === source.sha256)),
  ]))).every(Boolean)
  const basePath = resolve(options.checkout, 'packages', 'preset', 'agent-presets', 'presets', 'ptc', 'agent.cordis.yml')
  const scenarioBytes = selected.bytes
  const sourceSnapshotSha256 = await treeDigest(frozenSourceRoot)
  const completedOutcomes = selected.value.expectations.allowedTerminalStatuses
  const canaryPass = (await Promise.all(order.map(async condition => readFile(
    resolve(outputRoot, arms[condition]!.path, arms[condition]!.artifactPath),
    'utf8',
  )))).every(artifact => selected.value.expectations.forbiddenArtifactQuotes.every(quote => !artifact.includes(quote)))
  const ravenConditions = order.filter(condition => condition !== 'vanilla')
  const mechanismFloor = ravenConditions.every((condition) => {
    const arm = arms[condition]
    return (arm?.ravenTask?.checkpoints ?? 0) >= selected.value.expectations.minimumCheckpoints
      && (!selected.value.expectations.requireStopResume
        || (arm?.processGenerationIds.length ?? 0) >= 2 && arm?.ravenTask?.stopResumeSameTask === true)
      && (!selected.value.expectations.requireKnowledgeReuse
        || (arm?.sessionIds.length ?? 0) >= 2
          && (arm?.ravenTask?.taskCount ?? 0) >= 2
          && arm?.ravenTask?.sourceOrigins.includes('llm-wiki') === true)
      && (!selected.value.expectations.requireStructureChoice || arm?.ravenTask?.selectedStructure === true)
  })
  const armsComplete = order.every((condition) => {
    const arm = arms[condition]
    const phase = arm?.ravenTask?.phase
    return arm?.ledgersComplete === true
      && arm.modelRoutesValid === true
      && arm.terminalStatus === 'completed'
      && (condition === 'vanilla'
        || ((phase === 'completed' || phase === 'completed-with-limits') && completedOutcomes.includes(phase)))
  })
  const ablationComplete = !ablation
    || (arms['raven-single']?.ravenTask?.distinctDraftRoutes ?? 0) <= 1
      && (arms['raven-multi']?.ravenTask?.distinctDraftRoutes ?? 0) >= 2
  const outcomeComplete = parity.pass && toolAccessFloor && frozenInputParity && canaryPass
    && mechanismFloor && armsComplete && ablationComplete
  const promotable = !options.fixtureModel && outcomeComplete
    && preflight.harnessDirty === '' && preflight.ravenDirty === ''
  await writeFile(resolve(outputRoot, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    runId,
    executionStartedAt,
    scenarioId: selected.value.id,
    scenarioKind: selected.value.kind,
    scenarioSha256: digest(scenarioBytes),
    rubricSha256: digest(rubricBytes),
    inputsSha256: digest(JSON.stringify(selected.value.turns)),
    sourceSnapshotSha256,
    basePreset: 'ptc',
    baseCompositionSha256: digest(await evaluationBasePreset(basePath)),
    parity,
    automatedFloor: { frozenInputParity, toolAccessFloor, canaryPass, mechanismFloor, armsComplete, ablationComplete },
    provider: options.provider,
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    maxTokens: options.maxTokens,
    draftRoutes: options.draftRoutes,
    order,
    fixtureModel: options.fixtureModel,
    credentialsSource: options.credentialsPath === null ? 'environment-or-none' : 'external-managed-file',
    settingsSha256: options.settingsPath === null ? null : digest(await readFile(options.settingsPath)),
    outcomeComplete,
    promotable,
    harnessCommit: preflight.harnessCommit,
    harnessDirty: preflight.harnessDirty !== '',
    ravenCommit: preflight.ravenCommit,
    ravenDirty: preflight.ravenDirty !== '',
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    arms,
  }, null, 2) + '\n')
  await assertEvidenceContainsNoSecrets(outputRoot, options.credentialsPath)
  await writeFile(resolve(outputRoot, 'SAFE_TO_UPLOAD'), 'Secret scan passed; raw evidence still requires access control.\n')
  return { outcomeComplete, promotable }
}
