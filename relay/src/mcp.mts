import type * as acp from '@agentclientprotocol/sdk/unstable'
import { isRecord } from '../../hooks/acp/json.js'
import { MCP_GRANT } from '../../hooks/acp/mcp.js'

export function mcpGrants(value: string | undefined): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(value || '[]')
    return Array.isArray(parsed) && parsed.every((g) => typeof g === 'string' && MCP_GRANT.test(g)) ? parsed : undefined
  } catch {
    return undefined
  }
}

const only = (value: unknown, ...keys: string[]): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).every((key) => keys.includes(key))

// codex-acp 2.6.0 sends the identity on tool_call and only the id on request_permission.
// Inspect the wire objects before the SDK drops unrecognized fields. A new permission field
// anywhere in either envelope disqualifies the call. The tool arguments are opaque.
function identity(update: Record<string, unknown>) {
  const input = update.rawInput
  if (
    !only(update, 'sessionUpdate', 'toolCallId', 'title', 'kind', 'status', 'rawInput', '_meta') ||
    !only(update._meta, 'is_mcp_tool_call') ||
    update._meta.is_mcp_tool_call !== true ||
    update.kind !== 'execute' ||
    update.status !== 'in_progress' ||
    !only(input, 'server', 'tool', 'arguments') ||
    typeof input.server !== 'string' ||
    typeof input.tool !== 'string' ||
    !/^[A-Za-z0-9_.-]+$/.test(input.server) ||
    !/^[A-Za-z0-9_.-]+$/.test(input.tool)
  )
    return undefined
  return { server: input.server, tool: input.tool }
}

function approval(params: Record<string, unknown>, call: Record<string, unknown>) {
  return (
    only(params, 'sessionId', 'toolCall', 'options', '_meta') &&
    only(params._meta, 'is_mcp_tool_approval') &&
    params._meta.is_mcp_tool_approval === true &&
    only(call, 'toolCallId', 'kind', 'status') &&
    call.kind === 'execute' &&
    call.status === 'pending' &&
    Array.isArray(params.options) &&
    params.options.every((o) => only(o, 'optionId', 'name', 'kind')) &&
    params.options.filter((o) => o.kind === 'allow_once' || o.optionId === 'allow_once').length === 1 &&
    params.options.some((o) => o.kind === 'allow_once' && o.optionId === 'allow_once')
  )
}

export function mcpCalls() {
  const pending = new Map<string, { server: string; tool: string }>()
  const ready = new Map<acp.JsonRpcId, { key: string; server: string; tool: string }>()
  function observe(message: acp.AnyMessage) {
    if (!('method' in message) || !isRecord(message.params)) return
    if ('id' in message) ready.delete(message.id)
    const p = message.params
    if (typeof p.sessionId !== 'string' || !p.sessionId) return
    const request = message.method === 'session/request_permission' && 'id' in message
    const call = request ? p.toolCall : message.method === 'session/update' ? p.update : undefined
    if (!isRecord(call) || typeof call.toolCallId !== 'string' || !call.toolCallId) return
    const key = JSON.stringify([p.sessionId, call.toolCallId])
    const tool = pending.get(key)
    if (request) {
      pending.delete(key)
      if (tool && approval(p, call)) ready.set(message.id, { key, ...tool })
    } else if (call.sessionUpdate === 'tool_call') {
      pending.delete(key)
      const start = only(p, 'sessionId', 'update') && identity(call)
      if (!tool && start) pending.set(key, start)
    } else if (call.sessionUpdate === 'tool_call_update') pending.delete(key)
  }
  return {
    observe,
    take(id: acp.JsonRpcId, params: acp.RequestPermissionRequest) {
      const known = ready.get(id)
      ready.delete(id)
      return known?.key === JSON.stringify([params.sessionId, params.toolCall.toolCallId]) ? known : undefined
    },
    clear() {
      pending.clear()
      ready.clear()
    },
  }
}
