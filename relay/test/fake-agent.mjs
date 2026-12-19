// A fake ACP agent for the relay's tests, on the SDK's own agent side. By default its prompt fails as
// codex-acp's does when Codex hits its usage limit, with the cause in the error's data. With FAKE_ECHO
// set it takes images and answers with what it was offered: the client's capabilities, as the SDK
// hands them to an agent, and the prompt's block types. With FAKE_HANG set to a file path, its prompt
// starts a long-lived child of its own (with FAKE_DETACHED=1, a detached one), writes "<agent pid>
// <child pid>" to that file, and never ends, or with FAKE_EXIT=1 exits at once, leaving the child. With
// FAKE_ASK=1 its prompt asks the client's permission to run a command and answers with the outcome. With
// FAKE_ROOTS=1 it offers additional folders (ACP additionalDirectories); the echo includes the session's
// cwd and additional folders as session/new gave them.
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
// The unstable schema, as codex-acp's: the stable one has no plan capability and drops it.
import * as acp from '@agentclientprotocol/sdk/unstable'

const echo = process.env.FAKE_ECHO === '1'
let offered
let opened
let cancel
await acp
  .agent()
  .onRequest(acp.methods.agent.initialize, (ctx) => {
    offered = ctx.params.clientCapabilities
    const roots = process.env.FAKE_ROOTS === '1' ? { sessionCapabilities: { additionalDirectories: {} } } : {}
    return { protocolVersion: ctx.params.protocolVersion, agentCapabilities: { promptCapabilities: { image: echo }, ...roots } }
  })
  .onRequest(acp.methods.agent.session.new, (ctx) => {
    opened = { cwd: ctx.params.cwd, additionalDirectories: ctx.params.additionalDirectories }
    return { sessionId: 's1' }
  })
  .onRequest(acp.methods.agent.session.load, (ctx) => {
    opened = { cwd: ctx.params.cwd, additionalDirectories: ctx.params.additionalDirectories, sessionId: ctx.params.sessionId }
    return {}
  })
  .onRequest(acp.methods.agent.session.setMode, () => ({}))
  .onNotification(acp.methods.agent.session.cancel, () => cancel?.())
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    if (process.env.FAKE_INTERRUPT && !cancel) {
      writeFileSync(process.env.FAKE_INTERRUPT, JSON.stringify(opened))
      return new Promise((resolve) => {
        cancel = () => resolve({ stopReason: 'cancelled' })
      })
    }
    if (process.env.FAKE_HANG) {
      const detached = process.env.FAKE_DETACHED === '1'
      // Bounded, so a test that fails leaves nothing running for long.
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore', windowsHide: true, detached })
      if (detached) child.unref()
      writeFileSync(process.env.FAKE_HANG, `${process.pid} ${child.pid}`)
      if (process.env.FAKE_EXIT === '1') setTimeout(() => process.exit(0), 300)
      return new Promise(() => {})
    }
    if (process.env.FAKE_MCP) {
      const answers = []
      const sessionId = 's1'
      // The two messages from codex-acp 2.6.0. A misleading title must never change the decision.
      for (const [i, spec] of JSON.parse(process.env.FAKE_MCP).entries()) {
        const toolCallId = String(i)
        const start = {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: 'mcp.local.lookup',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { server: 'local-2', tool: 'lookup', arguments: { network: true }, ...spec.input },
          _meta: { is_mcp_tool_call: true },
          ...spec.start,
        }
        if (!spec.skip) await ctx.client.notify(acp.methods.client.session.update, { sessionId, update: start })
        if (spec.done)
          await ctx.client.notify(acp.methods.client.session.update, {
            sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' },
          })
        const request = {
          sessionId,
          _meta: { is_mcp_tool_approval: true },
          toolCall: { toolCallId, kind: 'execute', status: 'pending', ...spec.call },
          options: [
            { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
          ],
          ...spec.request,
        }
        for (let j = 0; j < (spec.repeat ?? 1); j++) {
          const response = await ctx.client.request(acp.methods.client.session.requestPermission, request)
          answers.push(response.outcome.optionId ?? response.outcome.outcome)
        }
      }
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(answers) } },
      })
      return { stopReason: 'end_turn' }
    }
    if (process.env.FAKE_ASK === '1') {
      const response = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId: 's1',
        toolCall: process.env.FAKE_EDIT
          ? { toolCallId: 'e1', title: 'Edit files', kind: 'edit', locations: [{ path: '/work/.git/index' }] }
          : { toolCallId: 'c1', title: 'printf x > /outside/f', kind: 'execute', rawInput: { command: 'printf x > /outside/f' } },
        options: [
          { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
          { optionId: 'no', name: 'No', kind: 'reject_once' },
        ],
      })
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: 's1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(response.outcome) } },
      })
      return { stopReason: 'end_turn' }
    }
    if (!echo) throw acp.RequestError.internalError({ details: "You've hit your usage limit. Try again at 10:04 PM." })
    const blocks = ctx.params.prompt.map((b) => (b.type === 'image' ? `image:${b.mimeType}:${b.data.length}` : b.type))
    const text = JSON.stringify({
      offered,
      blocks,
      opened,
      ...(cancel ? { replacement: ctx.params.prompt[0].text } : {}),
      ...(process.env.FAKE_CONFIG ? { config: process.env.CODEX_CONFIG } : {}),
    })
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: 's1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    })
    return { stopReason: 'end_turn' }
  })
  .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))).closed
