import type { EngineInterface, Register } from 'claude-code'

import { CONFIG_KEYS, DEFAULTS, NAMES, SOUNDS, configValue, readConfig, isPresetName, isSound, isTestCommand, limitArgv, limitSounds, modeArgv, parseLimitRow, windowKey, pickVariant, playerArgv, readSettings, testOutcome, variantsOf } from './sounds'
import type { AlertSettings, System } from './sounds'

// The guidance lives in the tool's description: it reaches the model whatever other plugins do to the prompt.
const TOOL_SPEC = {
  name: 'play',
  description: `Plays a short notification sound for the user, chosen from the preset they use. The plugin already plays sounds by itself when you finish, ask a question, need a permission, finish a background task or a subagent, run out of context or hit a usage limit: do not repeat those. Use this tool only to mark what the plugin cannot see: "tests-pass" or "tests-fail" after you ran the project's tests in a way the plugin may not have noticed (a script, a CI watch), "success" when a long job you were asked for worked, "warning" when something needs a look, "attention" when you need the user now. Never for routine replies, and at most once for the same thing.`,
  inputSchema: {
    type: 'object',
    properties: {
      sound: { type: 'string', enum: NAMES.filter(n => n !== 'start'), description: 'The case to play.' },
    },
    required: ['sound'],
  },
  isDeferred: false,
}

let toolName = ''
let queue: Promise<unknown> = Promise.resolve()
const fired = new Set<string>()
const lastAt = new Map<string, number>()
let lastByClaude = 0
/** A player may run as long as its longest clip: Windows plays an mp3 for at most 30 seconds, plus its start. */
const PLAYER_TIMEOUT_MS = 40_000
/** The calls auto mode's classifier was asked about: their permission ask is answered without a person. */
const judged = new Set<string>()
let testing = false
let promptChecked = false
// The turn each used-up window was said in: the turn that hits a limit ends as an error too, and only the limit is heard for it.
const limitTurn = new Map<string, string>()
let turnNow = ''
/** The permission mode read for the prompts counted so far: it is written once per prompt, so one reading serves all its asks. */
let modeSeen: { turns: number; mode: string } | undefined

const home = async ($: EngineInterface) => (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '.'
/** Where the user's own presets live: outside the plugin's folder, which an update replaces. */
const userBase = async ($: EngineInterface) => `${await home($)}/.claude/sound-alerts/presets`
const bundledBase = ($: EngineInterface) => `${$.plugin.root}/presets`

/** What the plugin saw lately, for `/alert log`: a sound that did not play leaves no other trace. */
const trace: string[] = []
const note = (text: string) => {
  trace.push(`${new Date().toTimeString().slice(0, 8)} ${text}`)
  if (trace.length > 60) trace.shift()
}

/** Work that must not hold up a hook (a permission prompt waits for hooks): started from a timer, it outlives the dispatch. */
const later = ($: EngineInterface, ms: number, fn: () => Promise<unknown>) => $.clock.after(ms, () => void fn().catch(err => note(`failed: ${String(err)}`)))

// ---- settings and presets ----------------------------------------------------------------------

// The settings are the plugin's page in /plugin and /config (userConfig in plugin.json): read live, and /alert writes through the same rows.
// Outside a terminal (VS Code, the SDK) $.config.list() holds no plugin rows: the values are `options` from register,
// and what /alert changes is kept in the store, for as long as the option it replaced stays the same.
// shortcut: a change made there is not seen in a terminal; drop the store once the engine lists the rows everywhere.
let options: Record<string, unknown> = {}
type Override = { value: unknown; over: unknown }
const overrides = async ($: EngineInterface) => ((await $.store.get('overrides')) ?? {}) as Record<string, Override>

async function load($: EngineInterface): Promise<AlertSettings> {
  const prefix = `${$.plugin.name}.`
  const values: Record<string, unknown> = { ...options }
  for (const [key, o] of Object.entries(await overrides($))) if (o.over === (options[key] ?? null)) values[key] = o.value
  for (const row of await $.config.list()) if (row.key.startsWith(prefix)) values[row.key.slice(prefix.length)] = row.value
  return readConfig(values)
}

/** Writes the settings that differ between two readings. */
async function write($: EngineInterface, before: AlertSettings, after: AlertSettings) {
  for (const key of CONFIG_KEYS) {
    const value = configValue(key, after)
    if (value === configValue(key, before)) continue
    const row = `${$.plugin.name}.${key}`
    if ((await $.config.list()).some(r => r.key === row)) await $.config.set({ key: row, value })
    else await $.store.set('overrides', { ...(await overrides($)), [key]: { value, over: options[key] ?? null } })
  }
}

const save = async ($: EngineInterface, s: AlertSettings) => write($, await load($), s)

/**
 * A change of the plugin's settings reloads the module (the engine does it for any userConfig row), which would drop the answer of a command
 * still running. So a command answers first and writes after, from a timer, and only the rows it changed (two quick commands do not undo each other).
 */
function saveAfterAnswer($: EngineInterface, before: AlertSettings, after: AlertSettings) {
  later($, 0, () => write($, before, after))
}

async function presetFolders($: EngineInterface, base: string): Promise<string[]> {
  const list = await $.fs.list(base).catch(() => [])
  return list.filter(e => e.kind === 'dir' && isPresetName(e.name)).map(e => e.name)
}

async function presets($: EngineInterface): Promise<{ name: string; yours: boolean; bundled: boolean }[]> {
  const yours = await presetFolders($, await userBase($))
  const bundled = await presetFolders($, bundledBase($))
  return [...new Set([...bundled, ...yours])].sort().map(name => ({ name, yours: yours.includes(name), bundled: bundled.includes(name) }))
}

/**
 * The files of one sound in a preset (success.wav, success-01.mp3, ...): the user's own if they have any for it,
 * the bundled ones of the same name after them. A sound of the user's replaces the bundled files of that sound as a whole.
 */
async function filesFor($: EngineInterface, preset: string, sound: string): Promise<string[]> {
  for (const base of [await userBase($), bundledBase($)]) {
    const names = (await $.fs.list(`${base}/${preset}`).catch(() => [])).filter(e => e.kind === 'file').map(e => e.name)
    const found = variantsOf(names, sound)
    if (found.length) return found.map(n => `${base}/${preset}/${n}`)
  }
  return []
}

const lastPlayed = new Map<string, string>()

/** One file for a sound, at random among its variants. */
async function fileFor($: EngineInterface, preset: string, sound: string): Promise<string | undefined> {
  const file = pickVariant(await filesFor($, preset, sound), lastPlayed.get(sound))
  if (file) lastPlayed.set(sound, file)
  return file
}

/** Deletes one folder of the user's own presets: our path only, and one a command line cannot misread. */
async function removeFolder($: EngineInterface, folder: string): Promise<boolean> {
  if (!/\/\.claude\/sound-alerts\/presets\/[A-Za-z0-9][A-Za-z0-9_-]*$/.test(folder.replaceAll('\\', '/')) || /[&|<>^%"]/.test(folder)) return false
  const argv = (await systemOf($)) === 'windows' ? ['cmd', '/c', 'rmdir', '/s', '/q', folder.replaceAll('/', '\\')] : ['rm', '-rf', folder]
  const run = await $.process.run(argv, { timeoutMs: 15_000 }).catch(() => ({ exitCode: 1 }))
  return run.exitCode === 0 && !(await $.fs.exists(folder).catch(() => true))
}

// ---- playing ------------------------------------------------------------------------------------

/** Windows says so in its environment; the others are told by `uname`. */
async function systemOf($: EngineInterface): Promise<System> {
  if ((await $.env.get('OS')) === 'Windows_NT') return 'windows'
  const uname = (await $.process.run(['uname']).catch(() => ({ stdout: '' }))).stdout.trim()
  return uname === 'Darwin' ? 'macos' : 'linux'
}

/** Plays one file with the system's player and answers its one line. Two sounds may overlap: they are not queued. */
async function runPlayer($: EngineInterface, file: string): Promise<string> {
  const argv = playerArgv(await systemOf($), $.plugin.root, file)
  const run = await $.process.run(argv, { timeoutMs: PLAYER_TIMEOUT_MS }).catch(err => ({ exitCode: 1, stdout: '', stderr: String(err) }))
  const line = run.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? ''
  return line || run.stderr.trim().slice(0, 160) || 'the player gave no answer'
}

let transcript: { id: string; path: string } | undefined

/** The transcript file of this session: its name is the session's id, in the folder of its project. */
async function transcriptPath($: EngineInterface): Promise<string | undefined> {
  const id = await $.session.id().catch(() => '')
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined
  if (transcript?.id === id) return transcript.path
  const base = `${await home($)}/.claude/projects`
  for (const dir of await $.fs.list(base).catch(() => [])) {
    const file = `${base}/${dir.name}/${id}.jsonl`
    if (dir.kind === 'dir' && (await $.fs.exists(file).catch(() => false))) return (transcript = { id, path: file }).path
  }
  return undefined
}

/**
 * The permission mode of this session (`default`, `auto`, `acceptEdits`, `plan`), as its transcript last recorded it on a prompt.
 * The engine tells a plugin no mode: the transcript is where it is written. Undefined when it cannot be read.
 */
async function permissionMode($: EngineInterface): Promise<string | undefined> {
  const turns = await $.session.turns().catch(() => -1)
  if (turns >= 0 && modeSeen?.turns === turns) return modeSeen.mode
  const mode = await readMode($)
  if (turns >= 0 && mode) modeSeen = { turns, mode }
  return mode
}

async function readMode($: EngineInterface): Promise<string | undefined> {
  const file = await transcriptPath($)
  if (!file) return undefined
  const run = await $.process.run(modeArgv(await systemOf($), $.plugin.root, file), { timeoutMs: 10_000 }).catch(() => undefined)
  const line = run?.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? ''
  return line.startsWith('ok:') && line.length > 3 ? line.slice(3) : undefined
}

/** The used-up windows that were said (by a measure) and not yet marked with their turn get this turn. */
function markLimits(rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[]) {
  for (const w of rateLimits) {
    const key = windowKey(w.kind, w.resetsAt)
    if (w.percentUsed >= 100 && fired.has(`${key}|100`) && !limitTurn.has(key)) limitTurn.set(key, turnNow)
  }
}

/**
 * What an error turn is: `limit` (a usage limit just rejected it: say the limit), `silent` (the limit was already said for this very
 * turn) or `error`. No waiting: the usage the session reports and, failing that, the transcript's last reply say which.
 * A limit already said in an earlier turn is not new: the person wrote again and it failed again, which is an error.
 */
async function limitVerdict($: EngineInterface, turnId: string): Promise<'limit' | 'silent' | 'error'> {
  const decide = (key: string): 'limit' | 'silent' | 'error' => {
    if (!fired.has(`${key}|100`)) {
      fired.add(`${key}|100`).add(`${key}|75`)
      limitTurn.set(key, turnId)
      return 'limit'
    }
    return limitTurn.get(key) === turnId ? 'silent' : 'error'
  }
  const usage = await $.session.usage().catch(() => undefined)
  const used = (usage?.rateLimits ?? []).filter(w => w.percentUsed >= 100)
  if (used.length) {
    const verdicts = used.map(w => decide(windowKey(w.kind, w.resetsAt)))
    return verdicts.includes('limit') ? 'limit' : verdicts.includes('silent') ? 'silent' : 'error'
  }
  const file = await transcriptPath($)
  if (!file) return 'error'
  const run = await $.process.run(limitArgv(await systemOf($), $.plugin.root, file), { timeoutMs: 10_000 }).catch(() => undefined)
  const key = parseLimitRow(run?.stdout ?? '')
  return key ? decide(key) : 'error'
}

/**
 * Plays a case of sound if the user wants it: the switch is on, it is not muted, it did not just play.
 * Answers why not, or `played`. `force` is for the user's own tests: no switch, no mute.
 */
async function sound($: EngineInterface, name: string, why: string, force = false): Promise<string> {
  const s = await load($)
  if (!force) {
    if (!s.enabled) return 'off'
    if (s.muted.includes(name)) return 'muted'
    const now = await $.clock.now()
    // Several things can end together (subagents): one sound is enough.
    if (now - (lastAt.get(name) ?? -Infinity) < 1500) return 'too soon'
    lastAt.set(name, now)
  }
  // In auto mode the classifier answers a permission: nobody is asked, so nothing sounds.
  if (name === 'permission' && !force && s.quietAuto) {
    const mode = await permissionMode($)
    note(`permission: mode ${mode ?? 'unknown'}`)
    if (mode === 'auto') return 'auto mode'
  }
  const file = await fileFor($, s.preset, name)
  if (!file) {
    note(`${name}: no file for it in ${s.preset}`)
    return `the preset ${s.preset} has no file for ${name}`
  }
  // What is about to play, said in the small notice area; the command that plays by hand says it in its answer.
  if (s.notice && !force) $.ui.toast(`${s.preset}: ${file.split('/').pop()} played`)
  if (force) {
    const line = await runPlayer($, file)
    note(`${name} (${why}): ${line}`)
    return line.startsWith('ok:') ? 'played' : line.replace(/^error:/, '')
  }
  later($, 0, async () => {
    const line = await runPlayer($, file)
    note(`${name} (${why}): ${line}`)
  })
  return 'played'
}

// ---- the command and Claude's tool -----------------------------------------------------------

const describe = (s: AlertSettings) =>
  `sound-alerts is ${s.enabled ? 'on' : 'off'}; preset ${s.preset}; muted: ${s.muted.join(', ') || 'none'}; Claude may play sounds itself: ${s.claude ? 'yes' : 'no'}. These are also on the plugin's settings page (the gear in /plugin).`

const HELP = [
  '/alert                          how it is set',
  '/alert on | off                 the master switch',
  '/alert presets                  the presets you can use',
  '/alert preset <name>            use a preset',
  '/alert new <name>               make a folder for a preset of yours and say where it is',
  '/alert remove <name> [yes]      delete a preset of yours (it says what goes first; the bundled ones stay)',
  '/alert sounds                   every case of sound, whether it is on and the preset has its file',
  '/alert play <sound>             hear one now (even if it is muted)',
  '/alert test [preset]            hear all of them one after the other, saying which one is playing (muted ones too)',
  '/alert mute <sound>... | unmute <sound>... | unmute all',
  '/alert notice on | off          the small notice with what played ("meme: success-02.mp3 played")',
  '/alert claude on | off          whether Claude may play sounds itself',
  '/alert log                      what the plugin saw lately (when a sound does not play)',
].join('\n')

async function command($: EngineInterface, args: string): Promise<string> {
  const [verb = '', ...rest] = args.trim().split(/\s+/).filter(Boolean)
  const s = await load($)
  switch (verb.toLowerCase()) {
    case '':
      return describe(s)
    case 'on':
    case 'off':
      saveAfterAnswer($, s, { ...s, enabled: verb.toLowerCase() === 'on' })
      return `Sounds ${verb.toLowerCase()}.`
    case 'presets': {
      const list = await presets($)
      return list.map(p => `${p.name === s.preset ? '*' : ' '} ${p.name}  (${p.yours && p.bundled ? 'bundled, with files of yours' : p.yours ? 'yours' : 'bundled'})`).join('\n') + `\nYours go in ${await userBase($)}/<name>/ : /alert new <name>`
    }
    case 'preset': {
      const name = rest[0] ?? ''
      const found = (await presets($)).find(p => p.name.toLowerCase() === name.toLowerCase())
      if (!found) return `No preset "${name}". /alert presets lists them.`
      saveAfterAnswer($, s, { ...s, preset: found.name })
      return `Preset ${found.name}.`
    }
    case 'new': {
      const name = rest[0] ?? ''
      if (!isPresetName(name)) return 'Usage: /alert new <name>: letters, digits, dash or underscore, up to 32.'
      const folder = `${await userBase($)}/${name}`
      if ((await $.fs.exists(folder).catch(() => false)) || (await presets($)).some(p => p.name.toLowerCase() === name.toLowerCase())) return `A preset called ${name} exists already: /alert presets.`
      const files = SOUNDS.map(x => `${x.name}   ${x.when}`).join('\n')
      await $.fs.write(`${folder}/README.txt`, `Put .wav or .mp3 files here, named like these sounds: done.wav, done.mp3.\nSeveral files for one sound (success-01.mp3, success-02.wav, ...): one is picked at random each time.\nA sound with no file stays silent. Then: /alert preset ${name}\n\n${files}\n`)
      return `Made ${folder}\nPut your .wav or .mp3 files there (see README.txt), then /alert preset ${name}`
    }
    case 'remove': {
      const found = (await presets($)).find(p => p.name.toLowerCase() === (rest[0] ?? '').toLowerCase())
      if (!found) return `No preset "${rest[0] ?? ''}". /alert presets lists them.`
      if (!found.yours) return `${found.name} comes with the plugin: it cannot be removed. Yours are the ones marked so in /alert presets.`
      const folder = `${await userBase($)}/${found.name}`
      const count = (await $.fs.list(folder).catch(() => [])).length
      if (rest[1]?.toLowerCase() !== 'yes') return `This deletes the folder ${folder} (${count} files).${found.bundled ? ` The bundled ${found.name} stays.` : ''}\nTo go on: /alert remove ${found.name} yes`
      if (!(await removeFolder($, folder))) return `Could not delete ${folder}: delete it yourself.`
      // The preset in use is gone: the default takes its place.
      if (s.preset === found.name && !found.bundled) saveAfterAnswer($, s, { ...s, preset: DEFAULTS.preset })
      return `Removed ${folder}.${s.preset === found.name && !found.bundled ? ` Preset ${DEFAULTS.preset} is in use now.` : ''}`
    }
    case 'sounds': {
      const lines: string[] = []
      for (const x of SOUNDS) {
        const count = (await filesFor($, s.preset, x.name)).length
        const files = count === 0 ? '(no file) ' : count > 1 ? `(${count} files) ` : ''
        lines.push(`${s.muted.includes(x.name) ? '[muted]' : '[on]   '} ${x.name.padEnd(14)} ${files}${x.when}`)
      }
      return `Preset ${s.preset}:\n${lines.join('\n')}`
    }
    case 'test': {
      const wanted = rest[0] ?? s.preset
      const preset = (await presets($)).find(p => p.name.toLowerCase() === wanted.toLowerCase())
      if (!preset) return `No preset "${wanted}". /alert presets lists them.`
      if (testing) return 'A test is already running.'
      testing = true
      try {
        const lines: string[] = []
        for (const [i, x] of SOUNDS.entries()) {
          const head = `${i + 1}/${SOUNDS.length} ${x.name}`
          const files = await filesFor($, preset.name, x.name)
          if (files.length === 0) {
            lines.push(`${head}: (no file)`)
            continue
          }
          // Every file of the sound, variants too, each said while it plays: the status line, and a notice that stays a moment.
          for (const file of files) {
            const label = files.length > 1 ? `${head} [${file.split('/').pop()}]` : head
            $.ui.status(`sound-alerts: ${label}`)
            $.ui.toast(`${label}: ${x.when}`)
            const line = await runPlayer($, file)
            note(`${x.name} (test, ${file.split('/').pop()}): ${line}`)
            lines.push(`${label}: ${line.startsWith('ok:') ? 'played' : line.replace(/^error:/, 'not played: ')}  (${x.when})`)
          }
        }
        return `Preset ${preset.name}:\n${lines.join('\n')}`
      } finally {
        testing = false
        $.ui.status(undefined)
      }
    }
    case 'play': {
      const name = rest[0] ?? ''
      if (!isSound(name)) return `No sound "${name}". /alert sounds lists them.`
      const out = await sound($, name, 'by hand', true)
      return out === 'played' ? `Played ${name}.` : `Not played: ${out}`
    }
    case 'mute':
    case 'unmute': {
      const names = rest[0]?.toLowerCase() === 'all' && verb.toLowerCase() === 'unmute' ? [...s.muted] : rest
      const bad = names.filter(n => !isSound(n))
      if (!names.length || bad.length) return bad.length ? `No sound "${bad[0]}". /alert sounds lists them.` : `Usage: /alert ${verb.toLowerCase()} <sound>...`
      const muted = verb.toLowerCase() === 'mute' ? [...new Set([...s.muted, ...names])] : s.muted.filter(m => !names.includes(m))
      saveAfterAnswer($, s, { ...s, muted })
      return `Muted: ${muted.join(', ') || 'none'}.`
    }
    case 'notice': {
      const v = rest[0]?.toLowerCase()
      if (v !== 'on' && v !== 'off') return `The notice with what played is ${s.notice ? 'on' : 'off'}: /alert notice on | off`
      saveAfterAnswer($, s, { ...s, notice: v === 'on' })
      return `The notice with what played is ${v}.`
    }
    case 'claude': {
      const v = rest[0]?.toLowerCase()
      if (v !== 'on' && v !== 'off') return `Claude may play sounds itself: ${s.claude ? 'yes' : 'no'}. /alert claude on | off`
      saveAfterAnswer($, s, { ...s, claude: v === 'on' })
      return `Claude ${v === 'on' ? 'may' : 'may not'} play sounds itself.`
    }
    case 'log':
      return trace.join('\n') || 'Nothing yet.'
    default:
      return HELP
  }
}

/** Claude asked for a sound: only from the list, only if the user allows it, never in a burst. */
async function answerTool($: EngineInterface, input: Record<string, unknown>): Promise<string> {
  const name = String(input.sound ?? '')
  if (!isSound(name) || name === 'start') return `Not played: "${name}" is not one of: ${NAMES.filter(n => n !== 'start').join(', ')}.`
  const s = await load($)
  if (!s.claude) return 'Not played: the user switched off the sounds Claude plays itself.'
  const now = await $.clock.now()
  if (now - lastByClaude < 2000) return 'Not played: too soon after the last one.'
  lastByClaude = now
  const out = await sound($, name, 'Claude')
  return out === 'played' ? `Played ${name}.` : `Not played: ${out}.`
}

// ---- the module ----------------------------------------------------------------------------------

export const register: Register = (on, opts) => {
  options = { ...opts }
  on('session.start', async ($, e, next) => {
    const reg = (await $.tool.register(TOOL_SPEC).catch(() => undefined)) as { tool?: string } | undefined
    toolName = reg?.tool ?? `mcp__${$.plugin.name}__${TOOL_SPEC.name}`
    await $.command.register({ name: 'alert', description: 'sound-alerts: notification sounds, in presets you can make yourself' })
    // Settings kept by an earlier version (in the store) move to the page once.
    const old = await $.store.get('settings')
    if (old && !(await $.store.get('migrated'))) {
      await $.store.set('migrated', true)
      await save($, readSettings(old)).catch(err => note(`could not move the old settings: ${String(err)}`))
    }
    void sound($, 'start', 'session start')
    return next(e)
  })

  on('command.run', { command: 'alert' }, async ($, e) => ({ text: await command($, e.args) }))

  // A permission, a question and a plan wait for the user: only a real call counts, not a query.
  on('tool.check', async ($, e, next) => {
    if (e.tool === toolName) return { decision: 'allow' as const }
    const out = await next(e)
    if (e.tool_use_id !== undefined) {
      const name = e.tool === 'AskUserQuestion' ? 'question' : e.tool === 'ExitPlanMode' ? 'plan' : out.decision === 'ask' ? 'permission' : ''
      // The approver says who can be asked: logged, to see whether it tells a person's prompt from the auto mode's classifier.
      const approver = (e as { approver?: string }).approver
      if (name) {
        note(`${name} asked by ${e.tool}: approver ${approver ?? 'none'}, decision ${out.decision}`)
        // A permission waits a moment: in auto mode `tool.judge` follows the check at once, and then the classifier answers, not a person.
        const id = e.tool_use_id
        later($, name === 'permission' ? 400 : 0, async () => {
          if (name === 'permission' && judged.delete(id) && (await load($)).quietAuto) return void note(`permission: ${e.tool} judged by the auto-mode classifier, silent`)
          return sound($, name, e.tool)
        })
      }
    }
    return out
  })

  // Fires only when auto mode is about to ask its classifier about a call: the call's ask is not for a person.
  on('tool.judge', async ($, e, next) => {
    judged.add(e.tool_use_id)
    if (judged.size > 100) judged.delete(judged.values().next().value!)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (e.tool === toolName) return { result: await answerTool($, e as unknown as Record<string, unknown>) }
    const ran = await next(e)
    const command = (e as unknown as { command?: unknown }).command
    if ((e.tool === 'Bash' || e.tool === 'PowerShell') && typeof command === 'string' && ran.deny === undefined && isTestCommand(command)) {
      const result = (ran as { result?: Record<string, unknown> }).result
      // A command sent to the background has not finished: its end is a task-done.
      if (typeof result?.backgroundTaskId !== 'string') {
        const outcome = testOutcome(command, (ran as { text?: string }).text ?? '', ran.isError === true)
        if (outcome) later($, 0, () => sound($, outcome === 'pass' ? 'tests-pass' : 'tests-fail', command.slice(0, 40)))
      }
    }
    return ran
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) turnNow = e.turnId
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'task-notification') later($, 0, () => sound($, 'task-done', 'background task'))
    else if (!promptChecked) {
      // A limit that is over its threshold when the session starts is said once, at the first prompt: the measure only comes after a turn.
      promptChecked = true
      const usage = await $.session.usage().catch(() => undefined)
      if (usage?.rateLimits?.length) for (const name of limitSounds(fired, usage.rateLimits, usage.context?.percent)) later($, 0, () => sound($, name, 'first prompt'))
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const reason = (e as { reason?: string }).reason
    const name = e.agentId !== undefined ? (reason === 'answer' ? 'agent-done' : '') : reason === 'answer' ? 'done' : reason === 'error' ? 'error' : reason === 'refusal' ? 'attention' : ''
    if (name === 'error' && e.agentId === undefined) {
      const verdict = await limitVerdict($, e.turnId)
      note(`error turn: ${verdict}`)
      if (verdict === 'limit') later($, 0, () => sound($, 'limit', 'turn'))
      else if (verdict === 'error') later($, 0, () => sound($, name, 'turn'))
    } else if (name) later($, 0, () => sound($, name, e.agentId !== undefined ? `agent ${e.agentId}` : 'turn'))
    return next(e)
  })

  // The usage limits and the context window, measured after each turn.
  on('session.measure', async ($, e, next) => {
    // The measure comes with the end of the turn: a moment later, so that it does not play on top of done.
    for (const name of limitSounds(fired, e.rateLimits, e.context.percent)) later($, 1500, () => sound($, name, 'measure'))
    markLimits(e.rateLimits)
    return next(e)
  })
}

