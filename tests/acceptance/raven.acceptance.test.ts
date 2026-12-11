import { describe, expect, it, vi } from 'vitest'

import {
  acceptanceBattle,
  acceptanceCandidates,
  acceptanceSkeleton,
  claim,
  createHarness,
  source,
  structureAnalysisClaim,
  structureInsight,
  structureInsightText,
} from './acceptance-harness.js'

describe('Raven end-to-end acceptance', () => {
  it('progressively researches, exposes an early Artifact, accepts correction, and refines the same Task', async () => {
    const fetch = vi.fn(async ({ url }: { url: string }) => ({
      url,
      statusCode: 200,
      body: {
        kind: 'text' as const,
        content: 'Exact evidence excerpt for S1. Exact evidence excerpt for S2.',
      },
    }))
    const raven = createHarness({ fetch })

    const started = await raven.run({
      action: 'start',
      outcome: 'research',
      request: 'Compare two documented durability approaches and recommend one.',
    })
    const early = await raven.run({
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'analyze',
      summary: 'Early useful finding from the first primary source; research continues.',
      artifact: 'Approach A acknowledges only durable appends [@S1]. The comparison remains provisional.',
      sources: [source('S1', 'approach-a')],
      claims: [claim('C1', 'S1', 'Approach A acknowledges only durable appends.')],
    })

    expect(early.status).toBe('active')
    expect(early.state.verification).toBeNull()
    expect(early.state.sources).toHaveLength(1)
    expect(early.renderedArtifact).toContain('Approach A acknowledges only durable appends')
    expect(fetch).toHaveBeenCalledTimes(1)

    const broader = await raven.run({
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A comparative draft after the second independent source.',
      artifact: 'Approach A acknowledges durable appends [@S1]. Approach B documents asynchronous acknowledgement [@S2].',
      sources: [source('S2', 'approach-b')],
      claims: [claim('C2', 'S2', 'Approach B documents asynchronous acknowledgement.')],
    })
    const steered = await raven.run({
      action: 'steer',
      taskId: started.state.taskId,
      correction: 'Keep the same Task, but prioritize crash recovery over throughput.',
    })
    const refined = await raven.run({
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'refine',
      summary: 'The same comparison revised around the user correction.',
      artifact: 'For crash recovery, Approach A has the stronger documented guarantee [@S1]; Approach B remains asynchronous [@S2].',
    })
    const completed = await raven.run({
      action: 'complete',
      taskId: started.state.taskId,
      artifact: 'For crash recovery, Approach A has the stronger documented guarantee [@S1]; Approach B remains asynchronous [@S2].',
    })

    expect(broader.state.taskId).toBe(started.state.taskId)
    expect(steered.state.taskId).toBe(started.state.taskId)
    expect(refined.state.taskId).toBe(started.state.taskId)
    expect(completed.state.taskId).toBe(started.state.taskId)
    expect(refined.state.steeringRevision).toBe(1)
    expect(refined.state.checkpoints.at(-1)?.steeringRevision).toBe(1)
    expect(completed.status).toBe('completed')
    expect(completed.state.checkpoints).toHaveLength(4)
    expect(fetch).toHaveBeenCalledTimes(7)
  })

  it('turns evidence into inspectable competing Insight Candidates with defensible analysis lineage', async () => {
    const fetch = vi.fn(async ({ url }: { url: string }) => ({
      url,
      statusCode: 200,
      body: { kind: 'text' as const, content: 'Exact evidence excerpt for S1. Exact evidence excerpt for S2.' },
    }))
    const raven = createHarness({ fetch })
    const started = await raven.run({
      action: 'start', outcome: 'research', request: 'Explain what follows from two timing constraints.',
    })
    const evidence = await raven.run({
      action: 'checkpoint', taskId: started.state.taskId, stage: 'read',
      summary: 'Two source observations before interpretation.',
      artifact: 'The first record reports delayed settlement [@S1]. The second reports short review windows [@S2].',
      sources: [source('S1', 'delayed-settlement'), source('S2', 'short-review')],
      claims: [
        claim('C1', 'S1', 'The first record reports delayed settlement.'),
        claim('C2', 'S2', 'The second record reports short review windows.'),
      ],
    })
    const debt = await raven.run({
      action: 'synthesize', taskId: started.state.taskId, scope: 'Interpretation section',
      purpose: 'synthesis', claimIds: ['C1', 'C2'], insights: [],
    })
    expect(debt.state.syntheses.at(-1)).toMatchObject({ summaryDebt: 'high' })
    expect(debt.issues.join(' ')).toContain('summary debt')

    const insightText = 'Short review windows may reward visible activity before delayed outcomes can be observed.'
    const assumption = 'Reviewers optimize decisions around outcomes visible inside the review window.'
    const synthesized = await raven.run({
      action: 'synthesize', taskId: started.state.taskId, scope: 'Interpretation section',
      purpose: 'synthesis', claimIds: ['C1', 'C2'], insights: [
        {
          insightId: 'I1', text: insightText, kind: 'explanation', pattern: 'incentive-mismatch',
          claimIds: ['C1', 'C2'], assumptions: [assumption], confidence: 'medium',
          rationale: 'The timing mismatch supplies a mechanism connecting the two observations.',
          wouldChangeMind: 'Evidence that reviews routinely use outcomes collected after settlement.',
          competesWith: ['I2'],
        },
        {
          insightId: 'I2',
          text: 'The same timing pattern may reflect measurement cost rather than strategic incentives.',
          kind: 'hypothesis', pattern: 'alternative-causal-mechanism', claimIds: ['C1', 'C2'],
          assumptions: ['Long-horizon outcomes are materially more expensive to measure.'], confidence: 'low',
          rationale: 'Measurement cost explains the observations without assuming strategic behavior.',
          wouldChangeMind: 'Evidence that long-horizon outcomes are cheap, collected, and deliberately ignored.',
          competesWith: ['I1'],
        },
      ],
    })
    expect(synthesized.state.insightCandidates.map(item => item.insightId)).toEqual(['I1', 'I2'])
    expect(synthesized.state.syntheses.at(-1)).toMatchObject({ summaryDebt: 'none' })

    await expect(raven.run({
      action: 'checkpoint', taskId: started.state.taskId, stage: 'analyze', summary: 'Invalid fact promotion.',
      artifact: 'Short review windows reward visible activity [@S1].',
      claims: [{
        claimId: 'BAD', text: insightText, kind: 'external', importance: 'material', disposition: 'supported',
        sourceIds: ['S1'], insightId: 'I1', derivedFromClaimIds: ['C1', 'C2'], assumptions: [assumption],
      }],
    })).rejects.toThrow(/cannot be promoted as external fact/)

    const analyzed = await raven.run({
      action: 'checkpoint', taskId: started.state.taskId, stage: 'analyze',
      summary: 'One interpretation adopted with lineage while its alternative remains visible.',
      artifact: `The records report delayed settlement [@S1] and short review windows [@S2]. ${insightText}`,
      claims: [{
        claimId: 'A1', text: insightText, kind: 'analysis', importance: 'material', disposition: 'qualified',
        sourceIds: [], insightId: 'I1', derivedFromClaimIds: ['C1', 'C2'], assumptions: [assumption],
      }],
    })

    expect(analyzed.renderedArtifact).toContain('**C1** (source says)')
    expect(analyzed.renderedArtifact).toContain('## Analysis lineage')
    expect(analyzed.renderedArtifact).toContain('Raven inference from C1, C2')
    expect(analyzed.renderedArtifact).toContain('alternative I2 remains a candidate')
    expect(analyzed.state.claims.find(item => item.claimId === 'A1')).toMatchObject({
      kind: 'analysis', insightId: 'I1', derivedFromClaimIds: ['C1', 'C2'], assumptions: [assumption],
    })
    expect(evidence.state.insightCandidates).toEqual([])
    const prompt = String(raven.sections.find(section => section.name === 'tool:raven-task')?.text)
    expect(prompt).toContain('Epistemic layers')
    expect(prompt).toContain('There is no material boolean, context kind, id alias, or objective field')
    expect(prompt).toContain('there is no objective field')
    expect(prompt).toContain('locate and inspect the available files')
    expect(prompt).toContain('there is no early-draft or complete stage')
    expect(prompt).toContain('there are no allowedOrigins, allowedLocalRoots')
    expect(prompt).toContain('llmWikiRoots contain absolute file: or llm-wiki: URIs')
    expect(prompt).toContain('never rewrite that file identity as llm-wiki:// or call an MCP tool for it')
    expect(prompt).toContain('inspect a non-web Source in one run_code and register it in a later raven_task or raven_workspace call')
    expect(prompt).toContain('Every battle entry contains candidateId')
    expect(prompt).toContain('battle is an array, not an object')
    expect(prompt).toContain('there is no tradeoffs field')
    expect(prompt).toContain('there are no alternatives or reversalEvidence fields')
    expect(prompt).toContain('do not make it grounding-required by habit')
    expect(prompt).toContain('Do not send a final-looking user answer while the Raven Task is still active')
    expect(prompt).toContain('Raven infers Y from A, B, and C')
    expect(prompt).toContain('alternative causal mechanisms')
    expect(prompt).toContain('Summary debt')
    expect(prompt).toContain('Structure Studio')
    expect(prompt).toContain('collaboration, not an approval gate')
    expect(prompt).toContain('conditional <raven_structure_studio> instructions')
    expect(prompt).not.toContain('Battle the Candidates before involving the user')
    expect(prompt).toContain('Do not force action=synthesize onto trivial writing')
    expect(prompt).toContain('one selected section at a time')
    expect(prompt).toContain('conditional <raven_drafting> instructions')
    expect(prompt).toContain('candidate material, never evidence or corroboration')
  })

  it('selects or hybridizes evidence-linked argument architectures before prose while preserving autonomous and skip paths', async () => {
    const fetch = vi.fn(async ({ url }: { url: string }) => ({
      url,
      statusCode: 200,
      body: { kind: 'text' as const, content: 'Exact evidence excerpt for S1.' },
    }))
    const collaborative = createHarness({ fetch })
    const started = await collaborative.run({
      action: 'start', outcome: 'general-writing', grounding: 'optional', structureMode: 'collaborative',
      request: 'Write a long-form argument about why organizations reward visible activity.',
    })
    await collaborative.run({
      action: 'checkpoint', taskId: started.state.taskId, stage: 'analyze',
      summary: 'Evidence the argument architectures must explain.',
      artifact: 'Observed incentives reward visible short-term activity [@S1].',
      sources: [source('S1', 'structure-studio')],
      claims: [claim('C1', 'S1', 'Observed incentives reward visible short-term activity.')],
    })
    await collaborative.run({
      action: 'synthesize', taskId: started.state.taskId, scope: 'Argument mechanism',
      purpose: 'synthesis', claimIds: ['C1'], insights: [structureInsight],
    })
    await collaborative.run({
      action: 'checkpoint', taskId: started.state.taskId, stage: 'analyze',
      summary: 'Promoted one defensible insight before structural exploration.',
      artifact: `Observed incentives reward visible short-term activity [@S1]. ${structureInsightText}`,
      claims: [structureAnalysisClaim],
    })
    await expect(collaborative.run({
      action: 'draft', taskId: started.state.taskId, instruction: 'Draft the opening.',
    })).rejects.toThrow(/selected argument architecture/)

    const collaborativeCandidates = acceptanceCandidates()
    const structured = await collaborative.run({
      action: 'structure', taskId: started.state.taskId,
      candidates: collaborativeCandidates, battle: acceptanceBattle(collaborativeCandidates),
      recommendation: {
        kind: 'hybrid', candidateIds: ['SK1', 'SK2'],
        rationale: 'Use incentive timing as the mechanism and measurement cost as its boundary condition.',
      },
    })
    expect(new Set(structured.state.structureRounds[0]?.candidates.map(item => item.skeleton.frame)).size).toBe(2)
    expect(new Set(structured.state.structureRounds[0]?.candidates.map(item => item.skeleton.thesis)).size).toBe(2)
    expect(structured.state.structureRounds[0]?.battle).toHaveLength(2)

    const hybrid = acceptanceSkeleton({
      frame: 'Incentive timing and observability cost reinforce one operating system.',
      thesis: 'Activity bias persists when short review windows and costly outcome measurement reinforce each other.',
      reasoningFlow: ['Establish the timing gap.', 'Add measurement cost as its boundary.', 'Derive the joint intervention.'],
      readerTakeaway: 'Change evaluation timing and outcome observability together.',
    })
    const selected = await collaborative.run({
      action: 'select-structure', taskId: started.state.taskId, chosenBy: 'user',
      candidateIds: ['SK1', 'SK2'], hybrid,
      rationale: 'The user combined the strongest mechanism with its most important boundary condition.',
    })
    expect(selected.state.selectedSkeleton).toMatchObject({
      kind: 'hybrid', chosenBy: 'user', candidateIds: ['SK1', 'SK2'],
      skeleton: {
        thesis: hybrid.thesis,
        sections: [{
          claimIds: ['C1', 'A1'],
          insightIds: ['I1'],
          evidenceNeeds: [expect.stringContaining('Longitudinal evidence')],
          counterarguments: [{ text: expect.stringContaining('Measurement cost') }],
        }],
      },
    })
    const drafted = await collaborative.run({
      action: 'checkpoint', taskId: started.state.taskId, stage: 'draft',
      summary: 'Prose constrained by the selected hybrid architecture.',
      artifact: 'Observed incentives reward visible short-term activity [@S1].',
    })
    expect(drafted.status).toBe('active')
    const redirected = await collaborative.run({
      action: 'steer', taskId: started.state.taskId,
      correction: 'Redirect the argument to a skeptical board audience.', structureMode: 'collaborative',
    })
    expect(redirected.state.selectedSkeleton).toBeNull()

    const autonomous = createHarness()
    const delegated = await autonomous.run({
      action: 'start', outcome: 'general-writing', grounding: 'none', structureMode: 'autonomous',
      request: 'Choose the strongest architecture yourself for a long-form essay.',
    })
    const premise = await autonomous.run({
      action: 'checkpoint', taskId: delegated.state.taskId, stage: 'analyze',
      summary: 'A context Claim for autonomous structure.', artifact: 'Visible activity dominates operating attention.',
      claims: [{
        claimId: 'C1', text: 'Visible activity dominates operating attention.', kind: 'analysis',
        importance: 'context', disposition: 'supported', sourceIds: [],
      }],
    })
    await autonomous.run({
      action: 'synthesize', taskId: delegated.state.taskId, scope: 'Autonomous mechanism',
      purpose: 'synthesis', claimIds: ['C1'], insights: [structureInsight],
    })
    const promoted = await autonomous.run({
      action: 'checkpoint', taskId: delegated.state.taskId, stage: 'analyze',
      summary: 'Promoted one insight for autonomous structure.',
      artifact: `Visible activity dominates operating attention. ${structureInsightText}`,
      claims: [structureAnalysisClaim],
    })
    const autonomousCandidates = acceptanceCandidates()
    const autoStructured = await autonomous.run({
      action: 'structure', taskId: delegated.state.taskId,
      candidates: autonomousCandidates, battle: acceptanceBattle(autonomousCandidates),
      recommendation: { kind: 'candidate', candidateIds: ['SK1'], rationale: 'It explains the mechanism most directly.' },
    })
    expect(autoStructured.state.taskId).toBe(premise.state.taskId)
    expect(autoStructured.state.taskId).toBe(promoted.state.taskId)
    const autoSelected = await autonomous.run({
      action: 'select-structure', taskId: delegated.state.taskId, chosenBy: 'raven',
      candidateIds: ['SK1'], rationale: 'Raven selected the strongest explanatory architecture.',
    })
    expect(autoSelected.state.selectedSkeleton).toMatchObject({ kind: 'candidate', chosenBy: 'raven' })

    const lightweight = createHarness()
    const skipped = await lightweight.run({
      action: 'start', outcome: 'general-writing', grounding: 'none', structureMode: 'skip',
      request: 'Rewrite this two-sentence release note.',
    })
    const quickDraft = await lightweight.run({
      action: 'checkpoint', taskId: skipped.state.taskId, stage: 'draft',
      summary: 'Lightweight rewrite.', artifact: 'The release rolls out tomorrow.',
    })
    expect(quickDraft.state.structureRounds).toEqual([])
    expect(quickDraft.state.selectedSkeleton).toBeNull()
  })

  it('supports general writing without forcing external evidence', async () => {
    const raven = createHarness()
    const started = await raven.run({
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Summarize the supplied release note for engineering managers.',
    })
    const draft = await raven.run({
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A concise manager-facing draft.',
      artifact: 'We will roll out the supplied change in two controlled steps.',
    })
    const completed = await raven.run({
      action: 'complete',
      taskId: started.state.taskId,
      artifact: 'We will roll out the supplied change in two controlled steps.',
    })

    expect(draft.renderedArtifact).toContain('controlled steps')
    expect(completed.status).toBe('completed')
    expect(completed.state.outcome).toBe('general-writing')
    expect(completed.state.insightCandidates).toEqual([])
    expect(completed.state.syntheses).toEqual([])
  })

  it('supports academic writing with traceable real Source identities', async () => {
    const fetch = vi.fn(async ({ url }: { url: string }) => ({
      url,
      statusCode: 200,
      body: { kind: 'html' as const, content: '<p>Exact evidence excerpt for P1.</p>' },
    }))
    const raven = createHarness({ fetch })
    const started = await raven.run({
      action: 'start',
      outcome: 'academic-writing',
      request: 'Draft a literature paragraph from an inspected paper.',
    })
    const draft = await raven.run({
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A source-grounded academic paragraph.',
      artifact: 'The paper distinguishes durable from asynchronous acknowledgement [@P1].',
      sources: [source('P1', 'paper-one')],
      claims: [claim('PC1', 'P1', 'The paper distinguishes durable from asynchronous acknowledgement.')],
    })
    const completed = await raven.run({
      action: 'complete',
      taskId: started.state.taskId,
      artifact: 'The paper distinguishes durable from asynchronous acknowledgement [@P1].',
    })

    expect(draft.renderedArtifact).toContain('[Primary evidence P1](https://evidence.test/paper-one)')
    expect(completed.status).toBe('completed')
    expect(completed.state.claims[0]?.sourceIds).toEqual(['P1'])
  })

})
