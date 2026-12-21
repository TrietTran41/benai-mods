import { expect, test } from 'claude-code/testing'
import { isBrainDump, ownWords } from './register'

const many = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ')

test('a short prompt with app-added or pasted blocks is not a brain dump', async () => {
  const short = 'brain dump mod is broken, i send short prompt, it flag as brain dump'
  expect(isBrainDump(short)).toBe(false)
  expect(isBrainDump(`<system-reminder>\n${many(400)}\n</system-reminder>\n${short}`)).toBe(false)
  expect(isBrainDump(`${short}\n<pasted_content id="074e">\n${many(1400)}\n</pasted_content>`)).toBe(false)
  expect(isBrainDump(`<side-sessions-event><x a="1">${many(300)}</x></side-sessions-event> ok do it`)).toBe(false)
  expect(isBrainDump(`fix this\n\`\`\`\n${many(500)}\n\`\`\``)).toBe(false)
  expect(ownWords(`<a>${many(50)}</a> one two three`)).toBe(3)
})

test('a long typed brain dump is still caught', async () => {
  expect(isBrainDump(many(150))).toBe(true)
  expect(isBrainDump(`${many(150)}\n<system-reminder>note</system-reminder>`)).toBe(true)
  expect(isBrainDump(`I want this, maybe x < y and z > w, ${many(130)}`)).toBe(true)
})
