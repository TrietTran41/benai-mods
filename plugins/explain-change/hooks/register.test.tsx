import { expect, test } from 'claude-code/testing'
import { describe, tidy, withNote } from './register'

test('what the model is shown, and the notes kept', async () => {
  expect(describe('Edit', { file_path: 'a.ts', old_string: 'x = 1', new_string: 'x = 2' })).toContain('Before:\nx = 1')
  expect(describe('Write', { file_path: 'b.ts', content: 'hi' })).toContain('whole file written')
  expect(tidy('It adds a check — so it stops.')).toBe('It adds a check, so it stops.')
  let all = {}
  for (let i = 0; i < 60; i++) all = withNote(all, `id${i}`, { status: 'done', text: String(i) })
  expect(Object.keys(all).length, 'newest 50 kept').toBe(50)
  expect('id0' in all, 'oldest dropped').toBe(false)
})

const settle = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

test('off by default; /explain turns on a note under each edit', async ($, on) => {
  let modelCalls = 0
  on('command.register', async () => ({ value: undefined }) as never)
  on('ui.toast', async () => ({ value: undefined }) as never)
  on('env.get', async () => ({ value: undefined }) as never)
  on('fs.exists', async () => ({ value: false }) as never)
  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  on('tool.call', async () => ({ result: {} }) as never)
  on('model.complete', async () => {
    modelCalls += 1
    return { value: { isAnswered: true, text: 'It changes the start value from 1 to 2.', usage: {} } } as never
  })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>the edit row</Text>
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true } as never)
  const edit = { tool: 'Edit', file_path: 'a.ts', old_string: 'x = 1', new_string: 'x = 2' }

  await $.tool.call({ ...edit, tool_use_id: 'tu1' } as never)
  await settle()
  expect(modelCalls, 'no note while off').toBe(0)

  await $.command.run({ command: 'explain', args: '' } as never)
  await $.tool.call({ ...edit, tool_use_id: 'tu2' } as never)
  await settle()
  expect(modelCalls, 'one note once on').toBe(1)

  const props = { tool_use_id: 'tu2', tool: 'Edit', input: edit, isRunning: false, isErrored: false, isInterrupted: false }
  const ui = await $.ui.mount({ plugin: 'explain-change', surface: 'desktop', component: 'ToolUse', requestId: 'tu2', props } as never)
  expect((await ui.find({ type: 'Text', text: /the edit row/ }))?.text, 'row kept').toBe('the edit row')
  expect((await ui.find({ type: 'Text', text: /In plain words/ }))?.text).toBe('In plain words: It changes the start value from 1 to 2.')
  await ui.unmount()

  const other = await $.ui.mount({ plugin: 'explain-change', surface: 'desktop', component: 'ToolUse', requestId: 'tu1', props: { ...props, tool_use_id: 'tu1' } } as never)
  expect(await other.find({ type: 'Text', text: /In plain words/ }), 'no note for the edit made while off').toBeUndefined()
  await other.unmount()
})
