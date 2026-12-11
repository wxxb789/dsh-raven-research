import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'

import { decodeRavenTaskState } from '../../src/codec.js'
import { createRavenEngine } from '../../src/engine.js'
import { RAVEN_LIMITS, type SourceVerifier } from '../../src/domain.js'
import { sourceInspectionSha256 } from '../../src/source.js'

const now = () => '2026-08-16T16:00:00.000Z'
const sourceVerifier: SourceVerifier = { verify: async () => [] }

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

describe('Raven Task snapshot codec — migrations and invariants', () => {
  it('migrates a schema-v3 Task onto the lightweight Structure Studio compatibility path', async () => {
    const state = await validState()
    const legacy = JSON.parse(JSON.stringify(state)) as Record<string, unknown>
    legacy.schemaVersion = 3
    delete legacy.structureMode
    delete legacy.structureRounds
    delete legacy.selectedSkeleton

    const decoded = decodeRavenTaskState(legacy)
    expect(decoded).toEqual({
      ...state,
      structureMode: 'skip',
      structureRounds: [],
      selectedSkeleton: null,
    })
  })

  it('migrates a literal schema-v4 Draft round without inventing refinement provenance', async () => {
    const state = await validState()
    const legacy = JSON.parse(JSON.stringify(state)) as Record<string, unknown>
    const legacyDraft = {
      ordinal: 1,
      instruction: 'Legacy bounded draft.',
      requestedAt: now(),
      routes: [{ provider: 'alpha', model: 'writer', status: 'drafted', chars: 21 }],
    }
    legacy.schemaVersion = 4
    delete legacy.draftRecovery
    legacy.drafts = [legacyDraft]

    const decoded = decodeRavenTaskState(legacy)

    expect(decoded).toEqual({ ...state, schemaVersion: 5, drafts: [legacyDraft] })
    expect(decoded?.drafts?.[0]).not.toHaveProperty('path')
  })

  it('validates bounded multi-model draft provenance without retaining generated text', async () => {
    const state = await validState()
    const round = {
      ordinal: 1,
      instruction: 'Draft one section.',
      requestedAt: now(),
      routes: [{ provider: 'alpha', model: 'writer', status: 'drafted', chars: 20 }, {
        provider: 'beta', model: 'critic', status: 'drafted', chars: 21,
      }],
      steeringRevision: 0,
      path: 'multi-model',
      recommendation: 'proceed',
      comparisonRoute: { provider: 'beta', model: 'critic' },
      synthesisRoute: { provider: 'alpha', model: 'writer' },
      synthesizedFromRoutes: [{ provider: 'alpha', model: 'writer' }, { provider: 'beta', model: 'critic' }],
    }
    const current = { ...state, drafts: [round] }
    expect(decodeRavenTaskState(JSON.parse(JSON.stringify(current)))).toEqual(current)

    expect(decodeRavenTaskState({
      ...current,
      drafts: [{ ...round, routes: [round.routes[0], round.routes[0]] }],
    })).toBeUndefined()
    expect(decodeRavenTaskState({
      ...current,
      drafts: [{ ...round, routes: [{ ...round.routes[0], status: 'failed', chars: 20 }, round.routes[1]] }],
    })).toBeUndefined()
    expect(decodeRavenTaskState({
      ...current,
      drafts: [{ ...round, synthesizedFromRoutes: [round.synthesizedFromRoutes[0]] }],
    })).toBeUndefined()
    expect(decodeRavenTaskState({
      ...current,
      drafts: [{ ...round, recommendation: 'structure' }],
    })).toBeUndefined()
  })

  it('preserves a schema-v3 Task at the byte cap when compatibility fields add migration overhead', async () => {
    const state = await validState()
    const legacy = JSON.parse(JSON.stringify(state)) as Record<string, unknown>
    legacy.schemaVersion = 3
    delete legacy.structureMode
    delete legacy.structureRounds
    delete legacy.selectedSkeleton

    const fullPolicyItems = Array.from({ length: 249 }, (_, index) => {
      const prefix = `policy-${index}-`
      return prefix + 'x'.repeat(RAVEN_LIMITS.sourcePolicyStringChars - prefix.length)
    })
    const sourcePolicy = {
      allowedWebHosts: [],
      blockedWebHosts: [],
      preferPrimary: false,
      localRoots: [],
      llmWikiRoots: [],
      includedMcpSources: [],
      excludedMcpSources: [...fullPolicyItems, 'boundary'],
    }
    legacy.sourcePolicy = sourcePolicy
    const markerIndex = sourcePolicy.excludedMcpSources.length - 1
    const missingBytes = RAVEN_LIMITS.stateBytes - Buffer.byteLength(JSON.stringify(legacy), 'utf8')
    expect(missingBytes).toBeGreaterThan(0)
    sourcePolicy.excludedMcpSources[markerIndex] += 'y'.repeat(missingBytes)
    expect(sourcePolicy.excludedMcpSources[markerIndex]?.length).toBeLessThanOrEqual(RAVEN_LIMITS.sourcePolicyStringChars)
    expect(Buffer.byteLength(JSON.stringify(legacy), 'utf8')).toBe(RAVEN_LIMITS.stateBytes)

    const decoded = decodeRavenTaskState(legacy)
    if (decoded === undefined) throw new Error('Expected near-cap schema-v3 fixture to migrate')
    const compatibilityFields = { structureMode: 'skip', structureRounds: [], selectedSkeleton: null }
    const compatibilityOverhead = Buffer.byteLength(JSON.stringify(compatibilityFields), 'utf8') - 1
    expect(Buffer.byteLength(JSON.stringify(decoded), 'utf8')).toBe(RAVEN_LIMITS.stateBytes + compatibilityOverhead)
    expect(decodeRavenTaskState(JSON.parse(JSON.stringify(decoded)) as unknown)).toEqual(decoded)
  })

  it('rejects a structurally bounded Structure Studio snapshot above the aggregate byte budget', async () => {
    const state = await validState()
    const largeSkeleton = (prefix: string) => ({
      frame: `${prefix} frame explains a distinct operating mechanism.`,
      thesis: `${prefix} thesis makes a distinct causal claim.`,
      centralQuestion: `Which ${prefix} mechanism explains the observed outcome?`,
      reasoningFlow: [`Establish ${prefix}.`, `Explain ${prefix}.`, `Test ${prefix}.`],
      sections: Array.from({ length: 10 }, (_, sectionIndex) => ({
        sectionId: `${prefix}-${sectionIndex}`,
        title: `${prefix} section ${sectionIndex}`,
        purpose: `Establish ${prefix} purpose ${sectionIndex}.`,
        claimIds: ['C1'],
        insightIds: [],
        evidenceNeeds: Array.from(
          { length: RAVEN_LIMITS.skeletonItems },
          (_, itemIndex) => `${prefix}-${sectionIndex}-${itemIndex}-` + 'x'.repeat(3_500),
        ),
        counterarguments: [],
      })),
      unresolvedWeaknesses: [],
      readerTakeaway: `${prefix} takeaway.`,
    })
    const candidates = ['alpha', 'omega'].map((prefix, index) => ({
      candidateId: `SK${index + 1}`,
      label: `${prefix} architecture`,
      skeleton: largeSkeleton(prefix),
    }))
    const battle = candidates.map(candidate => ({
      candidateId: candidate.candidateId,
      explainsBetter: ['One advantage.'],
      failsToExplain: ['One gap.'],
      conventionalWisdom: ['One conventional element.'],
      evidenceRequired: ['One evidence requirement.'],
      assumptions: ['One assumption.'],
      nonObviousInsights: ['One non-obvious insight.'],
      mergeableElements: ['One mergeable element.'],
    }))
    const oversized = {
      ...state,
      revision: state.revision + 1,
      structureMode: 'collaborative',
      claims: [{
        claimId: 'C1', text: 'A context premise.', kind: 'analysis', importance: 'context',
        disposition: 'supported', sourceIds: [],
      }],
      structureRounds: [{
        ordinal: 1,
        steeringRevision: 0,
        candidates,
        battle,
        recommendation: { kind: 'candidate', candidateIds: ['SK1'], rationale: 'Choose alpha.' },
        createdAt: now(),
      }],
    }
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeGreaterThan(RAVEN_LIMITS.stateBytes)
    expect(decodeRavenTaskState(oversized)).toBeUndefined()
  })

  it('accepts local original Markdown and a non-web unavailable source with no representation', async () => {
    const state = await validState()
    const base = { ...state, schemaVersion: 2, sourcePolicy: {
      allowedWebHosts: [], blockedWebHosts: [], preferPrimary: true, localRoots: ['file:///workspace'],
      llmWikiRoots: [], includedMcpSources: ['docs'], excludedMcpSources: [],
    } }
    const decoded = decodeRavenTaskState({ ...base, sources: [
      {
        sourceId: 'LOCAL', url: 'file:///workspace/readme.md', title: 'Readme', locator: 'Intro', excerpt: 'Hello',
        role: 'user-provided', inspectedAt: now(), resource: { origin: 'local', uri: 'file:///workspace/readme.md', mediaType: 'text/markdown' },
        representation: { format: 'markdown', derivation: 'original', coverage: 'full', producedBy: 'local_read', inspectionCallId: 'inspect-local', markdown: '# Hello' },
        inspectionSha256: sourceInspectionSha256(
          { origin: 'local', uri: 'file:///workspace/readme.md', mediaType: 'text/markdown' },
          { format: 'markdown', derivation: 'original', coverage: 'full', producedBy: 'local_read', inspectionCallId: 'inspect-local', markdown: '# Hello' },
        ),
        check: { status: 'reachable', checkedAt: now() },
      },
      {
        sourceId: 'MCP', url: 'mcp://docs/item', title: 'MCP item', locator: 'resource', excerpt: 'Unavailable',
        role: 'secondary', inspectedAt: now(), resource: { origin: 'mcp', uri: 'mcp://docs/item', sourceName: 'docs' },
        representation: null, check: { status: 'unavailable', checkedAt: now(), detail: 'Tool unavailable' },
      },
    ] })
    expect(decoded?.sources).toHaveLength(2)
  })

  it('rejects invalid origins, identity mismatches, and corrupt source policies', async () => {
    const state = await validState()
    const source = {
      sourceId: 'S1', url: 'file:///workspace/a.md', title: 'A Source', locator: 'Section 1', excerpt: 'text',
      role: 'primary', inspectedAt: now(), resource: { origin: 'local', uri: 'file:///workspace/a.md' },
      representation: null, check: { status: 'unavailable', checkedAt: now(), detail: 'Unreadable' },
    }
    const policy = { allowedWebHosts: [], blockedWebHosts: [], preferPrimary: false, localRoots: [], llmWikiRoots: [], includedMcpSources: [], excludedMcpSources: [] }
    expect(decodeRavenTaskState({ ...state, schemaVersion: 2, sourcePolicy: policy, sources: [{ ...source, resource: { origin: 'git', uri: source.url } }] })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, schemaVersion: 2, sourcePolicy: policy, sources: [{ ...source, resource: { origin: 'local', uri: 'file:///workspace/b.md' } }] })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, schemaVersion: 2, sourcePolicy: { ...policy, localRoots: ['file:///workspace', 'file:///workspace'] }, sources: [] })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, schemaVersion: 2, sourcePolicy: { ...policy, allowedWebHosts: ['example.test'], blockedWebHosts: ['example.test'] }, sources: [] })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, schemaVersion: 2, sourcePolicy: { ...policy, allowedWebHosts: ['HTTPS://EXAMPLE.TEST/path'] }, sources: [] })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, schemaVersion: 2, sourcePolicy: { ...policy, localRoots: ['file:///workspace/../secret'] }, sources: [] })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, schemaVersion: 2, sourcePolicy: policy, sources: [
      source,
      { ...source, sourceId: 'S2', resource: { origin: 'llm-wiki', uri: source.url, sourceName: 'wiki' } },
    ] })).toBeUndefined()
  })

  it('keeps migration bounded to known older schemas', async () => {
    const state = await validState()
    expect(decodeRavenTaskState({ ...state, schemaVersion: 0 })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, schemaVersion: 6 })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, schemaVersion: 'one' })).toBeUndefined()
  })
  // rather than one unreadable snapshot.

  it('protects counter identity: rejects a negative, fractional, or non-finite ordinal', async () => {
    const state = await validState()
    // `ordinal` also participates in the taskId pattern, so a corrupt value here
    // would otherwise let a snapshot claim an identity no Task ever minted.
    for (const ordinal of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null]) {
      expect(decodeRavenTaskState({ ...state, ordinal })).toBeUndefined()
    }
  })

  it('protects monotonic revision: rejects a zero, negative, or fractional revision', async () => {
    const state = await validState()
    // Replay keeps the HIGHEST revision per Task, so a fractional or negative
    // revision would silently win or lose a race against a real write.
    for (const revision of [0, -3, 2.5, Number.NaN, '2', null]) {
      expect(decodeRavenTaskState({ ...state, revision })).toBeUndefined()
    }
  })

  it('protects temporal fields: rejects a timestamp that is not a parseable instant', async () => {
    const state = await validState()
    expect(decodeRavenTaskState({ ...state, startedAt: 'not-a-timestamp' })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, updatedAt: '2026-13-45T99:99:99Z' })).toBeUndefined()
    // A number is not a timestamp here even though Date.parse would coerce one.
    expect(decodeRavenTaskState({ ...state, updatedAt: 1_760_000_000_000 })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, updatedAt: '' })).toBeUndefined()
  })

  it('protects Source URL identity: rejects any scheme that is not http(s), and credentials', async () => {
    const state = await validState()
    const withUrl = (url: unknown) => ({
      ...state,
      sources: [{
        sourceId: 'S1',
        url,
        title: 'A Source',
        locator: 'Section 1',
        excerpt: 'an excerpt',
        role: 'primary',
        inspectedAt: now(),
        check: { status: 'unchecked' },
      }],
    })
    // A stored snapshot is an untrusted input: a non-http scheme reaching the
    // verifier or a rendered Artifact link is a capability, not a citation.
    for (const url of [
      'ftp://example.test/a',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>',
      '/just/a/path',
      'https://user:secret@example.test/a',
      '',
      null,
    ]) {
      expect(decodeRavenTaskState(withUrl(url))).toBeUndefined()
    }
  })

  it('protects Source uniqueness: rejects a duplicated Source ID or URL', async () => {
    const state = await validState()
    const source = (sourceId: string, url: string) => ({
      sourceId,
      url,
      title: 'A Source',
      locator: 'Section 1',
      excerpt: 'an excerpt',
      role: 'primary',
      inspectedAt: now(),
      check: { status: 'unchecked' },
    })
    // Two records under one ID make the Claim→Source trace ambiguous, which is
    // exactly the provenance the codec exists to keep honest.
    expect(decodeRavenTaskState({
      ...state,
      sources: [source('S1', 'https://example.test/a'), source('S1', 'https://example.test/b')],
    })).toBeUndefined()
    expect(decodeRavenTaskState({
      ...state,
      sources: [source('S1', 'https://example.test/a'), source('S2', 'https://example.test/a')],
    })).toBeUndefined()
  })

  it('protects contradiction links: rejects a contradicts entry naming no Claim in the Task', async () => {
    const state = await validState()
    const claim = (extra: Record<string, unknown>) => ({
      ...state,
      claims: [{
        claimId: 'C1',
        text: 'An analysis Claim.',
        kind: 'analysis',
        importance: 'context',
        disposition: 'supported',
        sourceIds: [],
        ...extra,
      }],
    })
    // A dangling link would render as "contested with <nothing>", quietly
    // downgrading a Claim the reader is told is disputed.
    expect(decodeRavenTaskState(claim({ contradicts: ['GHOST'] }))).toBeUndefined()
    // Self-contradiction is never a real disagreement.
    expect(decodeRavenTaskState(claim({ contradicts: ['C1'] }))).toBeUndefined()
    expect(decodeRavenTaskState(claim({ contradicts: ['C1', 'C1'] }))).toBeUndefined()
  })

  it('rejects cyclic analysis lineage and preserves historical Summary Debt snapshots', async () => {
    const state = await validState()
    const insight = (insightId: string, text: string, claimIds: string[]) => ({
      insightId,
      text,
      kind: 'hypothesis',
      pattern: 'alternative-causal-mechanism',
      claimIds,
      assumptions: [],
      rationale: 'A bounded candidate rationale.',
      wouldChangeMind: 'Evidence that disproves the proposed mechanism.',
      confidence: 'low',
      createdAt: now(),
    })
    const analysis = (claimId: string, text: string, insightId: string, premiseId: string) => ({
      claimId,
      text,
      kind: 'analysis',
      importance: 'context',
      disposition: 'supported',
      sourceIds: [],
      insightId,
      derivedFromClaimIds: [premiseId],
    })
    expect(decodeRavenTaskState({
      ...state,
      claims: [analysis('A1', 'Analysis one.', 'I1', 'A2'), analysis('A2', 'Analysis two.', 'I2', 'A1')],
      insightCandidates: [insight('I1', 'Analysis one.', ['A2']), insight('I2', 'Analysis two.', ['A1'])],
    })).toBeUndefined()

    const claim = {
      claimId: 'C1', text: 'A context premise.', kind: 'analysis', importance: 'context',
      disposition: 'supported', sourceIds: [],
    }
    const candidate = insight('I1', 'A candidate interpretation.', ['C1'])
    const round = {
      ordinal: 1,
      scope: 'Analysis section',
      purpose: 'synthesis',
      claimIds: ['C1'],
      insightIds: ['I1'],
      summaryDebt: 'none',
      summaryDebtDetail: 'The candidate has usable Claim lineage.',
      createdAt: now(),
    }
    expect(decodeRavenTaskState({
      ...state, claims: [claim], insightCandidates: [candidate], syntheses: [round],
    })).toBeDefined()
    const historicalDebt = decodeRavenTaskState({
      ...state, claims: [claim], insightCandidates: [candidate],
      syntheses: [{ ...round, summaryDebt: 'high' }],
    })
    expect(historicalDebt?.syntheses[0]?.summaryDebt).toBe('high')
  })

  it('round-trips capped synthesis history after a non-front eviction preserves debt', async () => {
    const state = await validState()
    const claim = {
      claimId: 'C1', text: 'A context premise.', kind: 'analysis', importance: 'context',
      disposition: 'supported', sourceIds: [],
    }
    const syntheses = [{
      ordinal: 1,
      scope: 'Outstanding scope',
      purpose: 'synthesis',
      claimIds: ['C1'],
      insightIds: [],
      summaryDebt: 'high',
      summaryDebtDetail: 'The scope still only restates evidence.',
      createdAt: now(),
    }, ...Array.from({ length: RAVEN_LIMITS.synthesisRounds - 1 }, (_value, index) => ({
      ordinal: index + 3,
      scope: `Other scope ${index + 1}`,
      purpose: 'summary',
      claimIds: ['C1'],
      insightIds: [],
      summaryDebt: 'none',
      summaryDebtDetail: 'The user explicitly requested a summary.',
      createdAt: now(),
    }))]
    const snapshot = { ...state, claims: [claim], syntheses }
    const decoded = decodeRavenTaskState(JSON.parse(JSON.stringify(snapshot)) as unknown)

    expect(decoded).toEqual(snapshot)
    expect(decoded?.syntheses).toHaveLength(RAVEN_LIMITS.synthesisRounds)
    expect(decoded?.syntheses.map(round => round.ordinal)).toEqual([
      1,
      ...Array.from({ length: RAVEN_LIMITS.synthesisRounds - 1 }, (_value, index) => index + 3),
    ])
    expect(decoded?.syntheses[0]).toMatchObject({ scope: 'Outstanding scope', summaryDebt: 'high' })
  })

  it('protects Limitation identity by shape and uniqueness, NOT by array position', async () => {
    const state = await validState()
    const limitation = (limitationId: string, kind: string) => ({
      limitationId,
      kind,
      detail: 'A recorded failure.',
      createdAt: now(),
    })
    // A10 deliberately made identity non-positional: requiring
    // `${kind}-${index + 1}` made a legally constructed ordering undecodable the
    // moment two kinds interleaved, and dropped the whole Task on replay. So a
    // position-mismatched id is now CORRECT to accept — that is the fix, not a
    // regression — and what must still be rejected is a malformed or colliding id.
    const accepted = decodeRavenTaskState({
      ...state,
      limitations: [limitation('tool-1', 'tool'), limitation('coverage-7', 'coverage')],
    })
    expect(accepted).toBeDefined()
    expect(accepted?.limitations.map(item => item.limitationId)).toEqual(['tool-1', 'coverage-7'])

    // The id must belong to its own kind, carry a numeric ordinal, and be unique.
    expect(decodeRavenTaskState({
      ...state,
      limitations: [limitation('source-2', 'coverage')],
    })).toBeUndefined()
    expect(decodeRavenTaskState({
      ...state,
      limitations: [limitation('tool-abc', 'tool')],
    })).toBeUndefined()
    expect(decodeRavenTaskState({
      ...state,
      limitations: [limitation('tool-1', 'tool'), limitation('tool-1', 'tool')],
    })).toBeUndefined()
  })

  it('protects Limitation evidence links: rejects a sourceId naming no registered Source', async () => {
    const state = await validState()
    expect(decodeRavenTaskState({
      ...state,
      limitations: [{
        limitationId: 'source-1',
        kind: 'source',
        detail: 'A Source failed verification.',
        sourceId: 'GHOST',
        createdAt: now(),
      }],
    })).toBeUndefined()
  })

  it('protects collection ceilings: accepts Sources and Claims at the cap and rejects one past it', async () => {
    const state = await validState()
    const sources = (count: number) => Array.from({ length: count }, (_value, index) => ({
      sourceId: `S${index}`,
      url: `https://example.test/source-${index}`,
      resource: { origin: 'web', uri: `https://example.test/source-${index}` },
      representation: { format: 'markdown', derivation: 'converted', coverage: 'unknown', producedBy: 'web_fetch' },
      title: 'A Source',
      locator: 'Section 1',
      excerpt: 'an excerpt',
      role: 'primary',
      inspectedAt: now(),
      check: { status: 'unchecked' },
    }))
    const claims = (count: number) => Array.from({ length: count }, (_value, index) => ({
      claimId: `C${index}`,
      text: 'An analysis Claim.',
      kind: 'analysis',
      importance: 'context',
      disposition: 'supported',
      sourceIds: [],
    }))

    // At the cap the snapshot is legal: the engine can emit exactly this, so the
    // codec refusing it would be the A1 data-loss bug in a different collection.
    expect(decodeRavenTaskState({ ...state, sources: sources(RAVEN_LIMITS.sources) })).toBeDefined()
    expect(decodeRavenTaskState({ ...state, claims: claims(RAVEN_LIMITS.claims) })).toBeDefined()
    // One past the cap is rejected on length alone — these same generators are
    // accepted one element smaller, so nothing else in the fixture is the cause.
    expect(decodeRavenTaskState({ ...state, sources: sources(RAVEN_LIMITS.sources - 1) })).toBeDefined()
    expect(decodeRavenTaskState({ ...state, claims: claims(RAVEN_LIMITS.claims - 1) })).toBeDefined()
    expect(decodeRavenTaskState({ ...state, sources: sources(RAVEN_LIMITS.sources + 1) })).toBeUndefined()
    expect(decodeRavenTaskState({ ...state, claims: claims(RAVEN_LIMITS.claims + 1) })).toBeUndefined()
  })

  it('decides rather than throwing on every corrupted shape', async () => {
    const state = await validState()
    // plugin.ts's replay calls this inside a loop over session events. A throw
    // there takes down the whole session instead of skipping one bad snapshot,
    // so totality is the property that makes the rejections above safe to rely on.
    const corruptions: unknown[] = [
      undefined,
      null,
      42,
      'a string',
      [],
      {},
      { ...state, sources: 'not-an-array' },
      { ...state, claims: [null] },
      { ...state, limitations: [42] },
      { ...state, checkpoints: [{ checkpointId: null }] },
      { ...state, steering: [{ revision: 'one' }] },
      { ...state, verification: { mode: 'invented' } },
      { ...state, drafts: [{ ordinal: -1 }] },
      { ...state, latestArtifact: 12 },
      { ...state, taskId: 'not-a-raven-id' },
    ]
    for (const corrupted of corruptions) {
      expect(() => decodeRavenTaskState(corrupted)).not.toThrow()
      expect(decodeRavenTaskState(corrupted)).toBeUndefined()
    }
  })
})
