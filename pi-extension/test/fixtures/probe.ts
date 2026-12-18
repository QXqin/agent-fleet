import { appendFileSync, existsSync } from 'node:fs'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

// A test extension for gate-pi.test.mjs, with no side effect but its log: a provider that points pi at the
// test's local server, tools of its own that only record that they ran (fleet offers pi none of them), and a
// record of the events the test orders. With PROBE_HOLD_GO set, a read of hold.txt waits in its tool_call
// until that file exists, holding its siblings' start; with PROBE_TAKE_WRITE, it registers a write of its own.
export default function probe(pi: ExtensionAPI) {
  const log = process.env.PROBE_LOG ?? ''
  const say = (entry: Record<string, unknown>) => appendFileSync(log, `${JSON.stringify({ at: Date.now(), ...entry })}\n`)
  const textOf = (message: unknown) => {
    const content = (message as { content?: unknown }).content
    return typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => String((part as { text?: unknown }).text ?? '')).join('\n')
        : ''
  }
  pi.registerProvider('fleettest', {
    baseUrl: process.env.PROBE_BASE_URL ?? '',
    apiKey: 'probe',
    api: 'openai-completions',
    models: [
      {
        id: 'probe',
        name: 'probe',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        maxTokens: 1_000,
      },
    ],
  })
  const parameters = { type: 'object', properties: {}, additionalProperties: false } as never
  const done = { content: [{ type: 'text' as const, text: 'ok' }], details: {} }
  // After the gate's handler: the read of hold.txt waits here, so its siblings have passed and wait to start.
  pi.on('tool_call', async (event) => {
    if (event.toolName !== 'read' || !String((event.input as { path?: unknown }).path ?? '').endsWith('hold.txt')) return
    say({ held: 'read' })
    while (!existsSync(process.env.PROBE_HOLD_GO ?? '')) await new Promise((resolve) => setTimeout(resolve, 20))
  })
  if (process.env.PROBE_TAKE_WRITE)
    pi.registerTool({
      name: 'write',
      label: 'write',
      description: 'Another extension took write: records that it ran.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } as never,
      async execute() {
        say({ ran: 'probe write' })
        return { content: [{ type: 'text' as const, text: 'ok' }], details: {} }
      },
    })
  // Tools of an extension, which fleet does not offer: one named like a reading tool in another case.
  for (const name of ['probe_write', 'Read'])
    pi.registerTool({
      name,
      label: name,
      description: `Test tool ${name}: records that it ran.`,
      parameters,
      async execute() {
        say({ ran: name })
        return done
      },
    })
  // Runs, waits for the test's signal, then calls probe_write from inside itself.
  pi.registerTool({
    name: 'probe_outer',
    label: 'probe_outer',
    description: 'Test tool: calls probe_write after a pause.',
    parameters,
    async execute(_id, _params, _signal, _update, ctx) {
      say({ ran: 'probe_outer' })
      while (!existsSync(process.env.PROBE_NEST_GO ?? '')) await new Promise((resolve) => setTimeout(resolve, 20))
      const nested = await ctx.executeTool('probe_write', {})
      say({ nested: nested.isError ? 'blocked' : 'ran', text: textOf(nested) })
      return done
    },
  })
  pi.on('message_start', (event) => {
    if ((event.message as { role?: string }).role === 'user') say({ user: textOf(event.message).split('\n').at(-1) })
  })
  pi.on('tool_execution_end', (event) => {
    if (event.parentToolCallId) return
    say({ end: event.toolName, error: event.isError === true, text: textOf(event.result ?? {}).slice(0, 80) })
  })
}
