import type { EngineInterface, Register } from 'claude-code'

// Desktop Tidy Guard: a NEW file written straight onto the Desktop is refused, with a
// note telling Claude to use a subfolder. Files already on the Desktop can still be
// changed, and anything inside a Desktop subfolder is fine.

const NAME = 'desktop-tidy'
const DENY =
  'desktop-tidy: do not save new files loose on the Desktop. Put it in a Desktop subfolder ' +
  '(the project\'s own folder, such as Desktop\\Work or Desktop\\Xmas Gift 2026, or a new folder named for the project), then try again.'

const slashes = (p: string) => p.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const parentOf = (p: string) => slashes(p).replace(/\/[^/]*$/, '')

let desktops: string[] = []
let claudeDir = ''

async function findDesktops($: EngineInterface) {
  const v = (x: string | undefined) => (x ?? '').trim()
  const home = v(await $.env.get('USERPROFILE').catch(() => undefined)) || v(await $.env.get('HOME').catch(() => undefined))
  const oneDrive = v(await $.env.get('OneDrive').catch(() => undefined))
  const config = v(await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined))
  claudeDir = slashes(config || `${home}/.claude`)
  desktops = [home && `${home}/Desktop`, oneDrive && `${oneDrive}/Desktop`].filter(Boolean).map(slashes)
}

// The /mods switchboard turns a mod off in every chat with switches.json.
async function isOff($: EngineInterface) {
  try {
    const path = `${claudeDir}/mods/switches.json`
    if (!(await $.fs.exists(path))) return false
    const json = JSON.parse(String(await $.fs.read(path))) as Record<string, unknown>
    return json[NAME] === false
  } catch {
    return false
  }
}

export const isLooseOnDesktop = (filePath: string, desks: string[]) => desks.includes(parentOf(filePath))

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await findDesktops($)
    return result
  })

  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    if (!desktops.length) await findDesktops($)
    if (!isLooseOnDesktop(e.file_path, desktops)) return next(e)
    if (await $.fs.exists(e.file_path).catch(() => false)) return next(e)
    if (await isOff($)) return next(e)
    return { deny: DENY }
    // A guard that breaks lets the save through rather than blocking your work.
  }).catch(($, e, next) => next(e))
}
