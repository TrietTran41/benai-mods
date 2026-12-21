/** One edit's note: being written, written, or failed (nothing drawn). */
export type Note = { status: 'writing' | 'done' | 'failed'; text: string }

declare module 'claude-code' {
  interface PluginState {
    'explain-change': {
      /** /explain turned on in this chat. */
      isOn: boolean
      /** Notes by the edit's tool_use_id, the newest 50. */
      notes: Record<string, Note>
    }
  }
}
