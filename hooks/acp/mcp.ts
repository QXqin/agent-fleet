// One server (or a nonempty prefix) and one exact tool.
export const MCP_GRANT = /^[A-Za-z0-9_.-]+\*?\/[A-Za-z0-9_.-]+$/

export function matchesMcp(grants: readonly string[], server: string, tool?: string): boolean {
  return grants.some((grant) => {
    const [pattern, name] = grant.split('/')
    if (!pattern || (tool !== undefined && tool !== name)) return false
    return pattern.endsWith('*') ? server.startsWith(pattern.slice(0, -1)) : server === pattern
  })
}
