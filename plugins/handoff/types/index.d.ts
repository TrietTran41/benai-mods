export type StepStatus = 'wait' | 'run' | 'done' | 'fail'

export type Step = {
  label: string
  /** A short result after the label: "412 messages", "23 s". */
  detail: string
  status: StepStatus
}

export type Panel = {
  /** offer: the Refresh row. waiting: queued until the turn ends. working: the steps. ready: the buttons. failed: the error and Try again. */
  phase: 'offer' | 'waiting' | 'working' | 'ready' | 'failed'
  tokens: number
  steps: Step[]
  /** Where the handoff is saved, absolute, forward slashes. */
  file: string
  words: number
  error: string
  /** A line under the buttons: "Copied", "Could not open the file". */
  note: string
}

declare module 'claude-code' {
  interface PluginState {
    handoff: { panel: Panel | null; tick: number }
  }
}
