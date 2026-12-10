import { describe, expect, it } from 'vitest'

import type { RavenSourceRecord } from '../../src/domain.js'
import { relevantSources, validateArtifactCitations } from '../../src/engine-evidence.js'

const checkedAt = '2026-12-10T00:00:00.000Z'
const registeredUrl = 'https://registered.example/report'
const registeredUnderscoreUrl = 'https://registered.example/a/_b_'
const registeredStarUrl = 'https://registered.example/a/*b*'
const registeredImageUrl = 'https://registered.example/ok.png'

const sourceRecord = (sourceId: string, url: string): RavenSourceRecord => ({
  sourceId,
  url,
  resource: { origin: 'web', uri: url, mediaType: 'text/html' },
  representation: null,
  title: 'Registered report',
  locator: 'Findings',
  excerpt: 'the recorded figure',
  role: 'primary',
  inspectedAt: checkedAt,
  check: { status: 'reachable', checkedAt, statusCode: 200, resolvedUrl: url },
})

const primarySource = sourceRecord('S1', registeredUrl)
const sources: readonly RavenSourceRecord[] = [
  primarySource,
  sourceRecord('S2', registeredUnderscoreUrl),
  sourceRecord('S3', registeredStarUrl),
  sourceRecord('S4', registeredImageUrl),
]

const scan = (artifact: string): void => validateArtifactCitations(artifact, sources, [])

describe('artifact citation scanning', () => {
  it('does not scan a fence opener with an info string nested in a shorter fence', () => {
    const artifact = [
      '```',
      '```js',
      'fetch("https://nested.example/x")',
      '```',
    ].join('\n')
    expect(() => scan(artifact)).not.toThrow()
  })

  it('keeps a shorter fence inside a longer fence as code', () => {
    const artifact = [
      '````markdown',
      '```js',
      'https://longer.example/x',
      '```',
      '````',
    ].join('\n')
    expect(() => scan(artifact)).not.toThrow()
  })

  it('does not scan a four-space indented code block', () => {
    const artifact = 'The command below is quoted:\n\n    curl https://indented.example/x\n'
    expect(() => scan(artifact)).not.toThrow()
  })

  it('does not scan multi-backtick inline code spans', () => {
    const artifact = 'The literal ``https://inline.example/x`` stays code, and ``[1]`` is a marker.'
    expect(() => scan(artifact)).not.toThrow()
  })

  it('separates inline code from adjacent prose without fusing a URL', () => {
    expect(() => scan('Prefix `h`ttps://unregistered.example/x suffix.')).not.toThrow()
  })

  it('still rejects a prose URL next to an inline code span', () => {
    expect(() => scan('Literal `https://inline.example/x` then https://prose.example/y.')).toThrow('unregistered external URL')
  })

  it('preserves emphasis delimiters inside bare URLs', () => {
    expect(() => scan(`See ${registeredUnderscoreUrl} and ${registeredStarUrl} now.`)).not.toThrow()
    expect(() => scan('See https://registered.example/report/_unregistered_ now.')).toThrow('unregistered external URL')
    expect(() => scan('See https://registered.example/report/*unregistered* now.')).toThrow('unregistered external URL')
    expect(() => scan('See https://registered.example/report/**unregistered** now.')).toThrow('unregistered external URL')
  })

  it('scans image alt text as well as the image destination', () => {
    expect(() => scan('![https://evil.example/alt](https://registered.example/ok.png)')).toThrow('unregistered external URL')
    expect(() => scan('![a report figure](https://registered.example/ok.png)')).not.toThrow()
    expect(() => scan('![alt](https://unregistered.example/image.png)')).toThrow('unregistered external URL')
  })

  it('ignores YAML frontmatter and link reference definitions', () => {
    const artifact = [
      '---',
      'endpoint: https://frontmatter.example/api',
      '---',
      '',
      'Body with no URL.',
      '',
      '[ref]: https://definition.example/doc',
    ].join('\n')
    expect(() => scan(artifact)).not.toThrow()
  })

  it('strips BOM, CRLF, and a closing frontmatter marker', () => {
    const artifact = '\uFEFF---\r\nendpoint: https://frontmatter.example/api\r\n...\r\nBody.\r\n'
    expect(() => scan(artifact)).not.toThrow()
  })

  it('strips empty frontmatter and still scans the body', () => {
    expect(() => scan('---\n---\nhttps://prose.example/x')).toThrow('unregistered external URL')
  })

  it('does not swallow a document when a leading thematic break has no closing marker', () => {
    expect(() => scan('---\nhttps://unregistered.example/x')).toThrow('unregistered external URL')
  })

  it('treats a four-dash line as a thematic break rather than frontmatter', () => {
    expect(() => scan('----\nhttps://unregistered.example/x')).toThrow('unregistered external URL')
  })

  it('accepts frontmatter closed by a final marker at EOF', () => {
    expect(() => scan('---\ntitle: https://hidden.example/x\n---')).not.toThrow()
    expect(() => scan('---\ntitle: https://hidden.example/x\n...')).not.toThrow()
  })

  it('scans prose in blockquotes, lists, and headings', () => {
    expect(() => scan('> A quote asserts https://unregistered.example/x.')).toThrow('unregistered external URL')
    expect(() => scan('- A list item asserts https://unregistered.example/x.')).toThrow('unregistered external URL')
    expect(() => scan('# https://unregistered.example/x')).toThrow('unregistered external URL')
  })

  it('still excludes fenced code inside a blockquote', () => {
    expect(() => scan('> ```\n> https://blocked.example/x\n> ```')).not.toThrow()
  })

  it('scans an inline link destination as prose', () => {
    expect(() => scan('See [the report](https://unregistered.example/x).')).toThrow('unregistered external URL')
    expect(() => scan(`See [the report](${registeredUrl}).`)).not.toThrow()
  })

  it('extracts citations from prose and authorizes a registered prose URL', () => {
    const artifact = `The figure is recorded [@S1] and linked as ${registeredUrl}.`
    expect(() => scan(artifact)).not.toThrow()
    expect(relevantSources(artifact, sources, [])).toEqual([primarySource])
  })
})
