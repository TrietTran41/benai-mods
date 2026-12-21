import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { Note } from '../types'

// Explain This Change: off until /explain. While on, every file edit Claude makes
// gets a short plain-words note under its row: what changed and why it matters.
// The note is written by a small fast model in the background, so edits never wait.

const NAME = 'explain-change'
const CMD = 'explain'
const MODEL = 'haiku'
const KEEP = 50
const MAX_CHARS = 6000

const isOn = atom({ plugin: 'explain-change', key: 'isOn' } as const, false)
const notes = atom({ plugin: 'explain-change', key: 'notes' } as const, {} as Record<string, Note>)

const SYSTEM = `You explain one code or file change to a person who is learning to code.
Write 1 or 2 short sentences in plain English: what this change does, and why it matters for the program.
Name the file's role if it helps. No jargon without a plain meaning beside it. No code, no lists, no preamble.
Never use em dashes or en dashes.`

const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])

const clip = (s: unknown) => {
  const t = typeof s === 'string' ? s : ''
  return t.length > MAX_CHARS ? `${t.slice(0, MAX_CHARS)}\n[...cut]` : t
}

// What the model is shown for each kind of edit.
export function describe(tool: string, input: Record<string, unknown>): string {
  const file = String(input.file_path ?? input.notebook_path ?? 'a file')
  if (tool === 'Edit') return `File: ${file}\n\nBefore:\n${clip(input.old_string)}\n\nAfter:\n${clip(input.new_string)}`
  if (tool === 'Write') return `File: ${file} (whole file written)\n\nContent:\n${clip(input.content)}`
  return `Notebook: ${file}\n\nNew cell source:\n${clip(input.new_source)}`
}

// Keeps the newest notes only, so the chat's state stays small.
export function withNote(all: Record<string, Note>, id: string, note: Note): Record<string, Note> {
  const next = { ...all, [id]: note }
  const ids = Object.keys(next)
  for (const old of ids.slice(0, Math.max(0, ids.length - KEEP))) delete next[old]
  return next
}

export const tidy = (raw: string) => raw.trim().replace(/\s*[—–]\s*/g, ', ').replace(/\s+/g, ' ')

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

async function explain($: EngineInterface, id: string, tool: string, input: Record<string, unknown>) {
  await update($, notes, all => withNote(all, id, { status: 'writing', text: '' }))
  let note: Note = { status: 'failed', text: '' }
  try {
    const r = await $.model.complete({ model: MODEL, system: SYSTEM, prompt: describe(tool, input), maxTokens: 200, timeoutMs: 30_000 })
    if (r.isAnswered && r.text.trim()) note = { status: 'done', text: tidy(r.text) }
  } catch {
    // A failed note draws nothing; the edit itself is untouched.
  }
  await update($, notes, all => withNote(all, id, note))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({ name: CMD, description: 'Turn plain-words notes under file edits on or off in this chat' })
    return result
  })

  on('command.run', { command: CMD }, async $ => {
    if (await isOff($)) return { text: 'Explain This Change is off in /mods. Turn it on there first.' }
    const now = !(await read($, isOn))
    await update($, isOn, () => now)
    const text = now
      ? 'Explain is on in this chat: each file edit gets a short note under it. Type /explain again to stop.'
      : 'Explain is off in this chat.'
    $.ui.toast(text)
    return { text }
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    // Nothing here may break the tool call: any slip just means no note.
    try {
      if (!EDIT_TOOLS.has(e.tool) || !(await read($, isOn))) return ran
      if (ran.deny !== undefined || ran.isError === true) return ran
      const id = (e as { tool_use_id?: string }).tool_use_id
      if (!id) return ran
      void explain($, id, e.tool, e as unknown as Record<string, unknown>).catch(() => undefined)
    } catch {
      // ignored on purpose
    }
    return ran
  })

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if (!EDIT_TOOLS.has(e.props.tool)) return next(e)
    const note = (await read($, notes))[e.props.tool_use_id]
    if (!note || note.status === 'failed') return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const row = await next(e)
    return (
      <Box flexDirection="column" gap="sm">
        {row}
        <Box borderStyle="round" paddingX="sm">
          <Text dimColor>{note.status === 'writing' ? 'Explaining this change...' : `In plain words: ${note.text}`}</Text>
        </Box>
      </Box>
    )
  })
}
