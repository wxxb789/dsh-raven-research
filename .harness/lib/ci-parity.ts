export interface WorkflowStep {
  name?: unknown
  uses?: unknown
  run?: unknown
  if?: unknown
  'continue-on-error'?: unknown
  with?: unknown
  [key: string]: unknown
}

export interface WorkflowJob {
  name?: unknown
  steps?: WorkflowStep[]
  if?: unknown
  'continue-on-error'?: unknown
  [key: string]: unknown
}

export interface WorkflowDocument {
  jobs?: Record<string, WorkflowJob>
  [key: string]: unknown
}

export interface CiParityOptions {
  alias?: string
  packCommand?: string
  restated?: readonly string[]
  groups?: Readonly<Record<string, readonly string[]>>
  checkIds?: readonly string[]
}

export interface CiParityResult {
  checkJob: WorkflowJob
  packJob: WorkflowJob
  jobs: string[]
}

export interface ReleaseParityOptions {
  alias?: string
  packCommand?: string
  restated?: readonly string[]
}

const FULL_SHA_USES = /^[^@\s]+@[0-9a-f]{40}$/
const DIRECT_HARNESS_PATH = /(?:^|[\s"'=/\\])\.harness(?:$|[\s"'/\\])/

export function parseWorkflow(source: string): WorkflowDocument {
  const parsed = Bun.YAML.parse(source)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('workflow YAML did not parse to an object')
  }
  return parsed as WorkflowDocument
}

function normalizeSegment(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

// Split shell control operators while respecting quoted strings, so a restated
// check cannot hide behind `&&`, `;`, `||`, or a newline in a run block.
export function splitCommandSegments(run: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: string | null = null
  for (let index = 0; index < run.length; index += 1) {
    const character = run.charAt(index)
    if (quote !== null) {
      current += character
      if (character === quote) quote = null
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      current += character
      continue
    }
    if (character === '\n' || character === ';' || character === '&' || character === '|') {
      if (run.charAt(index + 1) === character) index += 1
      segments.push(normalizeSegment(current))
      current = ''
      continue
    }
    current += character
  }
  segments.push(normalizeSegment(current))
  return segments.filter((segment) => segment !== '')
}

function isFalsey(value: unknown): boolean {
  if (value === false || value === null || value === undefined) return true
  if (typeof value === 'number') return value === 0
  if (typeof value !== 'string') return false
  const expression = value
    .trim()
    .replace(/^\$\{\{/, '')
    .replace(/\}\}$/, '')
    .trim()
    .toLowerCase()
  return expression === '' || expression === 'false' || expression === '0'
    || expression === "''" || expression === '""'
}

function assertGateNode(node: WorkflowJob | WorkflowStep, label: string): void {
  if (Object.hasOwn(node, 'if') && isFalsey(node.if)) {
    throw new Error(`${label} is disabled by if: ${JSON.stringify(node.if)}`)
  }
  if (Object.hasOwn(node, 'continue-on-error') && !isFalsey(node['continue-on-error'])) {
    throw new Error(`${label} tolerates failure via continue-on-error`)
  }
}

function stepsOf(job: WorkflowJob, workflowName: string, jobName: string): WorkflowStep[] {
  if (job.steps === undefined || !Array.isArray(job.steps)) {
    throw new Error(`${workflowName} job "${jobName}" has no steps array`)
  }
  return job.steps
}

function runSegmentsOf(job: WorkflowJob): string[] {
  if (!Array.isArray(job.steps)) return []
  return job.steps.flatMap((step) => (
    typeof step.run === 'string' ? splitCommandSegments(step.run) : []
  ))
}

function assertSingleCommandStep(step: WorkflowStep, workflowName: string, jobName: string): void {
  if (typeof step.run !== 'string') return
  const segments = splitCommandSegments(step.run)
  if (segments.length !== 1) {
    throw new Error(`${workflowName} job "${jobName}" step "${String(step.name ?? 'run')}" must contain exactly one command; found ${segments.length}`)
  }
}

function assertGateJob(job: WorkflowJob, workflowName: string, jobName: string): string[] {
  assertGateNode(job, `${workflowName} job "${jobName}"`)
  for (const [index, step] of stepsOf(job, workflowName, jobName).entries()) {
    assertGateNode(step, `${workflowName} job "${jobName}" step ${index + 1}`)
    assertSingleCommandStep(step, workflowName, jobName)
  }
  return runSegmentsOf(job)
}

function restates(segment: string, command: string): boolean {
  return segment === command || segment.startsWith(`${command} `)
}

export function assertPinnedActions(document: WorkflowDocument, workflowName: string): void {
  const jobs = document.jobs
  if (jobs === undefined) throw new Error(`${workflowName} has no jobs object`)
  for (const [jobName, job] of Object.entries(jobs)) {
    for (const [index, step] of stepsOf(job, workflowName, jobName).entries()) {
      if (typeof step.uses !== 'string') continue
      const ref = step.uses.trim()
      if (ref.startsWith('./')) continue
      if (!FULL_SHA_USES.test(ref)) {
        throw new Error(`${workflowName} job "${jobName}" step ${index + 1} uses unpinned action: ${ref}`)
      }
      if (ref.startsWith('oven-sh/setup-bun@')) {
        const withBlock = typeof step.with === 'object' && step.with !== null
          ? step.with as Record<string, unknown>
          : undefined
        const bunVersion = withBlock?.['bun-version']
        if (typeof bunVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(bunVersion.trim())) {
          throw new Error(`${workflowName} job "${jobName}" step ${index + 1} must pin an explicit bun-version`)
        }
      }
    }
  }
}

function assertNoRestatedChecks(
  jobs: Record<string, WorkflowJob>,
  workflowName: string,
  alias: string,
  restated: readonly string[],
): void {
  for (const [jobName, job] of Object.entries(jobs)) {
    for (const segment of runSegmentsOf(job)) {
      for (const command of restated) {
        if (restates(segment, command)) {
          throw new Error(`${workflowName} job "${jobName}" restates "${command}" instead of calling "${alias}"`)
        }
      }
      if (DIRECT_HARNESS_PATH.test(segment)) {
        throw new Error(`${workflowName} job "${jobName}" invokes a .harness path directly; call "${alias}"`)
      }
    }
  }
}

export function assertGroupCoverage(
  groups: Readonly<Record<string, readonly string[]>>,
  checkIds: readonly string[],
): void {
  const known = new Set(checkIds)
  const covered = new Set<string>()
  for (const [groupName, members] of Object.entries(groups)) {
    if (members.length === 0) throw new Error(`group "${groupName}" has no checks`)
    for (const id of members) {
      if (!known.has(id)) throw new Error(`group "${groupName}" references unknown check "${id}"`)
      covered.add(id)
    }
  }
  for (const id of checkIds) {
    if (!covered.has(id)) throw new Error(`check "${id}" does not belong to any group`)
  }
}

// CI parity is structural, so it parses real YAML nodes. The alias is the only
// permitted composition point: any restated check step means CI and local can drift again.
export function assertCiParity(
  document: WorkflowDocument,
  options: CiParityOptions = {},
): CiParityResult {
  const alias = options.alias ?? 'pnpm run check'
  const packCommand = options.packCommand ?? 'pnpm run test:pack'
  const restated = options.restated ?? []

  const jobs = document.jobs
  if (jobs === undefined) throw new Error('ci.yml has no jobs object')
  assertPinnedActions(document, 'ci.yml')
  if (options.groups !== undefined && options.checkIds !== undefined) {
    assertGroupCoverage(options.groups, options.checkIds)
  }

  const checkJob = jobs.check
  if (checkJob === undefined) throw new Error('ci.yml has no "check" job')
  const checkSegments = assertGateJob(checkJob, 'ci.yml', 'check')
  const aliasSegments = checkSegments.filter((segment) => segment === alias)
  if (aliasSegments.length !== 1) {
    throw new Error(`ci.yml check job must invoke "${alias}" exactly once; found ${aliasSegments.length}`)
  }
  // If any job invokes `--group <name>`, assert every invoked group is declared in the registry.
  if (options.groups !== undefined) {
    for (const [jobName, job] of Object.entries(jobs)) {
      for (const segment of runSegmentsOf(job)) {
        const match = /--group\s+(\S+)/.exec(segment)
        if (match !== null) {
          const invokedGroup = match[1] ?? ''
          if (!Object.hasOwn(options.groups, invokedGroup)) {
            throw new Error(`ci.yml job "${jobName}" invokes unknown group "${invokedGroup}"`)
          }
        }
      }
    }
  }

  const packJob = jobs.pack
  if (packJob === undefined) throw new Error('ci.yml has no separate "pack" job')
  const packSegments = assertGateJob(packJob, 'ci.yml', 'pack')
  if (!packSegments.includes(packCommand)) {
    throw new Error(`ci.yml pack job must invoke "${packCommand}"`)
  }

  assertNoRestatedChecks(jobs, 'ci.yml', alias, restated)

  return { checkJob, packJob, jobs: Object.keys(jobs) }
}

export function assertReleaseParity(
  document: WorkflowDocument,
  options: ReleaseParityOptions = {},
): { gateJob: WorkflowJob; jobs: string[] } {
  const alias = options.alias ?? 'pnpm run check'
  const packCommand = options.packCommand ?? 'pnpm run test:pack'
  const restated = options.restated ?? []

  const jobs = document.jobs
  if (jobs === undefined) throw new Error('release.yml has no jobs object')
  assertPinnedActions(document, 'release.yml')

  const gateJob = jobs.gate
  if (gateJob === undefined) throw new Error('release.yml has no "gate" job')
  assertGateNode(gateJob, 'release.yml job "gate"')
  for (const [index, step] of stepsOf(gateJob, 'release.yml', 'gate').entries()) {
    assertGateNode(step, `release.yml job "gate" step ${index + 1}`)
  }
  const gateSegments = runSegmentsOf(gateJob)
  const aliasSegments = gateSegments.filter((segment) => segment === alias)
  if (aliasSegments.length !== 1) {
    throw new Error(`release.yml gate job must invoke "${alias}" exactly once; found ${aliasSegments.length}`)
  }
  if (!gateSegments.includes(packCommand)) {
    throw new Error(`release.yml gate job must invoke "${packCommand}"`)
  }

  assertNoRestatedChecks(jobs, 'release.yml', alias, restated)

  return { gateJob, jobs: Object.keys(jobs) }
}
