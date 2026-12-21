import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { Band } from '../types'

// Notes First, an add-on to Handoff. When the chat reaches Handoff's offer size
// (250k tokens), a band above the prompt offers to update the notes and memory
// first. One tap sends Claude that request; then Handoff's Refresh moves the work.

const NAME = 'notes-first'
const OFFER_AT = 250_000
const SNOOZE = 50_000

const band = atom({ plugin: 'notes-first', key: 'band' } as const, null as Band)
const snoozedTo = atom({ plugin: 'notes-first', key: 'snoozedTo' } as const, OFFER_AT)

export const NOTES_PROMPT = `This chat is getting long and I'm about to move to a fresh one with Handoff.
Before that, update the notes for this work: the project's notes file and your memory, with what we did, what we decided and what is left.
Keep to the memory rules. Then tell me in one line that it's done, so I can tap Refresh.`

const short = (tokens: number) => `${Math.round(tokens / 1000)}k`

let claudeDir = ''
async function isOff($: EngineInterface) {
  try {
    if (!claudeDir) {
      const v = (x: string | undefined) => (x ?? '').trim()
      const home = v(await $.env.get('USERPROFILE').catch(() => undefined)) || v(await $.env.get('HOME').catch(() => undefined))
      claudeDir = (v(await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined)) || `${home}/.claude`).replace(/\\/g, '/')
    }
    const path = `${claudeDir}/mods/switches.json`
    if (!(await $.fs.exists(path))) return false
    return (JSON.parse(String(await $.fs.read(path))) as Record<string, unknown>)[NAME] === false
  } catch {
    return false
  }
}

// What the band should be at this size: pure, so the tests can hold it.
export function nextBand(current: Band, tokens: number, snooze: number): { band: Band; snooze: number } {
  // A compaction or /clear brings the count down: start over.
  if (tokens < OFFER_AT) return { band: null, snooze: OFFER_AT }
  if (current?.phase === 'sent') return { band: current, snooze }
  if (tokens >= snooze) return { band: { phase: 'offer', tokens }, snooze }
  return { band: current, snooze }
}

async function check($: EngineInterface, tokens: number) {
  const r = nextBand(await read($, band), tokens, await read($, snoozedTo))
  await update($, band, () => r.band)
  await update($, snoozedTo, () => r.snooze)
}

export const register: Register = on => {
  on('session.measure', async ($, e, next) => {
    void check($, e.context.tokens ?? 0).catch(() => undefined)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const b = await read($, band)
    if (!b || e.props.hasSurvey || (await isOff($))) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)

    if (b.phase === 'sent') {
      return (
        <Box gap="sm">
          <Text dimColor>Notes asked for. When Claude says they're saved, tap Refresh in the Handoff band.</Text>
          <Button key="close" label="Close" onPress={() => update($, band, () => null)} />
        </Box>
      )
    }

    return (
      <Box gap="sm">
        <Text>This chat is at {short(b.tokens)}. Update your notes and memory before the handoff?</Text>
        <Button
          key="update"
          label="Update notes"
          onPress={async () => {
            await update($, band, () => ({ phase: 'sent', tokens: b.tokens }))
            await $.prompt.submit({ text: NOTES_PROMPT, asUser: true, consent: 'Pressed Update notes in the Notes First band' })
          }}
        />
        <Button
          key="later"
          label="Not now"
          onPress={async () => {
            await update($, snoozedTo, () => b.tokens + SNOOZE)
            await update($, band, () => null)
          }}
        />
      </Box>
    )
  })
}
