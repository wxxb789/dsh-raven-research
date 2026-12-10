import { describe, expect, it } from 'vitest'

import type { RavenSourceRecord } from '../../src/domain.js'
import { relevantSources, validateArtifactCitations } from '../../src/engine-evidence.js'

const checkedAt = '2026-12-10T00:00:00.000Z'
const registeredUrl = 'https://registered.example/report'
const sources: readonly RavenSourceRecord[] = [{
  sourceId: 'S1',
  url: registeredUrl,
  resource: { origin: 'web', uri: registeredUrl, mediaType: 'text/html' },
  representation: null,
  title: 'Registered report',
  locator: 'Findings',
  excerpt: 'the recorded figure',
  role: 'primary',
  inspectedAt: checkedAt,
  check: { status: 'reachable', checkedAt, statusCode: 200, resolvedUrl: registeredUrl },
}]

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

  it('scans an inline link destination as prose', () => {
    expect(() => scan('See [the report](https://unregistered.example/x).')).toThrow('unregistered external URL')
    expect(() => scan(`See [the report](${registeredUrl}).`)).not.toThrow()
  })

  it('extracts citations from prose and authorizes a registered prose URL', () => {
    const artifact = `The figure is recorded [@S1] and linked as ${registeredUrl}.`
    expect(() => scan(artifact)).not.toThrow()
    expect(relevantSources(artifact, sources, [])).toEqual([...sources])
  })
})
