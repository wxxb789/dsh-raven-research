import { describe, expect, it, vi } from 'vitest'

import { createRavenEngine, renderArtifact } from '../../src/engine.js'
import {
  isRetryableRavenError,
  RavenError,
  RavenTypeError,
  type SourceCheckRequest,
  type SourceVerifier,
} from '../../src/domain.js'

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

describe('Raven task engine — evidence integrity, links, and source policy', () => {
  it('cancels a never-settling SourceVerifier at the engine seam', { timeout: 2_000 }, async () => {
    const verifier: SourceVerifier = {
      verify: () => new Promise<never>(() => undefined),
    }
    const engine = createRavenEngine({ now, sourceVerifier: verifier })
    const controller = new AbortController()
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Cancel a stuck verifier.',
    }, { sessionId: 'session-engine-cancel', signal: controller.signal })
    const pending = engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A stuck verifier candidate.',
      artifact: 'Stuck verifier claim [@STUCK].',
      sources: [{
        sourceId: 'STUCK',
        url: 'https://example.test/stuck',
        title: 'Stuck source',
        locator: 'Section 1',
        excerpt: 'stuck excerpt',
        role: 'primary',
      }],
      claims: [{
        claimId: 'STUCK-C1',
        text: 'Stuck verifier claim.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['STUCK'],
      }],
    }, { sessionId: 'session-engine-cancel', signal: controller.signal })
    controller.abort(new Error('cancelled engine verifier'))

    await expect(pending).rejects.toThrow('cancelled engine verifier')
  })

  it('requires the exact final Artifact to be the latest post-steer Checkpoint bytes', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Draft one paragraph.',
    }, { sessionId: 'session-exact-final', signal })
    const draft = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'The candidate final paragraph.',
      artifact: 'The checkpointed final paragraph.',
    }, { sessionId: 'session-exact-final', signal })

    const rejected = await engine.dispatch(draft.state, {
      action: 'complete',
      taskId: started.state.taskId,
      artifact: 'A different, uncheckpointed final paragraph.',
    }, { sessionId: 'session-exact-final', signal })

    expect(rejected.status).toBe('needs-revision')
    expect(rejected.state).toBe(draft.state)
    expect(rejected.issues.join(' ')).toContain('exact latest Checkpoint')
  })

  it('preserves source disagreement instead of silently resolving it', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Report a genuine disagreement between two records.',
    }, { sessionId: 'session-contested', signal })

    const source = (sourceId: string, suffix: string) => ({
      sourceId,
      url: `https://${suffix}.test/record`,
      title: `Record ${sourceId}`,
      locator: 'Body',
      excerpt: `figure recorded by ${sourceId}`,
      role: 'primary',
      sourceFamily: `family-${sourceId}`,
    })

    const published = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'analyze',
      summary: 'Two authorities disagree.',
      artifact: 'The registry reports 120 units [@D1]. The ministry reports 95 units [@D2].',
      sources: [source('D1', 'registry'), source('D2', 'ministry')],
      claims: [
        {
          claimId: 'DIS-C1',
          text: 'The registry reports 120 units.',
          kind: 'external',
          importance: 'material',
          disposition: 'qualified',
          sourceIds: ['D1'],
          contradicts: ['DIS-C2'],
        },
        {
          claimId: 'DIS-C2',
          text: 'The ministry reports 95 units.',
          kind: 'external',
          importance: 'material',
          disposition: 'qualified',
          sourceIds: ['D2'],
          contradicts: ['DIS-C1'],
        },
      ],
    }, { sessionId: 'session-contested', signal })

    expect(published.status).toBe('active')
    expect(published.renderedArtifact).toContain('contested')
    expect(published.renderedArtifact).toContain('DIS-C2')
    expect(published.state.claims[0]?.contradicts).toEqual(['DIS-C2'])
  })

  it('rejects a contradiction that names an unknown or self-referential Claim', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Reject dangling contradiction links.',
    }, { sessionId: 'session-contested-bad', signal })

    const attempt = (contradicts: string[]) => engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'Dangling contradiction.',
      artifact: 'An analysis Claim.',
      claims: [{
        claimId: 'BAD-C1',
        text: 'An analysis Claim.',
        kind: 'analysis',
        importance: 'context',
        disposition: 'supported',
        sourceIds: [],
        contradicts,
      }],
    }, { sessionId: 'session-contested-bad', signal })

    await expect(attempt(['NOT-A-CLAIM'])).rejects.toThrow('unknown Claim')
    await expect(attempt(['BAD-C1'])).rejects.toThrow('itself')
  })

  it('refuses to disable the evidence floor on evidence-defined Outcomes', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    for (const outcome of ['research', 'academic-writing']) {
      await expect(engine.dispatch(null, {
        action: 'start',
        outcome,
        grounding: 'none',
        request: 'Silently drop the evidence floor.',
      }, { sessionId: `session-floor-${outcome}`, signal })).rejects.toThrow('cannot disable its evidence floor')
    }

    // `optional` stays available: such a Task may be mostly analysis with some external Claims.
    const optional = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      grounding: 'optional',
      request: 'Mostly analysis with some external Claims.',
    }, { sessionId: 'session-floor-optional', signal })
    expect(optional.state.grounding).toBe('optional')

    // Outcomes that are not defined by external evidence keep the full range.
    const ungrounded = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Draft a personal note.',
    }, { sessionId: 'session-floor-writing', signal })
    expect(ungrounded.state.grounding).toBe('none')
  })

  it('preserves version identity of mutable scholarly Source URLs', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'academic-writing',
      request: 'Cite an exact preprint version.',
    }, { sessionId: 'session-version', signal })
    const published = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'Versioned preprint citation.',
      artifact: 'The preprint reports the result [@ARXIV1].',
      sources: [{
        sourceId: 'ARXIV1',
        url: 'https://arxiv.org/abs/2401.12345v2',
        title: 'Preprint, version 2',
        locator: 'Abstract',
        excerpt: 'we report the result',
        role: 'primary',
      }],
      claims: [{
        claimId: 'ARXIV-C1',
        text: 'The preprint reports the result.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['ARXIV1'],
      }],
    }, { sessionId: 'session-version', signal })

    expect(published.status).toBe('active')
    expect(published.state.sources[0]?.url).toBe('https://arxiv.org/abs/2401.12345v2')
    expect(published.renderedArtifact).toContain('2401.12345v2')
  })

  it('marks a Claim whose Sources share one family as non-independent in the Claim trace', () => {
    const reachable = {
      status: 'reachable' as const,
      checkedAt: now(),
      statusCode: 200,
    }
    const wire = (sourceId: string, suffix: string, sourceFamily?: string) => ({
      sourceId,
      url: `https://outlet-${suffix}.test/story`,
      resource: { origin: 'web' as const, uri: `https://outlet-${suffix}.test/story` },
      representation: { format: 'markdown' as const, derivation: 'converted' as const, coverage: 'unknown' as const, producedBy: 'web_fetch' },
      title: `Outlet ${suffix}`,
      locator: 'Body',
      excerpt: 'the agency reported the figure',
      role: 'secondary' as const,
      inspectedAt: now(),
      check: { ...reachable, resolvedUrl: `https://outlet-${suffix}.test/story` },
      ...(sourceFamily === undefined ? {} : { sourceFamily }),
    })
    const claim = (claimId: string, sourceIds: string[]) => ({
      claimId,
      text: 'The figure is confirmed.',
      kind: 'external' as const,
      importance: 'material' as const,
      disposition: 'supported' as const,
      sourceIds,
    })

    // Three outlets republishing one originating record are one epistemic family.
    const republished = renderArtifact(
      'The figure is confirmed [@W1][@W2][@W3].',
      [wire('W1', 'a', 'wire-2026-07-02'), wire('W2', 'b', 'wire-2026-07-02'), wire('W3', 'c', 'wire-2026-07-02')],
      [claim('WIRE-C1', ['W1', 'W2', 'W3'])],
    )
    expect(republished).toContain('single Source family')
    expect(republished).toContain('not independent corroboration')

    // Undeclared families cannot be assumed independent.
    const undeclared = renderArtifact(
      'The figure is confirmed [@U1][@U2].',
      [wire('U1', 'd'), wire('U2', 'e')],
      [claim('UNDECLARED-C1', ['U1', 'U2'])],
    )
    expect(undeclared).toContain('independence unverified')

    // Genuinely distinct families carry no warning.
    const independent = renderArtifact(
      'The figure is confirmed [@I1][@I2].',
      [wire('I1', 'f', 'registry-filing'), wire('I2', 'g', 'field-survey')],
      [claim('INDEPENDENT-C1', ['I1', 'I2'])],
    )
    expect(independent).not.toContain('single Source family')
    expect(independent).not.toContain('independence unverified')
  })

  it('escapes Source and Claim trace Markdown supplied by evidence records', () => {
    const rendered = renderArtifact('Claim [@ESC1].', [{
      sourceId: 'ESC1',
      url: 'https://example.test/escape',
      resource: { origin: 'web', uri: 'https://example.test/escape' },
      representation: { format: 'markdown', derivation: 'converted', coverage: 'unknown', producedBy: 'web_fetch' },
      title: '<img src=x> [unsafe]',
      locator: '> injected blockquote',
      excerpt: 'safe excerpt',
      role: 'primary',
      inspectedAt: now(),
      check: {
        status: 'reachable',
        checkedAt: now(),
        statusCode: 200,
        resolvedUrl: 'https://example.test/escape',
      },
    }], [{
      claimId: 'ESC-C1',
      text: '<script>alert(1)</script> *bold*',
      kind: 'external',
      importance: 'material',
      disposition: 'supported',
      sourceIds: ['ESC1'],
    }])

    expect(rendered).not.toContain('<script>')
    expect(rendered).not.toContain('<img')
    expect(rendered).toContain('&lt;script&gt;')
    expect(rendered).toContain('\\*bold\\*')
    expect(rendered).toContain('&gt; injected blockquote')
  })

  it('does not silently rewrite a stable Source ID or its evidence anchor', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Preserve Source identity.',
    }, { sessionId: 'session-source-identity', signal })
    const first = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'Original evidence anchor.',
      artifact: 'Stable identity claim [@STABLE1].',
      sources: [{
        sourceId: 'STABLE1',
        url: 'https://example.test/stable',
        title: 'Stable source',
        locator: 'Section 1',
        excerpt: 'original exact excerpt',
        role: 'primary',
      }],
      claims: [{
        claimId: 'STABLE-C1',
        text: 'Stable identity claim.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['STABLE1'],
      }],
    }, { sessionId: 'session-source-identity', signal })

    await expect(engine.dispatch(first.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'refine',
      summary: 'Attempted silent evidence rewrite.',
      artifact: 'Stable identity claim [@STABLE1].',
      sources: [{
        sourceId: 'STABLE1',
        url: 'https://example.test/stable',
        title: 'Stable source',
        locator: 'Section 1',
        excerpt: 'different replacement excerpt',
        role: 'primary',
      }],
    }, { sessionId: 'session-source-identity', signal })).rejects.toThrow('cannot be rewritten')
  })

  it('does not treat a quoted code block or link definition as an unregistered URL', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Quote a config snippet inside a research Artifact.',
    }, { sessionId: 'session-code-urls', signal })

    // A6: the scanner used to read the WHOLE Artifact, so quoting a config file
    // refused the Checkpoint even though nobody had asserted an external source.
    // The protected regions are the ones the Prose Layout already refuses to
    // reflow, plus inline code spans.
    const artifact = [
      '---',
      'endpoint: https://frontmatter.example/api',
      '---',
      '',
      '# Configuration',
      '',
      'The snippet below is quoted, not asserted.',
      '',
      '```yaml',
      'upstream: https://fenced.example/api',
      '```',
      '',
      'Inline, the value is `https://inline.example/api` in the sample.',
      '',
      '[ref]: https://reference.example/doc',
    ].join('\n')

    const published = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A snippet-bearing draft.',
      artifact,
    }, { sessionId: 'session-code-urls', signal })
    expect(published.status).toBe('active')

    // A bare prose URL outside every protected region is still refused.
    await expect(engine.dispatch(published.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'A draft asserting a bare link.',
      artifact: 'The claim rests on https://prose.example/page which was never registered.',
    }, { sessionId: 'session-code-urls', signal })).rejects.toThrow('unregistered external URL')
  })

  it('rejects unregistered raw links for every supported Source origin', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Validate raw links across supported Source origins.',
    }, { sessionId: 'session-source-links', signal })

    for (const rawUrl of [
      'file:///workspace/docs/unregistered.md',
      'llm-wiki://docs/unregistered',
      'mcp://trusted/unregistered',
    ]) {
      await expect(engine.dispatch(started.state, {
        action: 'checkpoint',
        taskId: started.state.taskId,
        stage: 'draft',
        summary: 'A draft containing an unregistered raw Source link.',
        artifact: `The claim rests on ${rawUrl} which was never registered.`,
      }, { sessionId: 'session-source-links', signal })).rejects.toThrow('unregistered external URL')
    }
  })

  it('lets a registered Source authorize its own fragment and trailing slash', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Cite the exact anchor the excerpt came from.',
    }, { sessionId: 'session-fragment', signal })

    // A6: citing the precise anchor is the more honest form and used to be refused.
    // A fragment points inside the SAME retrieved document, so it is authorized.
    const published = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'read',
      summary: 'A fragment-precise citation.',
      artifact: 'The record states the figure [@F1]. See https://example.test/report#findings and https://example.test/report/ as well.',
      sources: [{
        sourceId: 'F1',
        url: 'https://example.test/report',
        title: 'The report',
        locator: 'Findings',
        excerpt: 'the figure as recorded',
        role: 'primary',
      }],
      claims: [{
        claimId: 'F-C1',
        text: 'The record states the figure.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['F1'],
      }],
    }, { sessionId: 'session-fragment', signal })
    expect(published.status).toBe('active')

    // A different PATH retrieves a different document and is still refused.
    await expect(engine.dispatch(published.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'read',
      summary: 'A sibling path.',
      artifact: 'The record states the figure [@F1]. See also https://example.test/report-two.',
    }, { sessionId: 'session-fragment', signal })).rejects.toThrow('unregistered external URL')
  })

  it('names the accepted values in every enum rejection', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    // A9: "stage is invalid" named neither what it received nor what it would
    // take, so the only repair available to a caller was to guess an enum member.
    await expect(engine.dispatch(null, {
      action: 'start',
      outcome: 'archaeology',
      request: 'Reject an unknown Outcome.',
    }, { sessionId: 'session-enum', signal }))
      .rejects.toThrow(/outcome must be one of: research, general-writing, academic-writing, learning\. Received: "archaeology"/)

    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'general-writing',
      grounding: 'none',
      request: 'Reject an unknown stage.',
    }, { sessionId: 'session-enum', signal })
    await expect(engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'pondering',
      summary: 'An unknown stage.',
      artifact: 'A paragraph.',
    }, { sessionId: 'session-enum', signal }))
      .rejects.toThrow(/stage must be one of: discover, read, analyze, draft, verify, refine/)

    // The same rule reaches nested evidence enums, not only the action fields.
    await expect(engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'draft',
      summary: 'An unknown Claim kind.',
      artifact: 'A paragraph.',
      claims: [{
        claimId: 'ENUM-C1',
        text: 'A Claim with an unknown kind.',
        kind: 'hearsay',
        importance: 'material',
        disposition: 'supported',
        sourceIds: [],
      }],
    }, { sessionId: 'session-enum', signal }))
      .rejects.toThrow(/claim\.kind must be one of: external, analysis/)
  })

  it('classifies engine failures without changing their human sentence', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    // A8: every failure was an untyped prose string, so a caller could not tell a
    // terminal request defect from a retryable dependency outage.
    const error = await engine.dispatch(null, { action: 'dance' }, { sessionId: 'session-codes', signal })
      .then(() => undefined, (reason: unknown) => reason)
    expect(error).toBeInstanceOf(RavenTypeError)
    // Still a TypeError by prototype, so existing instanceof guards keep working.
    expect(error).toBeInstanceOf(TypeError)
    expect((error as RavenTypeError).code).toBe('unsupported-action')
    expect((error as RavenTypeError).category).toBe('invalid-request')
    expect((error as RavenTypeError).retryable).toBe(false)
    // The human sentence is unchanged, which is what keeps plugin.ts working.
    expect((error as Error).message).toBe('Unsupported Raven action: dance')

    const missing = await engine.dispatch(null, { action: 'status' }, { sessionId: 'session-codes', signal })
      .then(() => undefined, (reason: unknown) => reason)
    expect(missing).toBeInstanceOf(RavenError)
    expect((missing as RavenError).code).toBe('task-not-found')
    expect((missing as RavenError).category).toBe('not-found')
    expect((missing as Error).message).toBe('No Raven Task exists in this session')

    // Only an unavailable dependency is worth retrying unchanged.
    expect(isRetryableRavenError('unavailable')).toBe(true)
    expect(isRetryableRavenError('invalid-request')).toBe(false)
    expect(isRetryableRavenError('conflict')).toBe(false)
    expect(isRetryableRavenError('capacity')).toBe(false)
    expect(isRetryableRavenError('not-found')).toBe(false)
  })

  it('preserves the actionable tail of a long verifier detail', async () => {
    // A15: compactError truncated to a flat 300 characters, which cut the
    // verifier's nearest-passage repair guidance mid-quotation. A truncated
    // quotation is worse than none: it invites weakening a correct excerpt until
    // it matches the visible prefix, which is the opposite of the repair intended.
    const head = 'The recorded excerpt diverges from the retrieved source. '
    const filler = 'x'.repeat(1_200)
    const tail = ' NEAREST PASSAGE: "the figure as it actually reads in the record".'
    // compactError formats THROWN failures, not the verifier's own `detail` field
    // (which is bounded separately). The path under test is therefore a verifier
    // that throws: the adapter's message is what gets compacted into the issue.
    const verifier: SourceVerifier = {
      verify: async () => {
        throw new Error(head + filler + tail)
      },
    }
    const engine = createRavenEngine({ now, sourceVerifier: verifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Report a long verifier detail.',
    }, { sessionId: 'session-compact', signal })
    const refused = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'verify',
      summary: 'A Source whose check reports a long detail.',
      artifact: 'The record states the figure [@LONG1].',
      sources: [{
        sourceId: 'LONG1',
        url: 'https://example.test/long',
        title: 'A long-detail source',
        locator: 'Section 1',
        excerpt: 'the figure as recorded',
        role: 'primary',
      }],
    }, { sessionId: 'session-compact', signal })

    const reported = refused.issues.join(' ')
    // Both ends survive: the diagnosis AND the passage the agent must repair from.
    expect(reported).toContain('diverges from the retrieved source')
    expect(reported).toContain('the figure as it actually reads in the record')
  })

  it('escapes an ampersand in a Source title exactly once', async () => {
    // A12: HTML-escaping first and backslash-escaping second composed, so the
    // entity's own semicolon was escaped too and "&" rendered as "&amp\\;".
    const rendered = renderArtifact('The record [@AMP1].', [{
      sourceId: 'AMP1',
      url: 'https://example.test/ampersand',
      resource: { origin: 'web', uri: 'https://example.test/ampersand' },
      representation: { format: 'markdown', derivation: 'converted', coverage: 'unknown', producedBy: 'web_fetch' },
      title: 'Ways & Means Committee',
      locator: 'Section 1 & 2',
      excerpt: 'excerpt',
      role: 'primary',
      inspectedAt: now(),
      check: {
        status: 'reachable',
        checkedAt: now(),
        statusCode: 200,
        resolvedUrl: 'https://example.test/ampersand',
      },
    }])
    expect(rendered).toContain('Ways &amp; Means Committee')
    // The precise defect: escaping HTML first let the entity's own '&' be re-escaped
    // by the later pass, producing '&amp;amp;'. Assert the doubled entity is absent,
    // because '&amp;' alone survives the buggy order too and would pass vacuously.
    expect(rendered).not.toContain('&amp;amp;')
    expect(rendered).not.toContain('&amp\\;')
    // Exactly one entity per source ampersand, in the title and in the Sources list.
    expect(rendered.match(/&amp;/g)).toHaveLength(3)
    // The Sources list renders the locator through the same escape.
    expect(rendered).toContain('Section 1 &amp; 2')
  })

  it('preserves original local Markdown and verifies it through the unified Source seam', async () => {
    let received: readonly SourceCheckRequest[] = []
    const verifier: SourceVerifier = {
      verify: async (sources) => {
        received = sources
        return sources.map(source => ({ sourceId: source.sourceId, status: 'reachable' as const, checkedAt: now() }))
      },
    }
    const engine = createRavenEngine({ now, sourceVerifier: verifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Use one local Markdown source.',
      sourcePolicy: { localRoots: ['file:///workspace/docs'] },
    }, { sessionId: 'session-local-markdown', signal })
    const markdown = '# Guide\n\nKeep **Markdown** unchanged.'
    const checkpoint = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'read',
      summary: 'Grounded in a local Markdown file.',
      artifact: 'The guide requires Markdown preservation [@LOCAL1].',
      sources: [{
        sourceId: 'LOCAL1',
        title: 'Local guide',
        locator: 'Keep Markdown',
        excerpt: 'Keep **Markdown** unchanged.',
        role: 'user-provided',
        resource: { origin: 'local', uri: 'file:///workspace/docs/guide.md', mediaType: 'text/markdown' },
        representation: { format: 'markdown', derivation: 'original', coverage: 'full', producedBy: 'read', inspectionCallId: 'inspect-local', markdown },
      }],
      claims: [{
        claimId: 'LOCAL-C1',
        text: 'The guide requires Markdown preservation.',
        kind: 'external',
        importance: 'material',
        disposition: 'supported',
        sourceIds: ['LOCAL1'],
      }],
    }, { sessionId: 'session-local-markdown', signal })

    expect(checkpoint.status).toBe('active')
    expect(checkpoint.state.schemaVersion).toBe(5)
    expect(checkpoint.state.sources[0]?.representation?.markdown).toBe(markdown)
    expect(received[0]?.resource).toEqual({ origin: 'local', uri: 'file:///workspace/docs/guide.md', mediaType: 'text/markdown' })
    expect(checkpoint.renderedArtifact).toContain('local; original full Markdown by read')
  })

  it('steers Source Policy on the same Task and immediately defers newly excluded support', async () => {
    const engine = createRavenEngine({ now, sourceVerifier })
    const started = await engine.dispatch(null, {
      action: 'start',
      outcome: 'research',
      request: 'Use only the requested site.',
      sourcePolicy: { allowedWebHosts: ['EXAMPLE.TEST'], preferPrimary: true },
    }, { sessionId: 'session-policy-steer', signal })
    expect(started.state.sourcePolicy.allowedWebHosts).toEqual(['example.test'])
    expect(started.state.sourcePolicy.preferPrimary).toBe(true)

    const checkpoint = await engine.dispatch(started.state, {
      action: 'checkpoint',
      taskId: started.state.taskId,
      stage: 'read',
      summary: 'Allowed evidence.',
      artifact: 'The allowed record states the result [@POLICY1].',
      sources: [{
        sourceId: 'POLICY1',
        url: 'https://sub.example.test/record',
        title: 'Allowed record',
        locator: 'Result',
        excerpt: 'the result',
        role: 'primary',
      }],
      claims: [{
        claimId: 'POLICY-C1', text: 'The allowed record states the result.', kind: 'external',
        importance: 'material', disposition: 'supported', sourceIds: ['POLICY1'],
      }],
    }, { sessionId: 'session-policy-steer', signal })
    const steered = await engine.dispatch(checkpoint.state, {
      action: 'steer',
      taskId: started.state.taskId,
      correction: 'Block that site and keep the Task.',
      sourcePolicy: { allowedWebHosts: [], blockedWebHosts: ['example.test'] },
    }, { sessionId: 'session-policy-steer', signal })

    expect(steered.state.taskId).toBe(started.state.taskId)
    expect(steered.state.sources[0]?.check).toMatchObject({ status: 'unavailable', detail: expect.stringContaining('Task Source Policy') })
    expect(steered.state.claims[0]).toMatchObject({ disposition: 'deferred', deferredFrom: 'supported' })
    expect(steered.state.limitations.some(item => item.sourceId === 'POLICY1')).toBe(true)
    expect(steered.state.steering[0]?.sourcePolicy?.blockedWebHosts).toEqual(['example.test'])

    const relaxed = await engine.dispatch(steered.state, {
      action: 'steer',
      taskId: started.state.taskId,
      correction: 'Allow the site again.',
      sourcePolicy: { blockedWebHosts: [] },
    }, { sessionId: 'session-policy-steer', signal })
    expect(relaxed.state.sources[0]?.check.status).toBe('unchecked')
    expect(relaxed.state.claims[0]).toMatchObject({ disposition: 'deferred', deferredFrom: 'supported' })

    const reverified = await engine.dispatch(relaxed.state, {
      action: 'checkpoint', taskId: started.state.taskId, stage: 'verify',
      summary: 'Allowed evidence reverified.',
      artifact: 'The allowed record states the result [@POLICY1].',
    }, { sessionId: 'session-policy-steer', signal })
    expect(reverified.state.sources[0]?.check.status).toBe('reachable')
    expect(reverified.state.claims[0]?.disposition).toBe('supported')
    expect(reverified.state.claims[0]?.deferredFrom).toBeUndefined()
    expect(reverified.state.limitations.some(item => item.sourceId === 'POLICY1')).toBe(false)

    const completed = await engine.dispatch(reverified.state, {
      action: 'complete', taskId: started.state.taskId, artifact: reverified.state.latestArtifact,
    }, { sessionId: 'session-policy-steer', signal })
    expect(completed.status).toBe('completed')
  })

  it('keeps policy-excluded MCP material out of the verifier and records the limitation', async () => {
    const verify = vi.fn(async (sources: readonly SourceCheckRequest[]) => sources.map(source => ({
      sourceId: source.sourceId, status: 'reachable' as const, checkedAt: now(),
    })))
    const engine = createRavenEngine({ now, sourceVerifier: { verify } })
    const started = await engine.dispatch(null, {
      action: 'start', outcome: 'research', request: 'Use one MCP source.',
      sourcePolicy: { includedMcpSources: ['trusted'], excludedMcpSources: ['blocked'] },
    }, { sessionId: 'session-mcp-policy', signal })
    const result = await engine.dispatch(started.state, {
      action: 'checkpoint', taskId: started.state.taskId, stage: 'read', summary: 'Excluded MCP material.',
      artifact: 'The MCP page states the result [@MCP1].',
      sources: [{
        sourceId: 'MCP1', title: 'MCP page', locator: 'resource body', excerpt: 'states the result',
        resource: { origin: 'mcp', uri: 'mcp://blocked/page', sourceName: 'blocked', mediaType: 'text/plain' },
        representation: { format: 'markdown', derivation: 'converted', coverage: 'unknown', producedBy: 'mcp__blocked__read', inspectionCallId: 'inspect-mcp', markdown: 'The page states the result.' },
      }],
      claims: [{
        claimId: 'MCP-C1', text: 'The MCP page states the result.', kind: 'external', importance: 'material',
        disposition: 'supported', sourceIds: ['MCP1'],
      }],
    }, { sessionId: 'session-mcp-policy', signal })

    expect(result.status).toBe('needs-revision')
    expect(verify).toHaveBeenCalledWith([], signal, expect.objectContaining({ sessionId: 'session-mcp-policy' }))
    expect(result.state.sources[0]?.check.status).toBe('unavailable')
    expect(result.state.claims[0]?.disposition).toBe('deferred')
    expect(result.state.limitations[0]?.detail).toContain('Source Policy')
  })
})
