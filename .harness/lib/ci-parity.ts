import { parse } from 'yaml'

export interface WorkflowStep {
  name?: unknown
  run?: unknown
  if?: unknown
  'continue-on-error'?: unknown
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
}

export interface CiParityResult {
  checkJob: WorkflowJob
  packJob: WorkflowJob
  jobs: string[]
}

export function parseWorkflow(source: string): WorkflowDocument {
  return parse(source) as WorkflowDocument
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

function stepsOf(job: WorkflowJob, jobName: string): WorkflowStep[] {
  if (job.steps === undefined || !Array.isArray(job.steps)) {
    throw new Error(`ci.yml job "${jobName}" has no steps array`)
  }
  return job.steps
}

function runSegmentsOf(job: WorkflowJob): string[] {
  if (!Array.isArray(job.steps)) return []
  return job.steps.flatMap((step) => (
    typeof step.run === 'string' ? splitCommandSegments(step.run) : []
  ))
}

function assertSingleCommandStep(step: WorkflowStep, jobName: string): void {
  if (typeof step.run !== 'string') return
  const segments = splitCommandSegments(step.run)
  if (segments.length !== 1) {
    throw new Error(`ci.yml job "${jobName}" step "${String(step.name ?? 'run')}" must contain exactly one command; found ${segments.length}`)
  }
}

function assertGateJob(job: WorkflowJob, jobName: string): string[] {
  assertGateNode(job, `ci.yml job "${jobName}"`)
  for (const [index, step] of stepsOf(job, jobName).entries()) {
    assertGateNode(step, `ci.yml job "${jobName}" step ${index + 1}`)
    assertSingleCommandStep(step, jobName)
  }
  return runSegmentsOf(job)
}

function restates(segment: string, command: string): boolean {
  return segment === command || segment.startsWith(`${command} `)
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

  const checkJob = jobs.check
  if (checkJob === undefined) throw new Error('ci.yml has no "check" job')
  const checkSegments = assertGateJob(checkJob, 'check')
  const aliasSegments = checkSegments.filter((segment) => segment === alias)
  if (aliasSegments.length !== 1) {
    throw new Error(`ci.yml check job must invoke "${alias}" exactly once; found ${aliasSegments.length}`)
  }

  const packJob = jobs.pack
  if (packJob === undefined) throw new Error('ci.yml has no separate "pack" job')
  const packSegments = assertGateJob(packJob, 'pack')
  if (!packSegments.includes(packCommand)) {
    throw new Error(`ci.yml pack job must invoke "${packCommand}"`)
  }

  for (const [jobName, job] of Object.entries(jobs)) {
    for (const segment of runSegmentsOf(job)) {
      for (const command of restated) {
        if (restates(segment, command)) {
          throw new Error(`ci.yml job "${jobName}" restates "${command}" instead of calling "${alias}"`)
        }
      }
      if (segment.includes('.harness')) {
        throw new Error(`ci.yml job "${jobName}" invokes a .harness path directly; call "${alias}"`)
      }
    }
  }

  return { checkJob, packJob, jobs: Object.keys(jobs) }
}
