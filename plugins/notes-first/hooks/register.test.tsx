import { expect, test } from 'claude-code/testing'
import { nextBand } from './register'

test('the band offers at 250k, snoozes, and starts over after a compaction', async () => {
  expect(nextBand(null, 100_000, 250_000).band, 'small chat: nothing').toBeNull()
  expect(nextBand(null, 260_000, 250_000).band, 'big chat: offer').toEqual({ phase: 'offer', tokens: 260_000 })
  expect(nextBand(null, 280_000, 310_000).band, 'snoozed: nothing yet').toBeNull()
  expect(nextBand(null, 320_000, 310_000).band?.phase, 'past the snooze: offer again').toBe('offer')
  const sent = { phase: 'sent', tokens: 260_000 } as const
  expect(nextBand(sent, 300_000, 250_000).band, 'sent stays sent').toEqual(sent)
  expect(nextBand(sent, 40_000, 310_000), 'after /compact: reset').toEqual({ band: null, snooze: 250_000 })
})

const settle = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

test('Update notes sends the notes request as your prompt', async ($, on) => {
  const sent: string[] = []
  on('env.get', async () => ({ value: undefined }) as never)
  on('fs.exists', async () => ({ value: false }) as never)
  on('session.measure', async ($, e) => ({ changed: (e as { changed: string[] }).changed }) as never)
  on('prompt.submit', async ($, e) => {
    sent.push(e.text)
    return { text: e.text } as never
  })
  on('ui.render', () => null as never)

  await $.session.measure({ context: { tokens: 262_000 }, changed: ['context'] } as never)
  await settle()

  const ui = await $.ui.mount({ plugin: 'notes-first', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false } } as never)
  expect((await ui.find({ type: 'Text', text: /262k/ }))?.text).toContain('Update your notes and memory')
  await ui.press({ key: 'update' })
  await settle()
  expect(sent.length, 'one prompt sent').toBe(1)
  expect(sent[0]).toContain('update the notes for this work')
  expect(await ui.find({ type: 'Text', text: /tap Refresh/ }), 'band says what is next').toBeDefined()
  await ui.unmount()
})
