export type Choice = {
  model?: string
  tools?: string
  thinking?: string
  folder?: string // the folder the harness works in, set by the agent's first message; none: the session's
}
declare module 'claude-code' {
  interface EngineInterface {
    fleetSteps: { wait: (input: { agentId: string; turnId: string }) => Promise<void> }
    fleetChildren: { wait: (input: { key: string }) => Promise<void> }
  }
}
