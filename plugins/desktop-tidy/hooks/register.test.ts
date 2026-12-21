import { expect, test } from 'claude-code/testing'
import { isLooseOnDesktop } from './register'

// On Windows the engine hands $.fs a native path: compare in one form.
const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()

test('only a file straight on the Desktop counts as loose', async () => {
  const desks = ['c:/users/test/desktop']
  expect(isLooseOnDesktop('C:\\Users\\Test\\Desktop\\notes.txt', desks)).toBe(true)
  expect(isLooseOnDesktop('C:/Users/Test/Desktop/notes.txt', desks)).toBe(true)
  expect(isLooseOnDesktop('C:\\Users\\Test\\Desktop\\Work\\notes.txt', desks)).toBe(false)
  expect(isLooseOnDesktop('C:\\Users\\Test\\Documents\\notes.txt', desks)).toBe(false)
})

function setup(on: Parameters<Parameters<typeof test>[1]>[1], existing: string[] = [], switches = '') {
  const env: Record<string, string> = { USERPROFILE: 'C:\\Users\\Test' }
  const files = new Set(existing.map(norm))
  on('env.get', async ($, e) => ({ value: env[(e as { name: string }).name] }) as never)
  on('fs.exists', async ($, e) => {
    const p = norm((e as { path: string }).path)
    return { value: files.has(p) || (switches !== '' && p.endsWith('/mods/switches.json')) } as never
  })
  on('fs.read', async () => ({ value: switches }) as never)
  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  // Beneath the mod: the Write itself, which succeeds.
  on('tool.call', async () => ({ result: {} }) as never)
}

test('a new loose Desktop file is refused; subfolders and existing files are fine', async ($, on) => {
  setup(on, ['C:\\Users\\Test\\Desktop\\old.txt'])
  await $.session.start({ cwd: 'C:\\Users\\Test\\Desktop', surface: 'desktop', isInteractive: true } as never)

  const loose = await $.tool.call({ tool: 'Write', file_path: 'C:\\Users\\Test\\Desktop\\new.txt', content: 'x' } as never)
  expect((loose as { deny?: string }).deny ?? '', 'refused with a reason').toContain('Desktop subfolder')

  const inFolder = await $.tool.call({ tool: 'Write', file_path: 'C:\\Users\\Test\\Desktop\\Work\\new.txt', content: 'x' } as never)
  expect((inFolder as { deny?: string }).deny, 'subfolder allowed').toBeUndefined()

  const existing = await $.tool.call({ tool: 'Write', file_path: 'C:\\Users\\Test\\Desktop\\old.txt', content: 'x' } as never)
  expect((existing as { deny?: string }).deny, 'existing file allowed').toBeUndefined()
})

test('switched off in /mods, nothing is refused', async ($, on) => {
  setup(on, [], JSON.stringify({ 'desktop-tidy': false }))
  await $.session.start({ cwd: 'C:\\', surface: 'desktop', isInteractive: true } as never)
  const loose = await $.tool.call({ tool: 'Write', file_path: 'C:\\Users\\Test\\Desktop\\new.txt', content: 'x' } as never)
  expect((loose as { deny?: string }).deny).toBeUndefined()
})
