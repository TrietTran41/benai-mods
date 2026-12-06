import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const HANDOFF = '# Handoff: Build the refresh mod\n\nContinue work in `/Users/test/vault`. Goal: finish it.\n\n## Next steps\n1. Test it.'
const props = { isWorking: false, hasSurvey: false } as never
// The engine hands a test native paths (D:\Users\... on Windows): compare in one form.
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')

type World = {
  files: Record<string, string>
  runs: { argv: readonly string[]; stdin?: string }[]
  setTokens: (n: number) => void
  forkPrompt: () => string
  clock: ReturnType<typeof mock.clock>
}

// Everything beneath the mod: a Mac with home /Users/test, files in memory.
function world(on: Parameters<TestBody>[1], opts: { failFork?: boolean; files?: Record<string, string> } = {}): World {
  let tokens = 120_000
  let prompt = ''
  const files: Record<string, string> = { ...(opts.files ?? {}) }
  const store: Record<string, unknown> = {}
  const runs: World['runs'] = []
  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  on('command.register', async () => ({ value: undefined }) as never)
  on('tool.register', async () => ({ value: { tool: 'mcp__handoff__refresh' } }) as never)
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.id', async () => ({ value: 'sid-1234' }) as never)
  on('session.cwd', async () => ({ value: '/Users/test/vault' }) as never)
  on('env.get', async ($, e) => ({ value: (e as { name: string }).name === 'HOME' ? '/Users/test' : undefined }) as never)
  on('session.usage', async () => ({ value: { startedAt: 0, rateLimits: [], context: { tokens, window: 1_000_000 } } }) as never)
  on('session.messages', async () =>
    ({
      value: [
        { role: 'user', text: 'Build a refresh mod', toolUses: [] },
        {
          role: 'assistant',
          text: 'Published https://claude.ai/artifact/abc',
          toolUses: [
            { tool_use_id: 't1', tool: 'Read', input: { file_path: '/Users/test/vault/a.md' } },
            { tool_use_id: 't2', tool: 'Skill', input: { skill: 'plugin-authoring' } },
            { tool_use_id: 't3', tool: 'Bash', input: { command: 'cat ~/notes/b.md /tmp/x' } },
          ],
        },
      ],
    }) as never,
  )
  on('model.fork', async ($, e) => {
    prompt = (e as { prompt: string }).prompt
    if (opts.failFork) return { value: { isAnswered: false, reason: 'api-error', status: 529, usage: {} } } as never
    return { value: { isAnswered: true, text: `${HANDOFF}\nkey sk-abcdefghijklmnopqrstuvwxyz`, usage: {} } } as never
  })
  on('fs.exists', async ($, e) => {
    const p = norm((e as { path: string }).path)
    return { value: p in files || p === '/Users/test/vault/a.md' } as never
  })
  on('fs.write', async ($, e) => {
    const { path, text } = e as { path: string; text: string }
    files[norm(path)] = text
    return { value: undefined } as never
  })
  on('fs.read', async ($, e) => ({ value: files[norm((e as { path: string }).path)] ?? '' }) as never)
  // A delete reaches here as `rm -f <path>` when the engine has no $.fs.remove.
  on('process.run', async ($, e) => {
    const { argv, init } = e as { argv: readonly string[]; init?: { stdin?: string } }
    runs.push({ argv, stdin: init?.stdin })
    if (argv[0] === 'rm' && argv[2]) delete files[norm(argv[2])]
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  // The desktop surface has no clipboard path yet: the mod falls back to the system's.
  on('ui.copy', async () => ({ value: { isCopied: false, reason: 'no-clipboard' } }) as never)
  on('store.get', async ($, e) => ({ value: store[(e as { key: string }).key] }) as never)
  on('store.set', async ($, e) => {
    const { key, value } = e as { key: string; value: unknown }
    store[key] = value
    return { value: undefined } as never
  })
  on('turn.complete', async () => ({ text: '' }) as never)
  on('tool.call', async () => ({ result: {} }) as never)
  on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>REST</Text>
  })
  return { files, runs, clock, setTokens: n => (tokens = n), forkPrompt: () => prompt }
}

const band = ($: Parameters<TestBody>[0], surface: 'desktop' | 'terminal') =>
  $.ui.mount({ plugin: 'handoff', surface, component: 'AbovePrompt', props })

for (const surface of ['desktop', 'terminal'] as const) {
  test(`offers at 250k, writes and saves the handoff, copy, new chat, close (${surface})`, { timeoutMs: 30000 }, async ($, on) => {
    const w = world(on)
    await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface, isInteractive: true } as never)

    let v = await band($, surface)
    expect(await v.find({ key: 'refresh' }), 'no offer below 250k').toBeUndefined()

    w.setTokens(262_000)
    await $.turn.complete({ answer: '' } as never)
    await w.clock.settle()
    v = await band($, surface)
    expect(await v.find({ key: 'refresh' }), 'offer at 262k').toBeDefined()

    await v.press({ key: 'refresh' })
    await w.clock.advance(5_000)
    v = await band($, surface)
    expect(await v.find({ key: 'copy' }), 'ready: Copy').toBeDefined()

    const saved = Object.entries(w.files).find(([k]) => k.startsWith('/Users/test/.claude/handoffs/') && k.endsWith('.md'))
    expect(saved?.[0] ?? '', 'saved under ~/.claude/handoffs with the title slug').toContain('build-the-refresh-mod.md')
    expect(Object.keys(w.files).some(k => k.endsWith('-draft.md')), 'the draft is replaced by the full handoff').toBe(false)
    expect(saved?.[1] ?? '', 'secret removed').not.toContain('sk-abcdefghij')
    expect(w.files['/Users/test/.claude/handoffs/handoff.log'] ?? '', 'the run is logged').toContain(' ok ')
    expect(w.forkPrompt()).toContain('/Users/test/vault/a.md')
    expect(w.forkPrompt()).toContain('/plugin-authoring')
    expect(w.forkPrompt()).toContain('https://claude.ai/artifact/abc')
    expect(w.forkPrompt(), 'tmp paths dropped').not.toContain('/tmp/x')

    await v.press({ key: 'newchat' })
    const opened = w.runs.find(r => r.argv[0] === 'open' && String(r.argv[1]).startsWith('claude://'))
    const href = String(opened?.argv[1] ?? '')
    expect(href.startsWith('claude://code/new?q='), 'new chat opened through the system').toBe(true)
    expect(href.length, 'short: it points at the file').toBeLessThan(2048)
    expect(decodeURIComponent(href), 'the new chat reads the saved file').toContain(saved?.[0] ?? 'missing')

    await v.press({ key: 'copy' })
    const copied = w.runs.find(r => r.argv[0] === 'pbcopy')
    expect(copied?.stdin ?? '', 'copy falls back to the system clipboard').toContain('# Handoff: Build the refresh mod')

    await v.press({ key: 'close' })
    v = await band($, surface)
    expect(await v.find({ key: 'copy' }), 'closed').toBeUndefined()

    // Closed at 262k: asked again 50k later, in this chat.
    w.setTokens(290_000)
    await $.turn.complete({ answer: '' } as never)
    await w.clock.settle()
    v = await band($, surface)
    expect(await v.find({ key: 'refresh' }), 'quiet until 312k').toBeUndefined()
    w.setTokens(315_000)
    await $.turn.complete({ answer: '' } as never)
    await w.clock.settle()
    v = await band($, surface)
    expect(await v.find({ key: 'refresh' }), 'back at 315k').toBeDefined()
  })
}

test('the offer size is a setting', { timeoutMs: 30000, options: { offer_at_tokens: 150_000 } }, async ($, on) => {
  const w = world(on)
  await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface: 'desktop', isInteractive: true } as never)
  w.setTokens(160_000)
  await $.turn.complete({ answer: '' } as never)
  await w.clock.settle()
  const v = await band($, 'desktop')
  expect(await v.find({ key: 'refresh' }), 'offer at 160k with the setting at 150k').toBeDefined()
})

test('auto offer off: nothing by itself, /refresh still shows it', { timeoutMs: 30000, options: { auto_offer: false } }, async ($, on) => {
  const w = world(on)
  await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface: 'desktop', isInteractive: true } as never)
  w.setTokens(280_000)
  await $.turn.complete({ answer: '' } as never)
  await w.clock.settle()
  let v = await band($, 'desktop')
  expect(await v.find({ key: 'refresh' })).toBeUndefined()
  await $.command.run({ command: 'refresh', args: '' } as never)
  v = await band($, 'desktop')
  expect(await v.find({ key: 'refresh' }), '/refresh shows it').toBeDefined()
})

test('the old global hide flag is ignored; /mods off still turns it off', { timeoutMs: 30000 }, async ($, on) => {
  const switches = '/Users/test/.claude/mods/switches.json'
  const w = world(on, { files: { [switches]: JSON.stringify({ 'handoff:hidden': true }) } })
  await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface: 'desktop', isInteractive: true } as never)
  w.setTokens(260_000)
  await $.turn.complete({ answer: '' } as never)
  await w.clock.settle()
  let v = await band($, 'desktop')
  expect(await v.find({ key: 'refresh' }), 'offer shows despite the old flag').toBeDefined()

  w.files[switches] = JSON.stringify({ handoff: false })
  await w.clock.advance(6_000)
  v = await band($, 'desktop')
  expect(await v.find({ key: 'refresh' }), 'off in /mods: nothing drawn').toBeUndefined()
})

test('a failed model step keeps the draft and offers Try again', { timeoutMs: 30000 }, async ($, on) => {
  const w = world(on, { failFork: true })
  await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface: 'desktop', isInteractive: true } as never)
  await $.command.run({ command: 'handoff', args: '' } as never)
  await w.clock.advance(5_000)
  const v = await band($, 'desktop')
  expect(await v.find({ key: 'retry' }), 'Try again').toBeDefined()
  expect(Object.keys(w.files).some(k => k.endsWith('-draft.md')), 'draft kept').toBe(true)
  expect(w.files['/Users/test/.claude/handoffs/handoff.log'] ?? '').toContain('failed')
})

test('the model tool queues it until the turn ends, and Cache Clock requests run it', { timeoutMs: 30000 }, async ($, on) => {
  const w = world(on)
  await $.session.start({ source: 'startup', cwd: '/Users/test/vault', surface: 'desktop', isInteractive: true } as never)
  await $.tool.call({ tool: 'mcp__handoff__refresh' } as never)
  let v = await band($, 'desktop')
  expect(await v.find({ key: 'cancel' }), 'queued').toBeDefined()
  await $.turn.complete({ answer: '' } as never)
  await w.clock.advance(5_000)
  v = await band($, 'desktop')
  expect(await v.find({ key: 'copy' }), 'ran after the turn').toBeDefined()
  await v.press({ key: 'close' })

  w.files['/Users/test/.claude/handoffs/.request-sid-1234'] = ''
  await w.clock.advance(6_000)
  expect('/Users/test/.claude/handoffs/.request-sid-1234' in w.files, 'request taken').toBe(false)
  expect(w.files['/Users/test/.claude/handoffs/handoff.log'] ?? '').toContain('asked by Cache Clock')
})
