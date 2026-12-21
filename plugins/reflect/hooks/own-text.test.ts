import { expect, test } from 'claude-code/testing'
import { looksLikeCorrection, ownText } from './register'

const block = (tag: string, body: string) => `<${tag} id="1">\n${body}\n</${tag}>`

test('app-added or pasted blocks do not count as a correction', async () => {
  const note = block('system-reminder', "Don't relay a side session. Never do that, always wait.")
  expect(looksLikeCorrection(ownText(`${note}\nthanks, looks good`))).toBe(false)
  expect(looksLikeCorrection(ownText(block('side-sessions-event', 'the session stopped; do not retry')))).toBe(false)
  expect(ownText(`${note}\nhello`)).toBe('hello')
})

test('a real correction is still caught, even with a big paste beside it', async () => {
  const paste = block('pasted_content', 'x '.repeat(2000))
  expect(looksLikeCorrection(ownText(`no, I said shorter\n${paste}`))).toBe(true)
  expect(looksLikeCorrection(ownText("don't use em dashes"))).toBe(true)
})
