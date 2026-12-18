// fleet's side of pi's gate (pi-extension/gate.ts), whose header has the start handshake. pi starts with all its tools; the gate lets a tool
// other than read, grep, find and ls run only while the newest user message carries a write marker:
// a first line `fleet-gate: write <nonce> <mac>`, the mac an HMAC-SHA256 of the nonce under a key made
// for this run alone. fleet writes the marker only for a message whose own tools line says write, outside
// plan mode; the person and Claude still write `tools: write`. The key reaches the gate in a file the
// gate reads and overwrites at load, before any model call, never in the environment its tools inherit;
// the gate takes each nonce once. Text anywhere else, a `tools: write` line included, is read-only.
//
// The engine's crypto.subtle has digest alone, so HMAC is built on it (RFC 2104), as the gate checks it
// with node:crypto.

const encoder = new TextEncoder()

export const toHex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
export const randomHex = (bytes: number) => toHex(crypto.getRandomValues(new Uint8Array(bytes)))

const sha256 = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', data))

// HMAC-SHA256 of text under a hex key no longer than SHA-256's 64-byte block.
export async function hmacHex(keyHex: string, text: string): Promise<string> {
  const key = new Uint8Array(64)
  key.set((keyHex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)))
  const message = encoder.encode(text)
  const inner = new Uint8Array(64 + message.length)
  const outer = new Uint8Array(64 + 32)
  for (let i = 0; i < 64; i += 1) {
    inner[i] = (key[i] ?? 0) ^ 0x36
    outer[i] = (key[i] ?? 0) ^ 0x5c
  }
  inner.set(message, 64)
  outer.set(await sha256(inner), 64)
  return toHex(await sha256(outer))
}

export const MARKER_PREFIX = 'fleet-gate: write'
// The tools fleet asks pi for (--tools): its built-in ones alone, as the gate allows (pi-extension/gate.ts TOOLS).
export const BUILT_IN_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']
// What the gate writes over the key file once it is loaded: proof that this run's gate, holding this
// run's key, is in place.
export const readyProof = (key: string) => hmacHex(key, 'ready')
// What fleet writes over the ready proof once it has checked it: the gate lets the task start on it.
export const goProof = async (key: string) => `go ${await hmacHex(key, 'go')}`

export type Gate = {
  readonly key: string // 32 random bytes, hex
  readonly file: string // where the key waits for the gate, then the gate's ready proof
}

// The marker that lets the message after it write, once.
export async function writeMarker(gate: Pick<Gate, 'key'>): Promise<string> {
  const nonce = randomHex(16)
  return `${MARKER_PREFIX} ${nonce} ${await hmacHex(gate.key, `write:${nonce}`)}`
}
