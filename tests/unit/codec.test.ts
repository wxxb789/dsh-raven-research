import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { decodeRavenTaskState, RAVEN_SCHEMA_VERSION } from '../../src/codec.js'
import { createRavenEngine, renderArtifact } from '../../src/engine.js'
import type { RavenTaskState, SourceVerifier } from '../../src/domain.js'

const now = () => '2026-08-16T16:00:00.000Z'
const sourceVerifier: SourceVerifier = { verify: async () => [] }
const reachableVerifier: SourceVerifier = {
  verify: async sources => sources.map(source => ({
    sourceId: source.sourceId,
    status: 'reachable' as const,
    checkedAt: now(),
    statusCode: 200,
    resolvedUrl: source.url,
  })),
}

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

async function validState() {
  const engine = createRavenEngine({ now, sourceVerifier })
  return (await engine.dispatch(null, {
    action: 'start',
    outcome: 'learning',
    grounding: 'none',
    request: 'Create a replayable Task.',
  }, {
    sessionId: 'codec-session',
    signal: new AbortController().signal,
  })).state
}

describe('Raven Task snapshot codec', () => {
  it('round-trips a complete current state through JSON', async () => {
    const state = await validState()
    const roundTrip: unknown = JSON.parse(JSON.stringify(state))
    expect(decodeRavenTaskState(roundTrip)).toEqual({ ...state, schemaVersion: 5, sourcePolicy: {
      allowedWebHosts: [], blockedWebHosts: [], preferPrimary: false, localRoots: [], llmWikiRoots: [],
      includedMcpSources: [], excludedMcpSources: [],
    } })
  })

  it('rejects an unknown schema version', async () => {
    const state = await validState()
    expect(decodeRavenTaskState({ ...state, schemaVersion: 99 })).toBeUndefined()
  })

  it('rejects unknown root and nested fields instead of retaining them', async () => {
    const state = await validState()
    expect(decodeRavenTaskState({ ...state, unexpected: true })).toBeUndefined()
    expect(decodeRavenTaskState({
      ...state,
      revision: 2,
      steeringRevision: 1,
      steering: [{
        revision: 1,
        correction: 'A valid correction.',
        createdAt: now(),
        unexpected: true,
      }],
    })).toBeUndefined()
  })

  it('rejects malformed nested records rather than trusting top-level shape', async () => {
    const state = await validState()
    expect(decodeRavenTaskState({
      ...state,
      sources: [{ sourceId: 'BROKEN' }],
    })).toBeUndefined()
  })

  it('rejects a null Source check without throwing', async () => {
    const state = await validState()
    expect(decodeRavenTaskState({
      ...state,
      schemaVersion: 2,
      sources: [{
        sourceId: 'LOCAL',
        url: 'file:///workspace/source.md',
        resource: { origin: 'local', uri: 'file:///workspace/source.md' },
        representation: null,
        title: 'A Source',
        locator: 'Section 1',
        excerpt: 'an excerpt',
        role: 'primary',
        inspectedAt: now(),
        check: null,
      }],
    })).toBeUndefined()
  })

  /**
   * A1: the engine must never emit a state the codec rejects.
   *
   * The reproduced defect: the engine verified only MATERIAL external Claims, so
   * an external Claim with importance=context kept its Source at
   * `{status:'unchecked'}`; the codec then rejected the ENTIRE snapshot and
   * plugin.ts's replay silently skipped it, losing the whole Task. This drives a
   * real Task through every action that mutates state, with the exact shapes that
   * used to break it — context Claims, deferred Claims, contradicts links, and
   * every Limitation kind — and feeds each emitted state straight into the codec.
   */
  it('emits no state the codec rejects, across every mutating action', async () => {
    const engine = createRavenEngine({ now, sourceVerifier: reachableVerifier })
    const signal = new AbortController().signal
    const sessionId = 'codec-roundtrip'
    const emitted: RavenTaskState[] = []
    const dispatch = async (input: Record<string, unknown>, previous: RavenTaskState | null) => {
      const result = await engine.dispatch(previous, input, { sessionId, signal })
      emitted.push(result.state)
      return result
    }

    const started = await dispatch({
      action: 'start',
      outcome: 'research',
      request: 'Drive the codec through every emitted shape.',
    }, null)
    const taskId = started.state.taskId

    const checkpoint = await dispatch({
      action: 'checkpoint',
      taskId,
      stage: 'analyze',
      summary: 'Context Claims, deferrals, contradictions, and every Limitation kind.',
      artifact: 'The primary record states the figure [@S1]. A second record disagrees [@S2].',
      sources: [
        {
          sourceId: 'S1',
          url: 'https://example.test/one',
          title: 'Record one',
          locator: 'Table 1',
          excerpt: 'the figure recorded by record one',
          role: 'primary',
          sourceFamily: 'record-one',
          asOf: '2026-08-16',
        },
        {
          sourceId: 'S2',
          url: 'https://example.test/two',
          title: 'Record two',
          locator: 'Table 2',
          excerpt: 'the figure recorded by record two',
          role: 'primary',
          sourceFamily: 'record-two',
        },
        {
          // Cited by NOTHING in the Artifact and supported only by a CONTEXT Claim.
          // This is the Source the material-only rule skipped: nothing else selects
          // it for verification, so it stayed `unchecked` and the codec rejected the
          // whole snapshot. If A1 regresses, only this Source exposes it.
          sourceId: 'S3',
          url: 'https://example.test/three',
          title: 'Record three',
          locator: 'Appendix',
          excerpt: 'the background note recorded by record three',
          role: 'secondary',
          sourceFamily: 'record-three',
        },
      ],
      claims: [
        {
          claimId: 'M1',
          text: 'The primary record states the figure.',
          kind: 'external',
          importance: 'material',
          disposition: 'supported',
          sourceIds: ['S1'],
          contradicts: ['M2'],
        },
        {
          claimId: 'M2',
          text: 'A second record disagrees.',
          kind: 'external',
          importance: 'material',
          disposition: 'qualified',
          sourceIds: ['S2'],
          contradicts: ['M1'],
        },
        // The exact shape that used to make the whole snapshot undecodable.
        {
          claimId: 'CTX1',
          text: 'A context Claim whose Source was never verified.',
          kind: 'external',
          importance: 'context',
          disposition: 'supported',
          sourceIds: ['S3'],
        },
        {
          claimId: 'D1',
          text: 'A Claim deferred for want of corroboration.',
          kind: 'external',
          importance: 'material',
          disposition: 'deferred',
          sourceIds: [],
        },
        {
          claimId: 'A1',
          text: 'An analysis Claim carries no Source.',
          kind: 'analysis',
          importance: 'context',
          disposition: 'supported',
          sourceIds: [],
        },
      ],
      failures: [
        { kind: 'source', detail: 'One recorded Source could not be reopened.', sourceId: 'S2' },
        { kind: 'tool', detail: 'One discovery query timed out.' },
        { kind: 'coverage', detail: 'No record of the 2019 figure was found where one would exist.' },
      ],
    }, started.state)
    expect(checkpoint.status).toBe('active')

    const synthesized = await dispatch({
      action: 'synthesize',
      taskId,
      scope: 'Disagreement analysis',
      purpose: 'synthesis',
      claimIds: ['M1', 'M2'],
      insights: [{
        insightId: 'I1',
        text: 'The disagreement may reflect incompatible measurement windows.',
        kind: 'hypothesis',
        pattern: 'temporal-shift',
        claimIds: ['M1', 'M2'],
        assumptions: ['Both records measure the same underlying quantity.'],
        rationale: 'Different time windows can produce different figures without either record being fabricated.',
        wouldChangeMind: 'A schema comparison showing identical windows and population definitions.',
        confidence: 'low',
      }],
    }, checkpoint.state)

    const steered = await dispatch({
      action: 'steer',
      taskId,
      correction: 'Lead with the disagreement rather than with the figure.',
    }, synthesized.state)

    const revised = await dispatch({
      action: 'checkpoint',
      taskId,
      stage: 'refine',
      summary: 'Revised after the correction.',
      artifact: 'Two records disagree about the figure [@S1] [@S2].',
    }, steered.state)

    const completed = await dispatch({
      action: 'complete',
      taskId,
      artifact: revised.state.latestArtifact,
    }, revised.state)
    expect(completed.status).toMatch(/^completed/)

    expect(emitted.length).toBeGreaterThan(4)
    for (const state of emitted) {
      const replayed: unknown = JSON.parse(JSON.stringify(state))
      // Not just "defined": the codec must return the SAME Task, not a shell.
      expect(decodeRavenTaskState(replayed)).toEqual({ ...state, schemaVersion: 5, sourcePolicy: {
        allowedWebHosts: [], blockedWebHosts: [], preferPrimary: false, localRoots: [], llmWikiRoots: [],
        includedMcpSources: [], excludedMcpSources: [],
      }, sources: state.sources.map(source => ({
        ...source,
        resource: { origin: 'web', uri: source.url },
        representation: { format: 'markdown', derivation: 'converted', coverage: 'unknown', producedBy: 'web_fetch' },
      })) })
    }
  })

  it('defers one unsupportable Claim instead of dropping the whole Task', async () => {
    const state = await validState()
    const withClaim = {
      ...state,
      claims: [{
        claimId: 'ORPHAN',
        text: 'A Claim whose Source is no longer reachable.',
        kind: 'external',
        importance: 'context',
        disposition: 'supported',
        sourceIds: [],
      }],
    }
    const decoded = decodeRavenTaskState(withClaim)
    // A1 resilience: one unusable Claim must never cost the Task.
    expect(decoded).toBeDefined()
    expect(decoded?.claims[0]?.disposition).toBe('deferred')
    expect(decoded?.taskId).toBe(state.taskId)
  })

  it('rejects a malformed Claim rather than repairing it', async () => {
    const state = await validState()
    // A corrupt record is not a stale one; only the disposition is repairable.
    expect(decodeRavenTaskState({ ...state, claims: [{ claimId: 'BAD' }] })).toBeUndefined()
  })

  it('accepts non-positional Checkpoint and Limitation identities', async () => {
    const state = await validState()
    // A4/A10: identity is derived from the revision and from a monotonic counter,
    // never from the array index, so a trimmed Checkpoint list and an interleaved
    // Limitation ordering both stay decodable.
    const decoded = decodeRavenTaskState({
      ...state,
      revision: 9,
      latestArtifact: 'A stored Artifact.',
      checkpoints: [
        {
          checkpointId: `${state.taskId}-cp-r2`,
          ordinal: 4,
          stage: 'draft',
          summary: 'A surviving earlier Checkpoint.',
          artifactSha256: sha256('An earlier Artifact.'),
          artifactChars: 'An earlier Artifact.'.length,
          steeringRevision: 0,
          createdAt: now(),
          proseLayout: 'sentence-per-line',
        },
        {
          checkpointId: `${state.taskId}-cp-r9`,
          ordinal: 17,
          stage: 'refine',
          summary: 'The latest Checkpoint.',
          artifactSha256: sha256('A stored Artifact.'),
          artifactChars: 'A stored Artifact.'.length,
          steeringRevision: 0,
          createdAt: now(),
          proseLayout: 'sentence-per-line',
        },
      ],
      limitations: [
        { limitationId: 'tool-1', kind: 'tool', detail: 'A tool failure.', createdAt: now() },
        { limitationId: 'coverage-2', kind: 'coverage', detail: 'A coverage gap.', createdAt: now() },
        { limitationId: 'tool-3', kind: 'tool', detail: 'A later tool failure.', createdAt: now() },
      ],
    })
    expect(decoded).toBeDefined()
    expect(decoded?.checkpoints.map(item => item.ordinal)).toEqual([4, 17])
    expect(decoded?.limitations).toHaveLength(3)
  })

  it('rejects a Checkpoint id belonging to another Task and a non-increasing ordinal', async () => {
    const state = await validState()
    const base = {
      ordinal: 1,
      stage: 'draft' as const,
      summary: 'A Checkpoint.',
      artifactSha256: sha256('A stored Artifact.'),
      artifactChars: 'A stored Artifact.'.length,
      steeringRevision: 0,
      createdAt: now(),
    }
    expect(decodeRavenTaskState({
      ...state,
      latestArtifact: 'A stored Artifact.',
      checkpoints: [{ ...base, checkpointId: 'rvn-000000000000-1-cp-r2' }],
    })).toBeUndefined()
    expect(decodeRavenTaskState({
      ...state,
      latestArtifact: 'A stored Artifact.',
      checkpoints: [
        { ...base, checkpointId: `${state.taskId}-cp-r2`, ordinal: 3 },
        { ...base, checkpointId: `${state.taskId}-cp-r3`, ordinal: 3 },
      ],
    })).toBeUndefined()
  })

  it('migrates a literal schema-v1 source-backed analysis Claim without granting direct Source authority', () => {
    const legacyV1 = {
      schemaVersion: 1,
      taskId: 'rvn-111111111111-1',
      ordinal: 1,
      outcome: 'research',
      request: 'Replay a schema-v1 analysis Claim.',
      grounding: 'required',
      phase: 'active',
      revision: 1,
      steeringRevision: 0,
      steering: [],
      checkpoints: [],
      sources: [{
        sourceId: 'S1',
        url: 'HTTPS://EXAMPLE.TEST:443/legacy-v1',
        title: 'Legacy v1 Source',
        locator: 'Section 1',
        excerpt: 'A legacy excerpt.',
        role: 'primary',
        inspectedAt: now(),
        check: { status: 'reachable', checkedAt: now(), statusCode: 200, resolvedUrl: 'https://example.test/legacy-v1' },
      }],
      claims: [{
        claimId: 'A1',
        text: 'A legacy v1 analysis Claim.',
        kind: 'analysis',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['S1'],
      }],
      limitations: [],
      latestArtifact: null,
      verification: null,
      finalArtifactSha256: null,
      startedAt: now(),
      updatedAt: now(),
    }

    const decoded = decodeRavenTaskState(legacyV1)
    if (decoded === undefined) throw new Error('Expected literal schema-v1 fixture to migrate')

    expect(RAVEN_SCHEMA_VERSION).toBe(5)
    expect(decoded).toMatchObject({
      schemaVersion: 5,
      insightCandidates: [],
      syntheses: [],
      structureMode: 'skip',
      structureRounds: [],
      selectedSkeleton: null,
    })
    expect(decoded.sourcePolicy).toEqual({
      allowedWebHosts: [], blockedWebHosts: [], preferPrimary: false, localRoots: [], llmWikiRoots: [],
      includedMcpSources: [], excludedMcpSources: [],
    })
    expect(decoded.sources[0]).toMatchObject({
      url: 'https://example.test/legacy-v1',
      resource: { origin: 'web', uri: 'https://example.test/legacy-v1' },
      representation: { format: 'markdown', derivation: 'converted', coverage: 'unknown', producedBy: 'web_fetch' },
    })
    expect(decoded.claims[0]).toEqual({
      claimId: 'A1',
      text: 'A legacy v1 analysis Claim.',
      kind: 'analysis',
      importance: 'material',
      disposition: 'supported',
      sourceIds: [],
      legacySourceIds: ['S1'],
    })
    expect(renderArtifact('', decoded.sources, decoded.claims)).toContain('legacy untraced analysis')
    expect(decodeRavenTaskState(JSON.parse(JSON.stringify(decoded)) as unknown)).toEqual(decoded)
  })

  it('migrates a literal schema-v2 source-backed analysis Claim and validates compatibility IDs', async () => {
    const legacyV2 = {
      schemaVersion: 2,
      taskId: 'rvn-222222222222-1',
      ordinal: 1,
      outcome: 'research',
      request: 'Replay a schema-v2 analysis Claim.',
      grounding: 'required',
      phase: 'active',
      revision: 1,
      steeringRevision: 0,
      steering: [],
      checkpoints: [],
      sources: [{
        sourceId: 'S2',
        url: 'https://example.test/legacy-v2',
        resource: { origin: 'web', uri: 'https://example.test/legacy-v2' },
        representation: { format: 'markdown', derivation: 'converted', coverage: 'unknown', producedBy: 'web_fetch' },
        title: 'Legacy v2 Source',
        locator: 'Section 2',
        excerpt: 'Another legacy excerpt.',
        role: 'primary',
        inspectedAt: now(),
        check: { status: 'reachable', checkedAt: now(), statusCode: 200, resolvedUrl: 'https://example.test/legacy-v2' },
      }],
      claims: [{
        claimId: 'A2',
        text: 'A legacy v2 analysis Claim.',
        kind: 'analysis',
        importance: 'material',
        disposition: 'qualified',
        sourceIds: ['S2'],
      }],
      limitations: [],
      latestArtifact: null,
      verification: null,
      finalArtifactSha256: null,
      sourcePolicy: {
        allowedWebHosts: [], blockedWebHosts: [], preferPrimary: false, localRoots: [], llmWikiRoots: [],
        includedMcpSources: [], excludedMcpSources: [],
      },
      startedAt: now(),
      updatedAt: now(),
    }

    const decoded = decodeRavenTaskState(legacyV2)
    if (decoded === undefined) throw new Error('Expected literal schema-v2 fixture to migrate')

    expect(decoded).toMatchObject({
      schemaVersion: 5,
      claims: [{ sourceIds: [], legacySourceIds: ['S2'] }],
      insightCandidates: [],
      syntheses: [],
      structureMode: 'skip',
      structureRounds: [],
      selectedSkeleton: null,
    })
    expect(decodeRavenTaskState(JSON.parse(JSON.stringify(decoded)) as unknown)).toEqual(decoded)

    const continued = await createRavenEngine({ now, sourceVerifier }).dispatch(decoded, {
      action: 'checkpoint',
      taskId: decoded.taskId,
      stage: 'analyze',
      summary: 'Continue the migrated Task without accepting the compatibility field as input.',
      artifact: 'A legacy v2 analysis Claim.',
      claims: [{
        claimId: 'A2',
        text: 'A legacy v2 analysis Claim.',
        kind: 'analysis',
        importance: 'material',
        disposition: 'qualified',
        sourceIds: [],
      }],
    }, { sessionId: 'legacy-v2-continuation', signal: new AbortController().signal })
    expect(continued.state.claims[0]?.legacySourceIds).toEqual(['S2'])
    expect(decodeRavenTaskState(JSON.parse(JSON.stringify(continued.state)) as unknown)).toEqual(continued.state)

    expect(decodeRavenTaskState({
      ...decoded,
      claims: [{ ...decoded.claims[0], legacySourceIds: ['UNKNOWN'] }],
    })).toBeUndefined()
    expect(decodeRavenTaskState({
      ...decoded,
      claims: [{ ...decoded.claims[0], legacySourceIds: ['S2', 'S2'] }],
    })).toBeUndefined()
  })

})
