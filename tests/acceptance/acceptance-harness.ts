import { createHash } from 'node:crypto'

import { apply } from '../../src/plugin.js'
import type { RavenConfig } from '../../src/config.js'
import type { RavenTaskState } from '../../src/domain.js'
import type { RavenWorkspaceFile, RavenWorkspaceResult } from '../../src/workspace.js'

interface ToolValue {
  readonly kind: 'raven-task-result'
  readonly status: string
  readonly state: RavenTaskState
  readonly issues: readonly string[]
  readonly renderedArtifact?: string
}

interface CapturedTool<T = unknown> {
  readonly name: string
  readonly parameters: Record<string, unknown>
  execute(args: unknown, exec: unknown): Promise<T>
}

interface PreStepDecision {
  readonly kind: 'enter' | 'reject'
  readonly messages: readonly { readonly content: readonly { readonly type: string; readonly text?: string }[] }[]
}

type PreStep = (event: { agent: unknown }, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>

export function createHarness(web?: {
  fetch(request: { url: string }, signal?: AbortSignal): Promise<{
    url: string
    statusCode: number
    body: { kind: 'html' | 'text'; content: string }
  }>
}, config: RavenConfig = {}, options: { readonly agentId?: string } = {}) {
  const tools = new Map<string, CapturedTool>()
  let preStep: PreStep | undefined
  const sections: Array<Record<string, unknown>> = []
  const ctx = {
    tools: {
      register(definition: CapturedTool) {
        tools.set(definition.name, definition)
        return () => undefined
      },
    },
    systemPrompt: {
      section(definition: Record<string, unknown>) {
        sections.push(definition)
        return () => undefined
      },
    },
    inject() {
      return () => undefined
    },
    get(name: string) {
      return name === 'web' ? web : undefined
    },
    on(event: string, listener: unknown) {
      if (event === 'agent/pre-step') preStep = listener as PreStep
      return () => undefined
    },
  }
  apply(ctx as never, { sourceNetworkPolicy: 'unrestricted', ...config })
  const registeredTool = tools.get('raven_task') as CapturedTool<ToolValue> | undefined
  const workspaceTool = tools.get('raven_workspace') as CapturedTool<RavenWorkspaceResult> | undefined
  if (registeredTool === undefined || workspaceTool === undefined) throw new Error('Raven tools did not register')
  const agent = { id: options.agentId ?? 'acceptance-session', session: { events: [] as unknown[] } }
  const signal = new AbortController().signal
  return {
    sections,
    tool: registeredTool,
    recordInspection: (inspection: { callId: string; name: string; arguments: unknown; text: string; meta?: unknown }) => {
      agent.session.events.push(
        { type: 'tool/call', data: { callId: inspection.callId, name: inspection.name, arguments: JSON.stringify(inspection.arguments) } },
        {
          type: 'tool/result',
          data: {
            message: {
              source: { callId: inspection.callId },
              content: [{
                type: 'tool-result',
                toolCallId: inspection.callId,
                content: [{ type: 'text', text: inspection.text }],
              }],
            },
            ...(inspection.meta === undefined ? {} : { meta: inspection.meta }),
          },
        },
      )
    },
    clearInspections: () => { agent.session.events.length = 0 },
    run: (args: unknown) => registeredTool.execute(args, { agent, signal }),
    runWorkspace: (args: unknown) => workspaceTool.execute(args, { agent, signal }),
    context: async () => {
      if (preStep === undefined) throw new Error('Raven pre-step hook did not register')
      const decision = await preStep({ agent }, async () => ({ kind: 'enter', messages: [] }))
      return decision.messages.flatMap(message => message.content)
        .filter(part => part.type === 'text')
        .map(part => part.text ?? '')
        .join('\n')
    },
  }
}

export function applyWorkspacePlan(files: Map<string, string>, result: RavenWorkspaceResult): void {
  for (const page of result.pages) {
    const precondition = result.preconditions.find(item => item.path === page.path)
    if (precondition === undefined) throw new Error(`missing precondition for ${page.path}`)
    const current = files.get(page.path)
    const observed = current === undefined
      ? 'absent'
      : `sha256:${createHash('sha256').update(current).digest('hex')}`
    if (observed !== precondition.expected) throw new Error(`stale plan for ${page.path}`)
    files.set(page.path, page.content)
  }
  if (result.logEntry !== undefined) {
    const marker = /<!-- raven-workspace-op:[a-f0-9]+ -->/.exec(result.logEntry)?.[0]
    const log = files.get('wiki/log.md') ?? ''
    if (marker === undefined || !log.includes(marker)) files.set('wiki/log.md', log + result.logEntry)
  }
}

export function workspaceFiles(files: ReadonlyMap<string, string>): RavenWorkspaceFile[] {
  return Array.from(files, ([path, content]) => ({ path, content }))
}

export const source = (sourceId: string, suffix: string) => ({
  sourceId,
  url: `https://evidence.test/${suffix}`,
  title: `Primary evidence ${sourceId}`,
  locator: `Section ${sourceId}`,
  excerpt: `Exact evidence excerpt for ${sourceId}`,
  role: 'primary',
  sourceFamily: `family-${sourceId}`,
})

export const claim = (claimId: string, sourceId: string, text: string) => ({
  claimId,
  text,
  kind: 'external',
  importance: 'material',
  disposition: 'supported',
  sourceIds: [sourceId],
})

export const structureInsightText = 'Short evaluation windows may make visible activity crowd out delayed outcomes.'
export const structureInsight = {
  insightId: 'I1',
  text: structureInsightText,
  kind: 'explanation',
  pattern: 'incentive-mismatch',
  claimIds: ['C1'],
  assumptions: ['Evaluation decisions privilege outcomes visible inside the review window.'],
  rationale: 'The mechanism connects the observed activity reward to a later outcome deficit.',
  wouldChangeMind: 'Evidence that evaluation decisions consistently use delayed outcome measures.',
  confidence: 'medium',
}
export const structureAnalysisClaim = {
  claimId: 'A1',
  text: structureInsightText,
  kind: 'analysis',
  importance: 'material',
  disposition: 'qualified',
  sourceIds: [],
  insightId: 'I1',
  derivedFromClaimIds: ['C1'],
  assumptions: structureInsight.assumptions,
}

export const acceptanceSkeleton = (overrides: Record<string, unknown> = {}) => ({
  frame: 'Incentive timing explains why visible activity crowds out delayed outcomes.',
  thesis: 'The apparent execution problem is primarily an incentive-horizon problem.',
  centralQuestion: 'Why do capable teams optimize for activity instead of delayed outcomes?',
  reasoningFlow: ['Establish the recurring gap.', 'Explain the timing mechanism.', 'Derive the intervention.'],
  sections: [{
    sectionId: 'mechanism',
    title: 'The operating mechanism',
    purpose: 'Connect review timing to the behavior it rewards.',
    claimIds: ['C1', 'A1'],
    insightIds: ['I1'],
    evidenceNeeds: ['Longitudinal evidence separating short activity from delayed outcomes.'],
    counterarguments: [{
      text: 'Measurement cost may explain the pattern without an incentive mechanism.',
      claimIds: ['C1', 'A1'],
      insightIds: ['I1'],
    }],
  }],
  unresolvedWeaknesses: ['The interaction with measurement cost remains unresolved.'],
  readerTakeaway: 'Change the evaluation horizon before demanding different behavior.',
  ...overrides,
})

export const acceptanceCandidates = () => [{
  candidateId: 'SK1',
  label: 'Incentive horizon',
  skeleton: acceptanceSkeleton(),
}, {
  candidateId: 'SK2',
  label: 'Measurement bottleneck',
  skeleton: acceptanceSkeleton({
    frame: 'Measurement infrastructure explains why delayed outcomes disappear from decisions.',
    thesis: 'The apparent execution problem is primarily an observability-cost problem.',
    centralQuestion: 'What becomes rational when long-horizon outcomes are expensive to observe?',
    reasoningFlow: ['Map cheap measures.', 'Explain attention allocation.', 'Derive the observability intervention.'],
    sections: [{
      sectionId: 'measurement',
      title: 'The observability bottleneck',
      purpose: 'Show how measurement cost narrows what decision makers can reward.',
      claimIds: ['C1', 'A1'],
      insightIds: ['I1'],
      evidenceNeeds: ['Cost and latency data for delayed-outcome measurement.'],
      counterarguments: [{
        text: 'Decision makers may ignore delayed measures even when those measures are cheap.',
        claimIds: ['C1', 'A1'],
        insightIds: ['I1'],
      }],
    }],
    unresolvedWeaknesses: ['Measurement cost is not quantified in the current record.'],
    readerTakeaway: 'Build observability before treating behavior as an incentive failure.',
  }),
}]

export const acceptanceBattle = (items = acceptanceCandidates()) => items.map((candidate, index) => ({
  candidateId: candidate.candidateId,
  explainsBetter: [`Explains causal mechanism ${index + 1}.`],
  failsToExplain: [`Leaves boundary ${index + 1} unresolved.`],
  conventionalWisdom: [`Risks repeating prescription ${index + 1}.`],
  evidenceRequired: [`Needs discriminating evidence ${index + 1}.`],
  assumptions: [`Depends on assumption ${index + 1}.`],
  nonObviousInsights: [`Surfaces implication ${index + 1}.`],
  mergeableElements: [`Contributes a section to a stronger hybrid.`],
}))

