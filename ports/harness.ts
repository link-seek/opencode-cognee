/**
 * Harness adapter port.
 *
 * Only the host-specific seams live here. Memory capture/recall/outbox logic is
 * shared. OpenCode implements this port today; DSH will implement the same
 * contract in a later commit without touching core.
 */
export type HarnessKind = "opencode" | "dsh"

export type ObservedMessage = {
  id?: string
  role: "user" | "assistant"
  text: string
}

export type CaptureEvent =
  | { type: "user"; sessionId: string; id: string; text: string }
  | { type: "assistant"; sessionId: string; id: string; text: string }
  | {
      type: "tool"
      sessionId: string
      callId: string
      name: string
      input: unknown
      result: unknown
      status: "ok" | "error"
    }

export type RequestSnapshot = {
  sessionId: string
  messages: readonly ObservedMessage[]
  kind?: "primary" | "compaction" | "title" | "generate"
}

export interface HarnessCapabilities {
  /** Can the adapter inject memory into the next model request? */
  contextInjection: boolean
  /** Is there a compaction/pre-compact point that can receive memory? */
  compactionAnchor: boolean
  /** Are tool calls observable live, as opposed to scanning at idle? */
  liveToolCapture: boolean
  /** Does the host report quiescence/idle for flush + improve? */
  quiescentHook: boolean
}

export interface MemoryToolDefinition {
  name: "memory_search" | "memory_remember" | "memory_forget" | "memory_status"
  description: string
  input: Record<string, unknown>
  execute: (raw: unknown, context: { sessionId: string }) => Promise<{ content: string }>
}

export interface HarnessAdapter {
  readonly kind: HarnessKind
  readonly capabilities: HarnessCapabilities
  /** Identity is host-specific: OpenCode uses auth.user_id; DSH will use config or Agent meta. */
  resolveIdentity(sessionId: string): Promise<string | null>
  /** Register a before-request handler. The adapter owns injection into its host. */
  onBeforeRequest(handler: (request: RequestSnapshot, memory: string) => void): () => void
  /** Register capture observation. The adapter owns event subscription/debouncing. */
  onCapture(handler: (event: CaptureEvent) => void): () => void
  /** Register quiescence/idle. Absent capability means the adapter does not support it. */
  onQuiescent(handler: (sessionId: string) => Promise<void>): () => void
  /** Register the four memory tools using the host's schema/registry. */
  registerTools(tools: readonly MemoryToolDefinition[]): Promise<void>
}
