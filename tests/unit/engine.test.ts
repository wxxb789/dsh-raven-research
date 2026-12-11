import { describe, expect, it, vi } from 'vitest'

import { createRavenEngine } from '../../src/engine.js'
import type { SourceCheckRequest, SourceVerifier } from '../../src/domain.js'

const signal = new AbortController().signal
const now = () => '2026-08-16T16:00:00.000Z'
const sourceVerifier: SourceVerifier = {
  verify: async sources => sources.map(source => ({
    sourceId: source.sourceId,
    status: 'reachable',
    checkedAt: now(),
    statusCode: 200,
    resolvedUrl: source.url,
  })),
}

describe('Raven task engine', () => {
  it('rejects unknown action and nested evidence fields at the runtime boundary', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    await expect(engine.dispatch(null, {
      action: 'dance',
      unexpected: true,
    }, { sessionId: 'session-unknown-action', signal })).rejects.toThrow('Unsupported Raven action: dance')
    await expect(engine.dispatch(null, {
      action: 'start',
      outcome: 'learning',
      grounding: 'none',
      request: 'Reject an unknown root key.',
      unexpected: true,
    }, { sessionId: 'session-unknown-root', signal })).rejects.toThrow('unknown field')

    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Reject an unknown Source key.',
    }, { sessionId: 'session-unknown-source', signal })
    await expect(engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'Unknown Source field.',
      artifact: 'Unknown field claim [@UNKNOWN1].',
      sources: [{
        sourceId: 'UNKNOWN1',
        url: 'https://example.test/unknown',
        title: 'Unknown source',
        locator: 'Section 1',
        excerpt: 'unknown field excerpt',
        role: 'primary',
        unexpected: true,
      }],
      claims: [{
        claimId: 'UNKNOWN-C1',
        text: 'Unknown field claim.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['UNKNOWN1'],
      }],
    }, { sessionId: 'session-unknown-source', signal })).rejects.toThrow('unknown field')
  })

  it('lets a refused Source be repaired under its own ID, and never a confirmed one', async () => {
    // The verifier refuses the first excerpt and accepts the repaired one, which
    // is the loop the mismatch guidance actually asks the agent to run.
    const seen: string[] = []
    const verifier: SourceVerifier = {
      verify: async (sources: readonly SourceCheckRequest[]) => sources.map((source) => {
        seen.push(source.excerpt)
        return source.excerpt === 'the passage as it truly reads'
          ? { sourceId: source.sourceId, status: 'reachable' as const, checkedAt: now(), statusCode: 200, resolvedUrl: source.url }
          : {
              sourceId: source.sourceId,
              status: 'failed' as const,
              checkedAt: now(),
              statusCode: 200,
              resolvedUrl: source.url,
              detail: 'recorded excerpt diverges from the retrieved source',
            }
      }),
    }
    const engine = createRavenEngine({ now, sourceVerifier: verifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Repair a mistyped excerpt.',
    }, { sessionId: 'session-repair', signal })
    const source = (excerpt: string) => ({
      sourceId: 'REPAIR1',
      url: 'https://example.test/repair',
      title: 'Repairable source',
      locator: 'Section 2',
      excerpt,
      role: 'primary' as const,
    })
    const claims = [{
      claimId: 'REPAIR-C1',
      text: 'The passage says what the excerpt claims.',
      kind: 'external' as const,
      importance: 'material' as const,
      disposition: 'supported' as const,
      sourceIds: ['REPAIR1'],
    }]
    const refused = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'verify',
      summary: 'Mistyped excerpt.',
      artifact: 'The passage says what the excerpt claims [@REPAIR1].',
      sources: [source('the passge as it truly reads')],
      claims,
    }, { sessionId: 'session-repair', signal })
    expect(refused.status).toBe('needs-revision')
    // A2 keeps the refused Source in state; without the repair exemption that
    // retention is what makes the URL permanently uncitable.
    expect(refused.state.sources.map(entry => entry.sourceId)).toStrictEqual(['REPAIR1'])
    expect(refused.state.sources[0]?.check.status).toBe('failed')

    const repaired = await engine.dispatch(refused.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'verify',
      summary: 'Repaired excerpt.',
      artifact: 'The passage says what the excerpt claims [@REPAIR1].',
      sources: [source('the passage as it truly reads')],
      claims,
    }, { sessionId: 'session-repair', signal })
    expect(repaired.status).toBe('active')
    expect(repaired.state.sources[0]?.excerpt).toBe('the passage as it truly reads')
    expect(repaired.state.sources[0]?.check.status).toBe('reachable')
    expect(seen).toContain('the passge as it truly reads')

    // The same rewrite against a CONFIRMED Source is substitution, not repair.
    await expect(engine.dispatch(repaired.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'verify',
      summary: 'Swap confirmed evidence.',
      artifact: 'The passage says what the excerpt claims [@REPAIR1].',
      sources: [source('something else entirely')],
      claims,
    }, { sessionId: 'session-repair', signal })).rejects.toThrow('cannot be rewritten while its check is reachable')
  })

  it('starts and reads one Raven Task through the task engine seam', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })

    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Compare two event stores using primary sources.',
    }, { sessionId: 'session-1', signal })

    expect(started.status).toBe('active')
    expect(started.state.outcome).toBe('research')
    expect(started.state.grounding).toBe('required')
    expect(started.state.revision).toBe(1)
    expect(started.state.taskId).toMatch(/^rvn-[a-f0-9]{12}-1$/)

    const inspected = await engine.dispatch(started.state, {
      action: 'status',
      taskId: started.state.taskId,
    }, { sessionId: 'session-1', signal })

    expect(inspected.status).toBe('active')
    expect(inspected.state).toBe(started.state)
  })

  it('publishes a grounded Checkpoint with mechanically rendered citations', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Explain the durability guarantee.',
    }, { sessionId: 'session-2', signal })

    const checkpoint = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'analyze',
      summary: 'An early finding while broader comparison continues.',
      artifact: 'The store acknowledges only durable appends [@S1].',
      sources: [{
        sourceId: 'S1',
        url: 'https://example.test/store',
        title: 'Primary store documentation',
        locator: 'Durability > Commits',
        excerpt: 'append resolves after the record is durable',
        role: 'primary',
        sourceFamily: 'store-docs',
      }],
      claims: [{
        claimId: 'C1',
        text: 'The store acknowledges only durable appends.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['S1'],
      }],
    }, { sessionId: 'session-2', signal })

    expect(checkpoint.status).toBe('active')
    expect(checkpoint.state.revision).toBe(2)
    expect(checkpoint.state.checkpoints).toHaveLength(1)
    expect(checkpoint.state.sources).toHaveLength(1)
    expect(checkpoint.state.claims).toHaveLength(1)
    expect(checkpoint.renderedArtifact).toContain('[Primary store documentation](https://example.test/store)')
    expect(checkpoint.renderedArtifact).toContain('## Sources')
    expect(checkpoint.renderedArtifact).toContain('## Claim trace')
    expect(checkpoint.renderedArtifact).toContain('**C1**')
  })

  it('lets an existing external Claim move from context to material without changing kind or text', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start', outcome: 'research', request: 'Reassess Claim importance as evidence develops.',
    }, { sessionId: 'session-importance', signal })
    const source = {
      sourceId: 'IMPORTANCE1',
      url: 'https://example.test/importance',
      title: 'Importance source',
      locator: 'Section 1',
      excerpt: 'the same proposition becomes material later',
      role: 'primary',
    }
    const contextual = await engine.dispatch(started.state, {
      action: 'checkpoint', taskId: started.state.taskId, stage: 'read', summary: 'Context recorded.',
      artifact: 'A contextual observation.',
      sources: [source],
      claims: [{
        claimId: 'IMPORTANCE-C1', text: 'The proposition becomes material later.', kind: 'external',
        importance: 'context', disposition: 'supported', sourceIds: ['IMPORTANCE1'],
      }],
    }, { sessionId: 'session-importance', signal })
    const material = await engine.dispatch(contextual.state, {
      action: 'checkpoint', taskId: started.state.taskId, stage: 'analyze', summary: 'Importance reassessed.',
      artifact: 'The proposition becomes material later [@IMPORTANCE1].',
      claims: [{
        claimId: 'IMPORTANCE-C1', text: 'The proposition becomes material later.', kind: 'external',
        importance: 'material', disposition: 'supported', sourceIds: ['IMPORTANCE1'],
      }],
    }, { sessionId: 'session-importance', signal })

    expect(material.status).toBe('active')
    expect(material.state.claims[0]).toMatchObject({
      claimId: 'IMPORTANCE-C1', kind: 'external', importance: 'material',
    })
  })

  it('applies a Steering Revision to the same Task without discarding Checkpoints', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      request: 'Draft an announcement.',
    }, { sessionId: 'session-3', signal })
    const firstDraft = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'First useful draft.',
      artifact: 'The first draft for engineering managers.',
    }, { sessionId: 'session-3', signal })

    const steered = await engine.dispatch(firstDraft.state, {
      action: 'steer',
      taskId: started.state.taskId,
      correction: 'Keep the Task, but make the tone direct and add a rollout date placeholder.',
    }, { sessionId: 'session-3', signal })

    expect(steered.state.taskId).toBe(started.state.taskId)
    expect(steered.state.revision).toBe(3)
    expect(steered.state.steeringRevision).toBe(1)
    expect(steered.state.steering).toEqual([{
      revision: 1,
      correction: 'Keep the Task, but make the tone direct and add a rollout date placeholder.',
      createdAt: now(),
    }])
    expect(steered.state.checkpoints).toEqual(firstDraft.state.checkpoints)
  })

  it('completes against the exact final Artifact after reopening its Sources', async () => {
    const verifier: SourceVerifier = {
      verify: vi.fn(async (sources: readonly SourceCheckRequest[]) => sources.map(source => ({
        sourceId: source.sourceId,
        status: 'reachable' as const,
        checkedAt: now(),
        statusCode: 200,
        resolvedUrl: source.url,
      }))),
    }
    const engine = createRavenEngine({ now, sourceVerifier: verifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'academic-writing',
      request: 'Draft a source-grounded literature paragraph.',
    }, { sessionId: 'session-4', signal })
    const draft = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A citable draft paragraph.',
      artifact: 'The literature reports a durable append guarantee [@P1].',
      sources: [{
        sourceId: 'P1',
        url: 'https://example.test/paper',
        title: 'Paper One',
        locator: 'p. 4',
        excerpt: 'append resolves after the record is durable',
        role: 'primary',
      }],
      claims: [{
        claimId: 'AC1',
        text: 'The literature reports a durable append guarantee.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['P1'],
      }],
    }, { sessionId: 'session-4', signal })

    const completed = await engine.dispatch(draft.state, {
      action: 'complete',
      taskId: started.state.taskId,
      artifact: 'The literature reports a durable append guarantee [@P1].',
    }, { sessionId: 'session-4', signal })

    expect(verifier.verify).toHaveBeenCalledTimes(2)
    expect(completed.status).toBe('completed')
    expect(completed.state.phase).toBe('completed')
    expect(completed.state.verification).toMatchObject({
      mode: 'remote',
      checked: 1,
      reachable: 1,
      failed: 0,
      unavailable: 0,
    })
    expect(completed.state.finalArtifactSha256).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(completed.renderedArtifact).toContain('[Paper One](https://example.test/paper)')
  })

  it('states the exact verification boundary when an Artifact contains an undeclared assertion', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start', outcome: 'research', request: 'Verify the declared fact without overstating runtime scope.',
    }, { sessionId: 'verification-scope', signal })
    const artifact = 'Grounded fact [@S1]. Unsupported invented fact with no Claim.'
    const checkpoint = await engine.dispatch(started.state, {
      action: 'checkpoint', taskId: started.state.taskId, stage: 'verify', summary: 'One declared Claim.', artifact,
      sources: [{
        sourceId: 'S1', url: 'https://example.test/declared', title: 'Declared source',
        locator: 'Finding', excerpt: 'append resolves after the record is durable', role: 'primary',
      }],
      claims: [{
        claimId: 'C1', text: 'Grounded fact.', kind: 'external', importance: 'material',
        disposition: 'supported', sourceIds: ['S1'],
      }],
    }, { sessionId: 'verification-scope', signal })
    const status = await engine.dispatch(checkpoint.state, {
      action: 'status', taskId: started.state.taskId,
    }, { sessionId: 'verification-scope', signal })
    const completed = await engine.dispatch(checkpoint.state, {
      action: 'complete', taskId: started.state.taskId, artifact,
    }, { sessionId: 'verification-scope', signal })

    expect(checkpoint.verificationScope).toEqual({
      artifactFingerprint: 'verified',
      registeredArtifactReferences: 'checked',
      undeclaredAssertions: 'not-assessed',
      semanticEntailment: 'not-assessed',
    })
    expect(status.verificationScope).toEqual(checkpoint.verificationScope)
    expect(completed.status).toBe('completed')
    expect(completed.verificationScope).toEqual(checkpoint.verificationScope)
    expect(completed.message).toContain('did not assess undeclared assertions or semantic entailment')
    expect(completed.message).not.toContain('Completed Raven Task with a verified Artifact')
    expect(completed.state.checkpoints.at(-1)?.summary).toBe('Verified registered Claim references and final Artifact bytes.')
    expect(completed.renderedArtifact).toContain('Unsupported invented fact with no Claim.')
    expect(completed.renderedArtifact?.match(/\*\*C1\*\*/g)).toHaveLength(1)
  })

  it('preserves independent work and completes with explicit limits after a partial source failure', async () => {
    const verifier: SourceVerifier = {
      verify: async (sources) => sources.map(source => source.sourceId === 'B1'
        ? {
            sourceId: source.sourceId,
            status: 'failed' as const,
            checkedAt: now(),
            statusCode: 503,
            resolvedUrl: source.url,
            detail: 'HTTP 503',
          }
        : {
            sourceId: source.sourceId,
            status: 'reachable' as const,
            checkedAt: now(),
            statusCode: 200,
            resolvedUrl: source.url,
          }),
    }
    const engine = createRavenEngine({ now, sourceVerifier: verifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Compare two vendors even if one source is unavailable.',
    }, { sessionId: 'session-5', signal })
    const failedAttempt = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'analyze',
      summary: 'An attempted comparison before the source failure was isolated.',
      artifact: 'Vendor A documents durable acknowledgement [@A1]. Vendor B claims equivalent semantics [@B1].',
      sources: [
        {
          sourceId: 'A1',
          url: 'https://example.test/vendor-a',
          title: 'Vendor A documentation',
          locator: 'Durability',
          excerpt: 'durable before acknowledgement',
          role: 'primary',
        },
        {
          sourceId: 'B1',
          url: 'https://example.test/vendor-b',
          title: 'Vendor B documentation',
          locator: 'Unavailable page',
          excerpt: 'previously retained excerpt',
          role: 'primary',
        },
      ],
      claims: [
        {
          claimId: 'A-C1',
          text: 'Vendor A documents durable acknowledgement.',
          kind: 'external',
          importance: 'material',
          disposition: 'supported',
          sourceIds: ['A1'],
        },
        {
          claimId: 'B-C1',
          text: 'Vendor B has equivalent semantics.',
          kind: 'external',
          importance: 'material',
          disposition: 'supported',
          sourceIds: ['B1'],
        },
      ],
    }, { sessionId: 'session-5', signal })
    expect(failedAttempt.status).toBe('needs-revision')
    // A2: the refused Checkpoint retains the whole submitted contribution. It used
    // to return the PRIOR state, so one unfetchable Source discarded every Source,
    // Claim, Limitation, and Artifact byte in the call.
    expect(failedAttempt.state).not.toBe(started.state)
    expect(failedAttempt.state.revision).toBe(started.state.revision + 1)
    expect(failedAttempt.state.sources.map(source => source.sourceId)).toEqual(['A1', 'B1'])
    expect(failedAttempt.state.claims.map(claim => claim.claimId)).toEqual(['A-C1', 'B-C1'])
    // The Artifact is withheld: an unpublished Artifact has no Checkpoint to hash against.
    expect(failedAttempt.state.checkpoints).toHaveLength(0)
    expect(failedAttempt.state.latestArtifact).toBeNull()
    expect(failedAttempt.issues.join(' ')).toContain('B1')

    const partial = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'analyze',
      summary: 'Useful findings from the accessible vendor while preserving the gap.',
      artifact: 'Vendor A documents durable acknowledgement [@A1]. Vendor B remains unresolved.',
      sources: [
        {
          sourceId: 'A1',
          url: 'https://example.test/vendor-a',
          title: 'Vendor A documentation',
          locator: 'Durability',
          excerpt: 'durable before acknowledgement',
          role: 'primary',
        },
        {
          sourceId: 'B1',
          url: 'https://example.test/vendor-b',
          title: 'Vendor B documentation',
          locator: 'Unavailable page',
          excerpt: 'previously retained excerpt',
          role: 'primary',
        },
      ],
      claims: [
        {
          claimId: 'A-C1',
          text: 'Vendor A documents durable acknowledgement.',
          kind: 'external',
          importance: 'material',
          disposition: 'supported',
          sourceIds: ['A1'],
        },
        {
          claimId: 'B-C1',
          text: 'Vendor B has equivalent semantics.',
          kind: 'external',
          importance: 'material',
          disposition: 'deferred',
          sourceIds: ['B1'],
        },
      ],
      failures: [{
        kind: 'source',
        sourceId: 'B1',
        detail: 'Vendor B returned HTTP 503 after the bounded fallback.',
      }],
    }, { sessionId: 'session-5', signal })

    const completed = await engine.dispatch(partial.state, {
      action: 'complete',
      taskId: started.state.taskId,
      artifact: 'Vendor A documents durable acknowledgement [@A1]. Vendor B remains unresolved.',
    }, { sessionId: 'session-5', signal })

    expect(completed.status).toBe('completed-with-limits')
    expect(completed.state.phase).toBe('completed-with-limits')
    expect(completed.state.limitations).toHaveLength(1)
    expect(completed.verificationScope).toMatchObject({
      registeredArtifactReferences: 'checked',
      undeclaredAssertions: 'not-assessed',
      semanticEntailment: 'not-assessed',
    })
    expect(completed.state.verification).toMatchObject({ checked: 1, reachable: 1, unavailable: 0 })
    expect(completed.state.claims.find(claim => claim.claimId === 'A-C1')?.disposition).toBe('supported')
    expect(completed.state.claims.find(claim => claim.claimId === 'B-C1')?.disposition).toBe('deferred')
    expect(completed.renderedArtifact).toContain('Vendor A documentation')
  })

  it('does not label zero valid grounded work completed-with-limits', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Research a topic despite an unavailable corpus.',
    }, { sessionId: 'session-zero-grounding', signal })
    const empty = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'No valid evidence was retrieved.',
      artifact: 'No externally grounded finding is available.',
      failures: [{ kind: 'coverage', detail: 'The entire source corpus was unavailable.' }],
    }, { sessionId: 'session-zero-grounding', signal })
    const rejected = await engine.dispatch(empty.state, {
      action: 'complete',
      taskId: started.state.taskId,
      artifact: empty.state.latestArtifact,
    }, { sessionId: 'session-zero-grounding', signal })

    expect(rejected.status).toBe('needs-revision')
    expect(rejected.state).toBe(empty.state)
    expect(rejected.issues.join(' ')).toContain('at least one verified material external Claim')
  })

  it('automatically defers Claims whose only Source fails re-verification', async () => {
    let calls = 0
    const verifier: SourceVerifier = {
      verify: async sources => sources.map(source => ++calls === 1
        ? {
            sourceId: source.sourceId,
            status: 'reachable' as const,
            checkedAt: now(),
            statusCode: 200,
            resolvedUrl: source.url,
          }
        : {
            sourceId: source.sourceId,
            status: 'failed' as const,
            checkedAt: now(),
            statusCode: 503,
            resolvedUrl: source.url,
            detail: 'HTTP 503 during final verification',
          }),
    }
    const engine = createRavenEngine({ now, sourceVerifier: verifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Track a Source that later becomes unavailable.',
    }, { sessionId: 'session-propagation', signal })
    const checkpoint = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'Initially verified finding.',
      artifact: 'The Source initially supports this finding [@VOLATILE].',
      sources: [{
        sourceId: 'VOLATILE',
        url: 'https://example.test/volatile',
        title: 'Volatile source',
        locator: 'Section 1',
        excerpt: 'initially available excerpt',
        role: 'primary',
      }],
      claims: [{
        claimId: 'VOLATILE-C1',
        text: 'The Source initially supports this finding.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['VOLATILE'],
      }],
    }, { sessionId: 'session-propagation', signal })
    const rejected = await engine.dispatch(checkpoint.state, {
      action: 'complete',
      taskId: started.state.taskId,
      artifact: checkpoint.state.latestArtifact,
    }, { sessionId: 'session-propagation', signal })

    expect(rejected.status).toBe('needs-revision')
    expect(rejected.state.sources[0]?.check.status).toBe('failed')
    expect(rejected.state.claims[0]?.disposition).toBe('deferred')
    expect(rejected.state.limitations.some(item => item.sourceId === 'VOLATILE')).toBe(true)
  })

  it('does not publish a grounded Checkpoint when the recorded excerpt cannot be verified', async () => {
    const verifier: SourceVerifier = {
      verify: async sources => sources.map(source => ({
        sourceId: source.sourceId,
        status: 'failed',
        checkedAt: now(),
        statusCode: 200,
        resolvedUrl: source.url,
        detail: 'recorded excerpt was not found in the retrieved source',
      })),
    }
    const engine = createRavenEngine({ now, sourceVerifier: verifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Ground one claim in retrieved evidence.',
    }, { sessionId: 'session-unmatched', signal })

    const rejected = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A candidate grounded claim.',
      artifact: 'A candidate external claim [@BAD1].',
      sources: [{
        sourceId: 'BAD1',
        url: 'https://example.test/source',
        title: 'Retrieved source',
        locator: 'Section 1',
        excerpt: 'fabricated wording that is absent',
        role: 'primary',
      }],
      claims: [{
        claimId: 'BAD-C1',
        text: 'A candidate external claim.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['BAD1'],
      }],
    }, { sessionId: 'session-unmatched', signal })

    expect(rejected.status).toBe('needs-revision')
    // A2: independently submitted evidence survives the refusal; only the
    // Checkpoint is withheld.
    expect(rejected.state.sources.map(source => source.sourceId)).toEqual(['BAD1'])
    expect(rejected.state.claims.map(claim => claim.claimId)).toEqual(['BAD-C1'])
    expect(rejected.state.checkpoints).toHaveLength(0)
    expect(rejected.issues.join(' ')).toContain('BAD1')
    expect(rejected.issues.join(' ')).toContain('excerpt')
  })

  it.each([
    ['duplicate IDs', [
      { sourceId: 'PROTO1', status: 'reachable', checkedAt: now(), statusCode: 200, resolvedUrl: 'https://example.test/protocol' },
      { sourceId: 'PROTO1', status: 'reachable', checkedAt: now(), statusCode: 200, resolvedUrl: 'https://example.test/protocol' },
    ]],
    ['unknown ID', [{ sourceId: 'OTHER', status: 'reachable', checkedAt: now(), statusCode: 200 }]],
    ['missing ID', []],
    ['cross-host redirect', [{
      sourceId: 'PROTO1',
      status: 'reachable',
      checkedAt: now(),
      statusCode: 200,
      resolvedUrl: 'https://other.test/protocol',
    }]],
    ['malformed status', [{ sourceId: 'PROTO1', status: 'invented', checkedAt: now() }]],
  ])('conservatively rejects a SourceVerifier protocol violation: %s', async (_label, response) => {
    const verifier: SourceVerifier = { verify: async () => response as never }
    const engine = createRavenEngine({ now, sourceVerifier: verifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Verify one adapter response.',
    }, { sessionId: `session-protocol-${_label}`, signal })
    const rejected = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A candidate adapter response.',
      artifact: 'Protocol-bound claim [@PROTO1].',
      sources: [{
        sourceId: 'PROTO1',
        url: 'https://example.test/protocol',
        title: 'Protocol source',
        locator: 'Section 1',
        excerpt: 'protocol excerpt',
        role: 'primary',
      }],
      claims: [{
        claimId: 'PROTO-C1',
        text: 'Protocol-bound claim.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['PROTO1'],
      }],
    }, { sessionId: `session-protocol-${_label}`, signal })

    expect(rejected.status).toBe('needs-revision')
    // The protocol violation still blocks publication, but it no longer costs the
    // submitted evidence: the Source is retained carrying its unavailable check.
    expect(rejected.state.checkpoints).toHaveLength(0)
    expect(rejected.state.sources).toHaveLength(1)
    expect(rejected.state.sources[0]?.check.status).toBe('unavailable')
    expect(rejected.issues.join(' ')).toContain('protocol')
  })

})
