import { describe, expect, it } from 'vitest'

import { createRavenEngine } from '../../src/engine.js'
import { RAVEN_LIMITS, type SourceVerifier } from '../../src/domain.js'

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

describe('Raven task engine — bounds, limits, and lifecycle continuity', () => {
  it('enforces bounded persistent Artifact state', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Bound one Artifact.',
    }, { sessionId: 'session-bounds', signal })

    await expect(engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'Oversized Artifact.',
      artifact: 'x'.repeat(RAVEN_LIMITS.artifactChars + 1),
    }, { sessionId: 'session-bounds', signal })).rejects.toThrow(`artifact must be at most ${RAVEN_LIMITS.artifactChars} characters`)
  })

  it('stops and resumes the same Task without losing its Artifact', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'learning',
      request: 'Teach event sourcing with a worked example.',
    }, { sessionId: 'session-6', signal })
    const guide = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A usable first lesson.',
      artifact: 'Event sourcing stores state changes as an ordered event history.',
    }, { sessionId: 'session-6', signal })

    const stopped = await engine.dispatch(guide.state, {
      action: 'stop',
      taskId: started.state.taskId,
      reason: 'The user asked to stop for now.',
    }, { sessionId: 'session-6', signal })
    expect(stopped.status).toBe('stopped')
    expect(stopped.state.phase).toBe('stopped')
    expect(stopped.state.latestArtifact).toBe(guide.state.latestArtifact)

    const idempotent = await engine.dispatch(stopped.state, {
      action: 'stop',
      taskId: started.state.taskId,
    }, { sessionId: 'session-6', signal })
    expect(idempotent.state).toBe(stopped.state)

    const resumed = await engine.dispatch(stopped.state, {
      action: 'resume',
      taskId: started.state.taskId,
    }, { sessionId: 'session-6', signal })
    expect(resumed.status).toBe('active')
    expect(resumed.state.taskId).toBe(started.state.taskId)
    expect(resumed.state.phase).toBe('active')
    expect(resumed.state.checkpoints).toEqual(guide.state.checkpoints)
  })

  // ---- Cap boundaries (A16) and the fixes that made them survivable ----

  async function taskAtCheckpointCap(sessionId: string, count: number) {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Fill the Checkpoint list.',
    }, { sessionId, signal })
    let state = started.state
    for (let index = 0; index < count; index += 1) {
      const result = await engine.dispatch(state, {
        action: 'checkpoint',
        taskId: state.taskId,
        stage: 'draft',
        summary: `Checkpoint ${index + 1}.`,
        artifact: `Revision number ${index + 1} of the paragraph.`,
      }, { sessionId, signal })
      expect(result.status).toBe('active')
      state = result.state
    }
    return { engine, state }
  }

  it('mints Checkpoint ids that two concurrent writers cannot collide on', async () => {
    const { state } = await taskAtCheckpointCap('session-cp-id', 2)
    // A4: a per-Task-ordinal id gave two Agent Team members racing from the same
    // loaded state the identical id. The revision is monotonic per accepted write.
    expect(state.checkpoints.map(item => item.checkpointId))
      .toEqual([`${state.taskId}-cp-r2`, `${state.taskId}-cp-r3`])
    expect(new Set(state.checkpoints.map(item => item.checkpointId)).size).toBe(2)
  })

  it('stays inside the Checkpoint cap and still completes instead of deadlocking', async () => {
    // A3: checkpoint used to throw at the cap and complete used to refuse for want
    // of a slot, so a Task that reached 128 Checkpoints could never finish.
    const { engine, state } = await taskAtCheckpointCap('session-cp-cap', RAVEN_LIMITS.checkpoints)
    expect(state.checkpoints).toHaveLength(RAVEN_LIMITS.checkpoints - 1)

    const overCap = await engine.dispatch(state, {
      action: 'checkpoint',
      taskId: state.taskId,
      stage: 'refine',
      summary: 'One Checkpoint past the cap.',
      artifact: 'The paragraph past the cap.',
    }, { sessionId: 'session-cp-cap', signal })

    expect(overCap.status).toBe('active')
    expect(overCap.state.checkpoints.length).toBeLessThanOrEqual(RAVEN_LIMITS.checkpoints)
    // The trim is visible, never silent.
    expect(overCap.issues.join(' ')).toContain('trimmed')
    // The first Checkpoint is preserved; the oldest trimmable one is the second.
    expect(overCap.state.checkpoints[0]?.summary).toBe('Checkpoint 1.')
    // Ordinals stay strictly increasing across the trim, as draft rounds already do.
    const ordinals = overCap.state.checkpoints.map(item => item.ordinal)
    expect(ordinals).toEqual([...ordinals].sort((left, right) => left - right))
    expect(new Set(ordinals).size).toBe(ordinals.length)

    const completed = await engine.dispatch(overCap.state, {
      action: 'complete',
      taskId: state.taskId,
      artifact: overCap.state.latestArtifact,
    }, { sessionId: 'session-cp-cap', signal })
    expect(completed.status).toMatch(/^completed/)
    expect(completed.state.checkpoints.length).toBeLessThanOrEqual(RAVEN_LIMITS.checkpoints)
  })

  it('refuses a Task snapshot whose aggregate serialized size exceeds the durable budget', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Keep the durable Task state bounded as a whole.',
    }, { sessionId: 'session-state-bytes', signal })
    const sources = Array.from({ length: 60 }, (_value, index) => ({
      sourceId: `BIG${index}`,
      url: `https://example.test/big-${index}`,
      title: `Large Source ${index}`,
      locator: 'Body',
      excerpt: 'x'.repeat(RAVEN_LIMITS.sourceExcerptChars),
      role: 'secondary',
    }))

    await expect(engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'analyze',
      summary: 'A contribution whose individual fields are legal but aggregate state is not.',
      artifact: 'A bounded Artifact.',
      sources,
    }, { sessionId: 'session-state-bytes', signal })).rejects.toThrow(
      `durable snapshot budget of ${RAVEN_LIMITS.stateBytes - RAVEN_LIMITS.stateCompletionReserveBytes}`,
    )
    expect(started.state.sources).toEqual([])
    expect(started.state.revision).toBe(1)
  })

  it('reserves aggregate state headroom so a large accepted Task can still complete', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Keep enough snapshot headroom for Completion.',
    }, { sessionId: 'session-state-reserve', signal })
    const checkpoint = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A large but admissible Task.',
      artifact: 'A final paragraph.',
      sources: Array.from({ length: 43 }, (_value, index) => ({
        sourceId: `RESERVE${index}`,
        url: `https://example.test/reserve-${index}`,
        title: `Reserve Source ${index}`,
        locator: 'Body',
        excerpt: 'x'.repeat(RAVEN_LIMITS.sourceExcerptChars),
        role: 'secondary',
      })),
    }, { sessionId: 'session-state-reserve', signal })

    const completed = await engine.dispatch(checkpoint.state, {
      action: 'complete',
      taskId: checkpoint.state.taskId,
      artifact: checkpoint.state.latestArtifact,
    }, { sessionId: 'session-state-reserve', signal })
    expect(completed.status).toMatch(/^completed/)
  })

  it('accepts Sources and Claims at their caps and refuses only the excess', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Fill the Source and Claim lists.',
    }, { sessionId: 'session-caps', signal })

    const sources = Array.from({ length: RAVEN_LIMITS.sources }, (_value, index) => ({
      sourceId: `S${index}`,
      url: `https://example.test/source-${index}`,
      title: `Source ${index}`,
      locator: 'Section 1',
      excerpt: `excerpt ${index}`,
      role: 'primary',
    }))
    const claims = Array.from({ length: RAVEN_LIMITS.claims }, (_value, index) => ({
      claimId: `C${index}`,
      text: `Claim ${index}.`,
      kind: 'analysis',
      importance: 'context',
      disposition: 'supported',
      sourceIds: [],
    }))

    const atCap = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'analyze',
      summary: 'Exactly at both caps.',
      artifact: 'A paragraph carrying evidence at both caps.',
      sources,
      claims,
    }, { sessionId: 'session-caps', signal })
    expect(atCap.status).toBe('active')
    expect(atCap.state.sources).toHaveLength(RAVEN_LIMITS.sources)
    expect(atCap.state.claims).toHaveLength(RAVEN_LIMITS.claims)

    await expect(engine.dispatch(atCap.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'analyze',
      summary: 'One Source past the cap.',
      artifact: 'A paragraph one Source past the cap.',
      sources: [{
        sourceId: 'OVER',
        url: 'https://example.test/over',
        title: 'One too many',
        locator: 'Section 1',
        excerpt: 'over the cap',
        role: 'primary',
      }],
    }, { sessionId: 'session-caps', signal })).rejects.toThrow('at most 256 Sources')

    await expect(engine.dispatch(atCap.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'analyze',
      summary: 'One Claim past the cap.',
      artifact: 'A paragraph one Claim past the cap.',
      claims: [{
        claimId: 'OVER',
        text: 'One Claim too many.',
        kind: 'analysis',
        importance: 'context',
        disposition: 'supported',
        sourceIds: [],
      }],
    }, { sessionId: 'session-caps', signal })).rejects.toThrow('at most 512 Claims')

    // The refused calls cost the caller nothing: the accepted state is untouched.
    expect(atCap.state.sources).toHaveLength(RAVEN_LIMITS.sources)
    expect(atCap.state.checkpoints).toHaveLength(1)
  })

  it('drops only the Limitations that do not fit and says so', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Fill the Limitation list.',
    }, { sessionId: 'session-limit-cap', signal })

    // Genuinely distinct subjects, not the same sentence with a changing number:
    // the A11 fold deliberately collapses details that differ only in digits.
    const alphabet = 'abcdefghijklmnopqrstuvwxyz'
    const word = (index: number) => `${alphabet[index % 26] ?? 'a'}${alphabet[Math.floor(index / 26) % 26] ?? 'a'}`
      .repeat(4)
    const failures = Array.from({ length: RAVEN_LIMITS.limitations }, (_value, index) => ({
      kind: 'coverage',
      detail: `No record of the ${word(index)} subject was found where one would exist.`,
    }))
    expect(new Set(failures.map(item => item.detail)).size).toBe(RAVEN_LIMITS.limitations)
    const atCap = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'analyze',
      summary: 'Exactly at the Limitation cap.',
      artifact: 'A paragraph recording every coverage gap.',
      failures,
    }, { sessionId: 'session-limit-cap', signal })
    expect(atCap.status).toBe('active')
    expect(atCap.state.limitations).toHaveLength(RAVEN_LIMITS.limitations)

    // A5/A2: over the cap, the Checkpoint still publishes. The dropped Limitation
    // is reported rather than thrown, because throwing here used to discard the
    // Sources, Claims, and Artifact submitted in the same call.
    const overCap = await engine.dispatch(atCap.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'refine',
      summary: 'One Limitation past the cap.',
      artifact: 'A paragraph published despite a full Limitation list.',
      failures: [{ kind: 'tool', detail: 'A wholly unrelated tool failure worth recording.' }],
    }, { sessionId: 'session-limit-cap', signal })
    expect(overCap.status).toBe('active')
    expect(overCap.state.checkpoints).toHaveLength(2)
    expect(overCap.state.limitations).toHaveLength(RAVEN_LIMITS.limitations)
    expect(overCap.issues.join(' ')).toContain('could not be recorded')
  })

  it('folds near-identical Limitation details instead of accumulating them', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Record repeated verifier noise.',
    }, { sessionId: 'session-limit-fold', signal })

    // A11: exact-detail comparison never folded these, so a flaky host filled the
    // Limitation list with one fact reported with different timestamps and codes.
    const published = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'verify',
      summary: 'Repeated verifier noise.',
      artifact: 'A paragraph about a flaky host.',
      failures: [
        { kind: 'tool', detail: 'Fetch failed: HTTP 503 after 1200ms at 2026-08-16T16:00:00Z' },
        { kind: 'tool', detail: 'Fetch failed: HTTP 504 after 1900ms at 2026-08-16T16:05:00Z' },
        { kind: 'tool', detail: 'Fetch failed: HTTP 503 after 3100ms at 2026-08-16T16:10:00Z' },
        { kind: 'coverage', detail: 'A genuinely different failure worth its own record.' },
      ],
    }, { sessionId: 'session-limit-fold', signal })

    expect(published.state.limitations).toHaveLength(2)
    // The retained record keeps the FIRST detail verbatim: this is a dedupe, not
    // a summarization.
    expect(published.state.limitations[0]?.detail).toContain('HTTP 503 after 1200ms')

    // A10: identity is a monotonic counter over everything the Task ever recorded,
    // never the array index. Three tool failures were submitted and two folded away,
    // so a positional id would renumber the coverage Limitation to 'coverage-2' and
    // disagree with the codec the moment a later append interleaves kinds.
    expect(published.state.limitations.map(item => item.limitationId)).toEqual(['tool-1', 'coverage-2'])
    const later = await engine.dispatch(published.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'verify',
      summary: 'A further, unrelated failure.',
      artifact: 'A paragraph about a second unrelated failure.',
      failures: [{ kind: 'tool', detail: 'A completely unrelated subsystem refused the request.' }],
    }, { sessionId: 'session-limit-fold', signal })
    // The new id continues the counter (tool-3); a positional scheme would emit
    // 'tool-3' only by coincidence here, so assert the whole ordering stays stable
    // AND that every id remains unique, which is what the codec actually requires.
    const ids = later.state.limitations.map(item => item.limitationId)
    expect(ids).toEqual(['tool-1', 'coverage-2', 'tool-3'])
    expect(new Set(ids).size).toBe(ids.length)

    // The case where a positional id and the counter actually diverge: submit a
    // batch in which an EARLIER addition folds away, so the array grows by less
    // than the number of additions. A positional scheme numbers from the resulting
    // length and reuses 'tool-3'; the counter keeps going. A reused id is what the
    // codec rejects, taking the whole Task with it on replay.
    const folded = await engine.dispatch(later.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'verify',
      summary: 'A batch whose first entry folds into an existing record.',
      artifact: 'A paragraph about a folded batch.',
      failures: [
        // Folds into tool-1 (digits and punctuation are normalized away).
        { kind: 'tool', detail: 'Fetch failed: HTTP 507 after 4200ms at 2026-08-16T17:00:00Z' },
        { kind: 'coverage', detail: 'A distinct coverage gap in an unrelated area of the record.' },
      ],
    }, { sessionId: 'session-limit-fold', signal })
    const foldedIds = folded.state.limitations.map(item => item.limitationId)
    expect(folded.state.limitations).toHaveLength(4)
    expect(foldedIds).toEqual(['tool-1', 'coverage-2', 'tool-3', 'coverage-4'])
    expect(new Set(foldedIds).size).toBe(foldedIds.length)
  })

})
