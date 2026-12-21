import type { EngineInterface } from 'claude-code'

// The few jobs the engine has no call for: where the Claude folder is, copying text
// to the system clipboard, and opening a file with its default app.

type System = 'mac' | 'windows' | 'linux'
let system: System | undefined

export async function systemOf($: EngineInterface): Promise<System> {
  if (system) return system
  // OS=Windows_NT on every Windows; elsewhere uname says which.
  if ((await $.env.get('OS').catch(() => undefined)) === 'Windows_NT') return (system = 'windows')
  const r = await $.process.run(['uname', '-s'], { timeoutMs: 5_000 }).catch(() => undefined)
  return (system = r?.stdout.trim() === 'Linux' ? 'linux' : 'mac')
}

const slashes = (p: string) => p.trim().replace(/\\/g, '/').replace(/\/+$/, '')

// CLAUDE_CONFIG_DIR, else <home>/.claude. Always forward slashes.
export async function claudeDir($: EngineInterface): Promise<string> {
  const clean = (v: string | undefined) => (v ?? '').trim()
  const profile = clean(await $.env.get('USERPROFILE').catch(() => undefined))
  const unixHome = clean(await $.env.get('HOME').catch(() => undefined))
  const win = (await systemOf($)) === 'windows'
  const home = slashes((win ? profile || unixHome : unixHome || profile) || '')
  const set = clean(await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined))
  if (set) return slashes(set === '~' ? home : /^~[\\/]/.test(set) ? home + set.slice(1) : set)
  if (home) return `${home}/.claude`
  // Last resort: the plugin sits somewhere under the Claude folder.
  const root = slashes($.plugin.root)
  const at = root.indexOf('/.claude/')
  return at >= 0 ? root.slice(0, at + 8) : `${root}/.handoffs-home`
}

function b64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let raw = ''
  for (let i = 0; i < bytes.length; i += 1) raw += String.fromCharCode(bytes[i] ?? 0)
  return btoa(raw)
}

// PowerShell with the script passed encoded, so no quoting can break it.
function ps($: EngineInterface, script: string, init: { stdin?: string; env?: Record<string, string> } = {}) {
  const full = `$ErrorActionPreference='Stop'; ${script}`
  let utf16 = ''
  for (let i = 0; i < full.length; i += 1) utf16 += String.fromCharCode(full.charCodeAt(i) & 255, full.charCodeAt(i) >> 8)
  return $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', btoa(utf16)], {
    timeoutMs: 15_000,
    ...init,
  })
}

const LINUX_COPY = `t=$(cat); for c in wl-copy "xclip -selection clipboard" "xsel --clipboard --input" clip.exe; do set -- $c; command -v "$1" >/dev/null 2>&1 || continue; printf '%s' "$t" | "$@" >/dev/null 2>&1 && exit 0; done; exit 3`

// The system clipboard, for surfaces where $.ui.copy has no path.
export async function copyToSystem($: EngineInterface, text: string): Promise<boolean> {
  const sys = await systemOf($)
  const r =
    sys === 'mac'
      ? await $.process.run(['pbcopy'], { stdin: text, timeoutMs: 10_000 })
      : sys === 'linux'
        ? await $.process.run(['sh', '-c', LINUX_COPY], { stdin: text, timeoutMs: 10_000 })
        : await ps($, 'Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())))', { stdin: b64(text) })
  return r.exitCode === 0
}

const LINUX_OPEN = `for c in xdg-open wslview "gio open"; do set -- $c; command -v "$1" >/dev/null 2>&1 || continue; "$@" "$HANDOFF_PATH" >/dev/null 2>&1 && exit 0; done; exit 3`

export async function openFile($: EngineInterface, path: string): Promise<boolean> {
  const sys = await systemOf($)
  if (sys === 'mac') return (await $.process.run(['open', path], { timeoutMs: 10_000 })).exitCode === 0
  if (sys === 'linux') return (await $.process.run(['sh', '-c', LINUX_OPEN], { env: { HANDOFF_PATH: path }, timeoutMs: 10_000 })).exitCode === 0
  // Explorer wants backslashes in a file path; a link (claude://...) goes as written.
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(path)
  const r = await ps($, 'Start-Process -FilePath $env:HANDOFF_PATH', { env: { HANDOFF_PATH: isUrl ? path : path.replace(/\//g, '\\') } })
  return r.exitCode === 0
}

// $.fs.remove where the engine has it (2.1.335+), else the system's own delete.
export async function removeFile($: EngineInterface, path: string): Promise<void> {
  try {
    await $.fs.remove(path)
    return
  } catch {
    // Older engine, or the file is already gone.
  }
  if ((await systemOf($)) === 'windows') await ps($, 'Remove-Item -LiteralPath $env:HANDOFF_PATH -Force -ErrorAction SilentlyContinue', { env: { HANDOFF_PATH: path } })
  else await $.process.run(['rm', '-f', path], { timeoutMs: 5_000 })
}

export async function pasteKeys($: EngineInterface) {
  return (await systemOf($)) === 'mac' ? '⌘V' : 'Ctrl+V'
}
