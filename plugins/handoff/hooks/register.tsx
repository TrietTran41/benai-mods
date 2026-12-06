import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionMessage } from 'claude-code'

import type { Panel, Step } from '../types'
import { claudeDir, copyToSystem, openFile, pasteKeys, removeFile } from './platform'

// Handoff: when a chat gets long, offer to write a full handoff and move the work to a
// fresh chat. Rebuilt in 0.3.0 on the engine's own calls ($.fs, $.session, $.ui.copy),
// with the offer size as a setting and Hide working per chat, not in every chat.

const panelAtom = atom({ plugin: 'handoff', key: 'panel' } as const, null)
const tickAtom = atom({ plugin: 'handoff', key: 'tick' } as const, 0)

const NAME = 'handoff'
const TOOL = 'mcp__handoff__refresh'
const DEFAULT_OFFER_AT = 250_000
// "Not now" or closing a finished handoff asks again this many tokens later, in this chat.
const SNOOZE = 50_000
const POLL_MS = 5_000
const TICK_MS = 400

const ACCENT = '#d97757'
const GOOD = '#16a34a'
const BAD = '#dc2626'
const SPIN = ['◐', '◓', '◑', '◒']

const LABELS = ['Reading the conversation', 'Finding files, skills and links', 'Writing the handoff', 'Saving it']

// Module variables start over on a reload; the band itself lives in $.state.
let offerAt = DEFAULT_OFFER_AT
let autoOffer = true
let sid = ''
let dir = ''
let off = false
let busy = false
let turnRunning = false
// Asked for during a turn: runs when the turn ends, since a fork needs the turn finished.
let pending = false
// The offer was asked for (/refresh): it stays whatever the token count.
let forced = false
let snoozedTo = DEFAULT_OFFER_AT
let handoffText = ''
let handoffPath = ''

const short = (tokens: number) => `${Math.round(tokens / 1000)}k`
const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`
const freshSteps = (): Step[] => LABELS.map(label => ({ label, detail: '', status: 'wait' }))
const blank = (phase: Panel['phase'], tokens: number): Panel => ({ phase, tokens, steps: freshSteps(), file: '', words: 0, error: '', note: '' })

const getPanel = ($: EngineInterface) => read($, panelAtom)
const setPanel = ($: EngineInterface, p: Panel | null) => update($, panelAtom, () => p)
async function patchPanel($: EngineInterface, change: Partial<Panel>) {
  await update($, panelAtom, p => (p ? { ...p, ...change } : p))
}
async function patchStep($: EngineInterface, i: number, change: Partial<Step>) {
  await update($, panelAtom, p => (p ? { ...p, steps: p.steps.map((s, k) => (k === i ? { ...s, ...change } : s)) } : p))
}

async function tokensNow($: EngineInterface) {
  return (await $.session.usage()).context.tokens ?? 0
}

async function log($: EngineInterface, line: string) {
  try {
    const path = `${dir}/handoffs/handoff.log`
    const old = (await $.fs.exists(path)) ? String(await $.fs.read(path)) : ''
    const lines = old ? old.trimEnd().split('\n').slice(-300) : []
    lines.push(`${new Date(await $.clock.now()).toISOString()} ${sid.slice(0, 8)} ${line}`)
    await $.fs.write(path, `${lines.join('\n')}\n`)
  } catch {
    // The log never breaks a run.
  }
}

// ---- The /mods switchboard: "handoff": false in switches.json turns the mod off in every chat.
// The old "handoff:hidden" flag is ignored: it silenced the offer everywhere after one Hide.
async function readSwitch($: EngineInterface) {
  let now = false
  try {
    const path = `${dir}/mods/switches.json`
    if (await $.fs.exists(path)) {
      const json = JSON.parse(String(await $.fs.read(path))) as Record<string, unknown> | null
      now = !!json && json[NAME] === false
    }
  } catch {
    // A broken file changes nothing.
  }
  if (now === off) return
  off = now
  $.ui.invalidate('ui.render')
}

// ---- Cache Clock (another mod) asks for a handoff by leaving this empty file.
async function checkRequest($: EngineInterface) {
  if (!sid) return
  const path = `${dir}/handoffs/.request-${sid}`
  if (!(await $.fs.exists(path).catch(() => false))) return
  await removeFile($, path).catch(() => undefined)
  await log($, 'asked by Cache Clock')
  void start($)
}

async function checkOffer($: EngineInterface, known?: number) {
  if (off || busy || pending) return
  const p = await getPanel($)
  if (p && p.phase !== 'offer') return
  if (forced && p) return
  forced = false
  const tokens = known ?? (await tokensNow($))
  // A compaction or /clear brings the count down: the offer starts over.
  if (tokens < offerAt && snoozedTo > offerAt) await setSnooze($, offerAt)
  if (autoOffer && tokens >= offerAt && tokens >= snoozedTo) {
    if (!p || Math.abs(p.tokens - tokens) >= 1000) await setPanel($, blank('offer', tokens))
  } else if (p) {
    await setPanel($, null)
  }
}

async function setSnooze($: EngineInterface, to: number) {
  snoozedTo = to
  if (sid) await $.store.set(`snooze:${sid}`, to).catch(() => undefined)
}

async function poll($: EngineInterface) {
  await readSwitch($)
  await checkRequest($).catch(err => log($, `request check failed: ${String(err)}`))
  await checkOffer($).catch(() => undefined)
}

// ---- Gathering facts from the transcript

const URL_RE = /https?:\/\/[^\s'"`<>()\]]+/g
const PATH_RE = /(?:[A-Za-z]:[\\/]|~[\\/]|\/(?:Users|home|mnt|d|c)\/)[^\s'"`<>()|;,*]+/g

async function gatherFiles($: EngineInterface, messages: SessionMessage[]) {
  const count = new Map<string, number>()
  const add = (raw: string, weight: number) => {
    const p = raw.replace(/[.:]+$/, '').replace(/\\/g, '/')
    if (/\/\.claude\/projects\/|\/tool-results\/|\/AppData\/Local\/Temp\/|^\/tmp\/|^\/private\/tmp/i.test(p)) return
    count.set(p, (count.get(p) ?? 0) + weight)
  }
  for (const m of messages) {
    for (const u of m.toolUses) {
      const input = u.input as Record<string, unknown>
      const fp = input.file_path ?? input.notebook_path ?? input.path
      if (typeof fp === 'string' && (fp.startsWith('/') || /^[A-Za-z]:[\\/]/.test(fp))) add(fp, String(u.tool) === 'Read' ? 2 : 3)
      if (typeof input.command === 'string') for (const hit of input.command.match(PATH_RE) ?? []) add(hit, 1)
    }
  }
  const ranked = [...count.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p)
  const kept: string[] = []
  for (const p of ranked) {
    if (kept.length >= 25) break
    if (await $.fs.exists(p).catch(() => false)) kept.push(p)
  }
  return kept
}

function gatherSkills(messages: SessionMessage[]) {
  const skills = new Set<string>()
  const servers = new Set<string>()
  for (const m of messages) {
    for (const u of m.toolUses) {
      const tool = String(u.tool)
      const input = u.input as Record<string, unknown>
      if (tool === 'Skill' && typeof input.skill === 'string') skills.add(`/${input.skill}`)
      if (tool.startsWith('mcp__')) servers.add(tool.split('__')[1] ?? tool)
    }
  }
  return [...skills, ...[...servers].map(s => `MCP ${s}`)]
}

function gatherLinks(messages: SessionMessage[]) {
  const links = new Set<string>()
  for (const m of messages) {
    for (const hit of m.text.match(URL_RE) ?? []) {
      const url = hit.replace(/[.,:;]+$/, '')
      if (!/localhost|127\.0\.0\.1|example\.com/.test(url)) links.add(url)
    }
  }
  return [...links].slice(-20)
}

type Facts = { cwd: string; messages: SessionMessage[]; files: string[]; skills: string[]; links: string[] }
const list = (xs: string[]) => (xs.length ? xs.map(x => `- ${x}`).join('\n') : '- none found')

function forkPrompt(f: Facts) {
  return `Write a handoff prompt for a fresh Claude Code session that continues this work. Do not call any tool. Answer straight away with the prompt only: no preamble, no code fence around it.

The reader starts with an empty context. It can open files on this machine, but it cannot see this chat. It loads CLAUDE.md and its memory by itself, so do not repeat those.

Facts pulled from this transcript (check them against what you remember; drop what does not matter for the next step):
Working directory: ${f.cwd}
Files read or changed, most used first:
${list(f.files)}
Skills and MCP servers used:
${list(f.skills)}
Links in the chat:
${list(f.links)}

Use this shape, in plain, short English. Leave out a section with nothing in it.

# Handoff: <the goal, in a few words>

Continue work in \`${f.cwd}\`. Goal: <what the user is working toward right now>.

## What the user asked for
Every request in this chat, in order, with the user's own key words. Mark each: done, in progress, or not started.

## Where things stand
What is done and checked, the key decisions and why, what was tested and what was not.

## Rules the user set
Standing constraints and preferences given in this chat.

## Files to open first
- \`<path>\`: why it matters, in one line. At most 15. Paths only; never copy file content.

## Skills and tools to use
- \`<skill, CLI or connector>\`: when to use it, and any trap found in this chat.

## Errors already solved
- <the error>: <the fix>.

## Carried-over data
Only data that exists nowhere on disk: ids, URLs, numbers and decisions that live only in this chat. Verbatim.

## Next steps
1. The very next action, specific enough to start without asking a question.

Never write an API key, token or password; say where it lives instead. Keep it under 1,500 words.`
}

// A plain handoff from the transcript alone, saved first so a failed model step still leaves one.
function draftText(f: Facts) {
  const asks = f.messages
    .filter(m => m.role === 'user' && m.text.trim() && !m.text.trim().startsWith('<'))
    .slice(-25)
    .map(m => m.text.trim().replace(/\s+/g, ' ').slice(0, 300))
  return `# Handoff draft (no model step)

Continue work in \`${f.cwd}\`. This draft was saved before the full handoff was written. Read the requests below, open the files, then ask the user what is next.

## What the user asked for (newest last)
${list(asks)}

## Files to open first
${list(f.files.slice(0, 15).map(p => `\`${p}\``))}

## Skills and tools used
${list(f.skills)}

## Links in the chat
${list(f.links)}
`
}

async function redact($: EngineInterface, text: string) {
  const cut = text
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g, '<secret removed>')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{20,}/g, '$1<secret removed>')
  try {
    return await $.session.redact(cut)
  } catch {
    return cut
  }
}

function slug(text: string) {
  const title = /^#\s*Handoff:\s*(.+)$/m.exec(text)?.[1] ?? 'session'
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'session'
  )
}

async function stamp($: EngineInterface) {
  const d = new Date(await $.clock.now())
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
}

// The short prompt a new chat starts with: it reads the saved file, so any length fits.
const pointer = (path: string) =>
  `Read the handoff file at ${path} and continue the work it describes. Start with its Next steps; ask me only if something in it is unclear.`

// ---- The run

// Starts now, or when the running turn ends.
async function start($: EngineInterface) {
  if (busy || off) return
  if (turnRunning) {
    pending = true
    await setPanel($, blank('waiting', await tokensNow($)))
    return
  }
  await run($)
}

async function step<T>($: EngineInterface, i: number, work: () => Promise<T>, detail: (v: T) => string): Promise<T> {
  await patchStep($, i, { status: 'run' })
  try {
    const value = await work()
    await patchStep($, i, { status: 'done', detail: detail(value) })
    return value
  } catch (err) {
    await patchStep($, i, { status: 'fail' })
    throw err
  }
}

async function run($: EngineInterface) {
  if (busy) return
  busy = true
  pending = false
  forced = false
  let draftPath = ''
  const tokens = await tokensNow($)
  await setPanel($, blank('working', tokens))
  const ticker = $.clock.every(TICK_MS, () => {
    void update($, tickAtom, t => (t + 1) % 1000).catch(() => undefined)
  })
  try {
    const cwd = (await $.session.cwd()).replace(/\\/g, '/')
    const messages = await step($, 0, () => $.session.messages(), ms => plural(ms.length, 'message'))
    const found = await step(
      $,
      1,
      async () => ({ files: await gatherFiles($, messages), skills: gatherSkills(messages), links: gatherLinks(messages) }),
      f => `${plural(f.files.length, 'file')}, ${plural(f.skills.length, 'skill')}, ${plural(f.links.length, 'link')}`,
    )
    const facts: Facts = { cwd, messages, ...found }
    const when = await stamp($)
    draftPath = `${dir}/handoffs/${when}-draft.md`
    handoffText = await redact($, draftText(facts))
    handoffPath = draftPath
    await $.fs.write(draftPath, handoffText)
    await log($, `start at ${short(tokens)}, ${messages.length} messages`)

    let seconds = 0
    const text = await step(
      $,
      2,
      async () => {
        const startedAt = await $.clock.now()
        const r = await $.model.fork({ prompt: forkPrompt(facts) })
        seconds = Math.round(((await $.clock.now()) - startedAt) / 1000)
        if (!r.isAnswered) throw new Error(r.reason === 'api-error' ? 'the model call failed' : `no handoff came back (${r.reason})`)
        return redact($, r.text.trim().replace(/^```(?:markdown|md)?\n([\s\S]*)\n```$/, '$1'))
      },
      () => `${seconds} s`,
    )
    const saved = await step(
      $,
      3,
      async () => {
        const path = `${dir}/handoffs/${when}-${slug(text)}.md`
        await $.fs.write(path, `${text}\n`)
        if (String(await $.fs.read(path)).trim() !== text.trim()) throw new Error('the saved file does not match')
        return path
      },
      p => p.split('/').pop() ?? '',
    )
    handoffText = text
    handoffPath = saved
    await removeFile($, draftPath).catch(() => undefined)
    if (sid) await $.store.set(`last:${sid}`, { path: saved })
    const words = text.split(/\s+/).filter(Boolean).length
    await patchPanel($, { phase: 'ready', file: saved, words })
    await log($, `ok ${saved} (${words} words)`)
  } catch (err) {
    const why = String(err instanceof Error ? err.message : err).slice(0, 200)
    await patchPanel($, {
      phase: 'failed',
      error: why,
      file: draftPath,
      note: draftPath ? 'A basic draft was saved. Copy or open it, or try again.' : '',
    })
    await log($, `failed: ${why}`)
  } finally {
    ticker.cancel()
    busy = false
  }
}

// ---- Buttons

async function copy($: EngineInterface, surface: string | undefined) {
  if (!handoffText) return
  let ok = false
  try {
    const r = await $.ui.copy({ text: handoffText, ...(surface ? { surface: surface as never } : {}) })
    ok = r.isCopied
  } catch {
    ok = false
  }
  if (!ok) ok = await copyToSystem($, handoffText).catch(() => false)
  await patchPanel($, { note: ok ? `Copied. Paste it into a new chat with ${await pasteKeys($)}.` : `Copy failed. The handoff is saved at ${handoffPath}` })
}

async function open($: EngineInterface) {
  if (!handoffPath) return
  const ok = await openFile($, handoffPath).catch(() => false)
  if (!ok) await patchPanel($, { note: `Could not open it. It is at ${handoffPath}` })
}

// A new chat in the desktop app, starting with a short prompt that reads the saved file.
// The address is too long for nothing: the handoff itself stays in the file.
async function newChat($: EngineInterface) {
  if (!handoffPath) return
  const url = `claude://code/new?q=${encodeURIComponent(pointer(handoffPath))}`
  const ok = await openFile($, url).catch(() => false)
  await patchPanel($, {
    note: ok ? 'A new chat is filled in with the handoff. Press Return there to start it.' : 'The new chat did not open. Use Copy handoff instead.',
  })
}

// Not now / Close: ask again SNOOZE tokens later, in this chat only.
async function dismiss($: EngineInterface) {
  const p = await getPanel($)
  pending = false
  forced = false
  await setSnooze($, Math.max(snoozedTo, (p?.tokens ?? (await tokensNow($))) + SNOOZE))
  await setPanel($, null)
}

export const register: Register = (on, options) => {
  const n = Number(options.offer_at_tokens)
  offerAt = Number.isFinite(n) && n >= 10_000 ? Math.round(n) : DEFAULT_OFFER_AT
  autoOffer = options.auto_offer !== false
  snoozedTo = offerAt

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    sid = await $.session.id()
    dir = await claudeDir($)
    await $.command.register({ name: 'handoff', description: 'Write a handoff of this chat now, then copy it or start a new chat with it' })
    try {
      await $.command.register({ name: 'refresh', description: 'Show the Refresh offer now, to move this work to a fresh chat', immediate: true })
    } catch (err) {
      await log($, `could not add /refresh: ${String(err)}`)
    }
    await $.tool.register({
      name: 'refresh',
      description:
        'Writes a handoff of this whole chat (what was asked, done, decided, files to open, next steps) and shows Copy and Start new chat above the prompt. Use when the user asks to refresh, hand off, or move this work to a new chat. It starts when your turn ends: tell the user in one line, then end your turn.',
      inputSchema: { type: 'object', properties: {} },
    })
    const saved = await $.store.get(`snooze:${sid}`).catch(() => undefined)
    if (typeof saved === 'number' && saved > offerAt) snoozedTo = saved
    try {
      const last = (await $.store.get(`last:${sid}`)) as { path?: string } | undefined
      if (last?.path && (await $.fs.exists(last.path))) {
        handoffPath = last.path
        handoffText = String(await $.fs.read(last.path)).trim()
      }
    } catch {
      // No earlier handoff for this chat.
    }
    // A reload while it ran leaves a dead band behind.
    const p = await getPanel($)
    if (p && (p.phase === 'working' || p.phase === 'waiting')) await setPanel($, null)
    $.clock.every(POLL_MS, () => {
      void poll($).catch(() => undefined)
    })
    void poll($).catch(() => undefined)
    return result
  })

  // The engine's own context reading, after each response: the offer appears without waiting for a poll.
  on('session.measure', async ($, e, next) => {
    void checkOffer($, e.context.tokens).catch(() => undefined)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    turnRunning = true
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    turnRunning = false
    if (pending && !off) void run($).catch(() => undefined)
    else void checkOffer($).catch(() => undefined)
    return result
  })

  on('command.run', { command: 'handoff' }, async $ => {
    if (off) return { text: 'Handoff is off. Turn it on in /mods.' }
    void start($).catch(() => undefined)
    return { text: 'Writing the handoff. Watch the band above the prompt.' }
  })

  on('command.run', { command: 'refresh' }, async $ => {
    if (off) return { text: 'Handoff is off. Turn it on in /mods.' }
    const p = await getPanel($)
    if (busy || (p && p.phase !== 'offer')) return { text: 'The handoff band is already open above the prompt.' }
    forced = true
    await setPanel($, blank('offer', await tokensNow($)))
    return { text: 'Refresh offer shown above the prompt.' }
  })

  // The model's refresh tool, served at tool.call. Unfiltered: a typed tool matcher
  // makes tsc walk every connector's types.
  on('tool.call', async ($, e, next) => {
    if (String(e.tool) !== TOOL) return next(e)
    if (off) return { result: 'Handoff is off. Tell the user to turn it on in /mods.' } as never
    pending = true
    await setPanel($, blank('waiting', await tokensNow($)))
    return { result: 'The handoff starts when this turn ends and shows above the prompt. Tell the user in one short line, then end your turn.' } as never
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (off) return next(e)
    const p = await getPanel($)
    if (!p || e.props.hasSurvey) return next(e)
    // The offer waits out a running turn; the rest does not.
    if (p.phase === 'offer' && e.props.isWorking) return next(e)
    const rest = await next(e)
    const tick = await read($, tickAtom)
    const { Box, Text, Button } = $.ui.resolve(e)

    if (p.phase === 'offer') {
      return (
        <Box flexDirection="column">
          {rest}
          <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1}>
            <Text>
              <Text color={ACCENT}>●</Text>
              <Text dimColor> Context at {short(p.tokens)}. Refresh writes a handoff so you can continue in a fresh chat.</Text>
            </Text>
            <Box flexDirection="row" gap={1}>
              <Button key="refresh" label="Refresh" variant="primary" onPress={() => start($)} />
              <Button key="notnow" label="Not now" role="dismiss" onPress={() => dismiss($)} />
            </Box>
          </Box>
        </Box>
      )
    }

    if (p.phase === 'waiting') {
      return (
        <Box flexDirection="column">
          {rest}
          <Box flexDirection="row" alignItems="center" gap={1}>
            <Text>
              <Text color={ACCENT}>{SPIN[tick % SPIN.length]}</Text>
              <Text dimColor> Handoff queued: it starts when this turn ends.</Text>
            </Text>
            <Button key="cancel" label="Cancel" role="dismiss" onPress={() => dismiss($)} />
          </Box>
        </Box>
      )
    }

    const title =
      p.phase === 'working' ? 'Writing your handoff' : p.phase === 'ready' ? `Handoff ready: ${p.words.toLocaleString('en-US')} words` : 'The handoff did not finish'
    const rows = p.steps.map((s, i) => (
      <Box key={`step${i}`} flexDirection="row" gap={1}>
        {s.status === 'done' ? (
          <Text color={GOOD}>✓</Text>
        ) : s.status === 'fail' ? (
          <Text color={BAD}>✗</Text>
        ) : s.status === 'run' ? (
          <Text color={ACCENT}>{SPIN[tick % SPIN.length]}</Text>
        ) : (
          <Text dimColor>○</Text>
        )}
        <Text dimColor={s.status === 'wait'}>{s.label}</Text>
        {s.detail ? <Text dimColor>· {s.detail}</Text> : null}
      </Box>
    ))

    return (
      <Box flexDirection="column">
        {rest}
        <Box flexDirection="column">
          <Text bold color={p.phase === 'failed' ? BAD : p.phase === 'ready' ? GOOD : ACCENT}>
            {title}
          </Text>
          {p.phase === 'ready' ? null : rows}
          {p.phase === 'ready' ? (
            <Box flexDirection="column">
              <Text dimColor wrap="truncate-middle">
                Saved to {p.file}
              </Text>
              <Box flexDirection="row" gap={1}>
                <Button key="copy" label="Copy handoff" variant="primary" onPress={press => copy($, press?.surface)} />
                <Button key="newchat" label="Start new chat with it" variant="secondary" onPress={() => newChat($)} />
                <Button key="open" label="Open file" onPress={() => open($)} />
                <Button key="close" label="Close" role="dismiss" onPress={() => dismiss($)} />
              </Box>
            </Box>
          ) : null}
          {p.phase === 'failed' ? (
            <Box flexDirection="column">
              <Text color={BAD}>{p.error}</Text>
              <Box flexDirection="row" gap={1}>
                <Button key="retry" label="Try again" variant="primary" onPress={() => start($)} />
                {p.file ? <Button key="copy" label="Copy draft" onPress={press => copy($, press?.surface)} /> : null}
                {p.file ? <Button key="open" label="Open draft" onPress={() => open($)} /> : null}
                <Button key="close" label="Close" role="dismiss" onPress={() => dismiss($)} />
              </Box>
            </Box>
          ) : null}
          {p.note ? <Text dimColor>{p.note}</Text> : null}
        </Box>
      </Box>
    )
  })
}
