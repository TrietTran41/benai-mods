/** The band: hidden, offered at a size, or sent (notes asked for in this chat). */
export type Band = { phase: 'offer' | 'sent'; tokens: number } | null

declare module 'claude-code' {
  interface PluginState {
    'notes-first': {
      band: Band
      /** No offer again until the chat reaches this many tokens. */
      snoozedTo: number
    }
  }
}
