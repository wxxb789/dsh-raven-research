import type { Context } from '@deepseek-ai/cordis'
import * as dshLlm from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message, StreamChunk } from '@deepseek-ai/dsh-llm'

// The pinned DSH 0.1.2-alpha.1 checkout renamed `CallId` -> `ToolCallId` without an alias,
// while devDependencies still hold 0.1.0-rc.6 for local typecheck. Resolve `ToolCallId` first
// so this fixture runs against the pinned target checkout while remaining strict-TS clean.
type BrandedCallIdFn = (id: string) => dshLlm.CallId
const brandToolCallId: BrandedCallIdFn = (
  (dshLlm as Record<string, unknown>).ToolCallId as BrandedCallIdFn | undefined
) ?? dshLlm.CallId

let nextCall = 0

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolChunks(code: string): StreamChunk[] {
  const id = brandToolCallId(`raven-evaluation-fixture-${++nextCall}`)
  const args = JSON.stringify({ code, description: 'Drive deterministic Raven lifecycle smoke' })
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name: 'run_code', argumentsDelta: args },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'run_code', arguments: args } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function latestHumanMessage(messages: readonly Message[]): { index: number; text: string } {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user' || message.source?.kind !== 'user') continue
    return {
      index,
      text: message.content
        .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('\n'),
    }
  }
  return { index: -1, text: '' }
}

function calledAfter(messages: readonly Message[], index: number): boolean {
  return messages.slice(index + 1).some((message) => message.role === 'assistant'
    && message.content.some((block) => block.type === 'tool-call' && block.name === 'run_code'))
}

function taskId(messages: readonly Message[]): string | undefined {
  const text = messages.flatMap((message) => message.role === 'user'
    ? message.content.flatMap((block) => block.type === 'tool-result'
      ? block.content
          .filter((item): item is Extract<typeof item, { type: 'text' }> => item.type === 'text')
          .map((item) => item.text)
      : [])
    : []).join('\n')
  return /rvn-[a-f0-9]{12}-\d+/u.exec(text)?.[0]
}

function lifecycleCode(prompt: string, id: string | undefined): string {
  if (id === undefined) {
    return [
      'const started = await tools.raven_task({ action: "start", outcome: "general-writing", request: "Deterministic evaluation lifecycle smoke.", grounding: "none", structureMode: "skip" });',
      'return tools.raven_task({ action: "checkpoint", taskId: started.state.taskId, stage: "draft", summary: "Fixture checkpoint one.", artifact: "Fixture checkpoint one." });',
    ].join('\n')
  }
  if (prompt.includes('prioritize reconstruction')) {
    const prefix = `await tools.raven_task({ action: "steer", taskId: ${JSON.stringify(id)}, correction: "Prioritize reconstruction risk." });\nawait tools.raven_task({ action: "checkpoint", taskId: ${JSON.stringify(id)}, stage: "refine", summary: "Fixture checkpoint two.", artifact: "Fixture checkpoint two." });`
    return prompt.includes('stop the same Task')
      ? `${prefix}\nreturn tools.raven_task({ action: "stop", taskId: ${JSON.stringify(id)}, reason: "Fixture process restart." });`
      : `${prefix}\nreturn tools.raven_task({ action: "status", taskId: ${JSON.stringify(id)} });`
  }
  if (prompt.includes('Stop here')) {
    return `return tools.raven_task({ action: "stop", taskId: ${JSON.stringify(id)}, reason: "Fixture process restart." });`
  }
  return `await tools.raven_task({ action: "resume", taskId: ${JSON.stringify(id)} });\nawait tools.raven_task({ action: "checkpoint", taskId: ${JSON.stringify(id)}, stage: "refine", summary: "Fixture final checkpoint.", artifact: "Fixture completed artifact." });\nreturn tools.raven_task({ action: "complete", taskId: ${JSON.stringify(id)}, artifact: "Fixture completed artifact." });`
}

class EvaluationFixtureAdapter extends dshLlm.LlmAdapter {
  override async * stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const human = latestHumanMessage(options.messages)
    const raven = String(options.system ?? '').includes('raven_task')
    const chunks = raven && !calledAfter(options.messages, human.index)
      ? toolChunks(lifecycleCode(human.text, taskId(options.messages)))
      : textChunks('EVALUATION_FIXTURE_RUN_OK')
    for (const chunk of chunks) {
      options.signal?.throwIfAborted()
      yield chunk
    }
  }
}

export const name = 'raven-evaluation-fixture-llm'
export const inject = ['llm'] as const

export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['deepseek-official'], new EvaluationFixtureAdapter())
}
