import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { NAMES } from '../hooks/sounds'

const TOOL = 'mcp__sound-alerts__play'
const USER = 'C:/Users/test/.claude/sound-alerts/presets'
const norm = (p: string) => p.replaceAll('\\', '/')

// The engine beneath the plugin: every player run lands in `runs`, and the bundled presets exist as files.
function engine(on: On, system: 'Windows_NT' | 'Darwin' | 'Linux' = 'Windows_NT', store: Record<string, unknown> = {}) {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on, store)
  // The plugin's settings page (userConfig): the rows start at the manifest's defaults, and a set changes them.
  // These are the defaults of plugin.json's userConfig.
  const config: Record<string, unknown> = { 'sound-alerts.enabled': true, 'sound-alerts.preset': 'soft', 'sound-alerts.muted': 'start, task-done, agent-done', 'sound-alerts.quietAuto': true, 'sound-alerts.claude': true, 'sound-alerts.notice': true }
  on('config.list', () => ({ value: Object.entries(config).map(([key, value]) => ({ key, label: key, kind: 'toggle', value })) }) as never)
  on('config.set', (_, e) => ((config[e.key] = e.value), { value: e.value }) as never)
  mock.env(on, system === 'Windows_NT' ? { USERPROFILE: 'C:/Users/test', OS: 'Windows_NT' } : { HOME: '/home/test' })
  const files: Record<string, string> = {}
  const runs: string[][] = []
  const timeouts: (number | undefined)[] = []
  // The session's transcript, and the mode it last recorded: auto, default, or nothing.
  const session = { mode: 'default', limit: '', id: '2fdd950f-c860-4b16-9043-8f4a6478f907' }
  files[`C:/Users/test/.claude/projects/some-project/${session.id}.jsonl`] = 'x'
  on('session.id', () => ({ value: session.id }) as never)
  const bundled = (path: string) => {
    const m = /\/presets(?:\/(soft|retro)(?:\/([a-z0-9-]+)\.wav)?)?$/.exec(norm(path))
    return !!m && !norm(path).includes('/.claude/') && (m[2] === undefined || NAMES.includes(m[2]))
  }
  const notices: string[] = []
  on('ui.toast', (_, e) => (notices.push(JSON.stringify(e)), { value: undefined }) as never)
  on('ui.status', () => ({ value: undefined }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__sound-alerts__${e.name}` } }))
  const registered: string[] = []
  on('command.register', (_, e) => (registered.push(e.name), { value: { command: e.name } }))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'uname') return { value: { exitCode: 0, stdout: `${system}\n`, stderr: '' } } as never
    // The script that reads the mode a transcript recorded.
    if (e.argv.some(a => /mode\.(ps1|sh)$/.test(a))) return { value: { exitCode: 0, stdout: `ok:${session.mode}\n`, stderr: '' } } as never
    // The script that reads whether the transcript's last reply was a usage limit.
    if (e.argv.some(a => /limit\.(ps1|sh)$/.test(a))) return { value: { exitCode: 0, stdout: `ok:${session.limit}
`, stderr: '' } } as never
    runs.push([...e.argv])
    timeouts.push(e.init?.timeoutMs)
    // Removing a folder removes what is under it.
    if (e.argv[0] === 'cmd' || e.argv[0] === 'rm') {
      const dir = norm(e.argv.at(-1)!)
      for (const p of Object.keys(files)) if (norm(p).startsWith(dir)) delete files[p]
    }
    return { value: { exitCode: 0, stdout: 'ok:played\n', stderr: '' } } as never
  })
  on('tool.call', (_, e) => {
    const text = JSON.stringify(e)
    if (text.includes('FAILS')) return { isError: true, result: 'exit 1', text: 'Exit code 1' } as never
    if (text.includes('BACKGROUND')) return { result: { backgroundTaskId: 'b1' } } as never
    // A piped run: the exit status is tail's, the output tells the truth.
    if (text.includes('PIPED_FAIL')) return { result: { ok: true }, text: '1 failed, 2 passed in 0.1s' } as never
    if (text.includes('PIPED_SILENT')) return { result: { ok: true }, text: '' } as never
    return { result: { ok: true } }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_, e) => ({ text: e.text }) as never)
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('fs.read', (_, e) => (e.path in files ? { value: files[e.path]! } : Promise.reject(new Error('missing'))))
  on('fs.write', (_, e) => ((files[e.path] = e.text), { value: undefined }))
  on('fs.exists', (_, e) => ({ value: bundled(e.path) || Object.keys(files).some(p => norm(p).startsWith(norm(e.path))) }) as never)
  on('fs.list', (_, e) => {
    const base = norm(e.path ?? '')
    if (bundled(base) && base.endsWith('/presets')) return { value: ['soft', 'retro'].map(name => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })) } as never
    // A bundled preset's folder holds one .wav for each sound.
    if (bundled(base) && /[/]presets[/](soft|retro)$/.test(base)) return { value: NAMES.map(n => ({ name: `${n}.wav`, kind: 'file', size: 1, mtimeMs: 0, isLink: false })) } as never
    const names = new Set<string>()
    for (const p of Object.keys(files)) if (norm(p).startsWith(`${base}/`)) names.add(norm(p).slice(base.length + 1).split('/')[0]!)
    return { value: [...names].map(name => ({ name, kind: files[`${base}/${name}`] === undefined ? 'dir' : 'file', size: 0, mtimeMs: 0, isLink: false })) } as never
  })
  // What the player was asked to play, as `preset/sound`.
  const played = () => runs.map(argv => /presets[/]([\w-]+)[/]([\w-]+)[.](wav|mp3)$/.exec(norm(argv.at(-1)!))?.slice(1, 3).join('/') ?? argv.join(' '))
  current = clock
  return { files, runs, clock, played, registered, notices, session, timeouts, config }
}

// The setting page reloads the module when a row changes: a command that wrote it before answering lost its answer ("no command.run hook answered it").
test('a command answers before its setting is written, and the setting follows', async ($, on) => {
  const { config, clock } = engine(on)
  await start($)
  expect(await answer($, 'preset retro')).toBe('Preset retro.')
  expect(config['sound-alerts.preset']).toBe('soft')
  await clock.advance(1)
  expect(config['sound-alerts.preset']).toBe('retro')
  // Two quick commands: the second does not put the first one's setting back.
  await answer($, 'notice off')
  await answer($, 'preset soft')
  await clock.advance(1)
  expect(config['sound-alerts.notice']).toBe(false)
  expect(config['sound-alerts.preset']).toBe('soft')
})

// A command answers first and writes its setting from a timer (a settings change reloads the module and would drop the answer): the helper lets that timer run.
let current: { advance: (ms: number) => Promise<void> } | undefined
const answer = async ($: Engine, args: string) => ((await $.command.run({ command: 'alert', args, origin: { kind: 'composer' } } as never)) as { text?: string }).text ?? ''
const cmd = async ($: Engine, args: string) => {
  const text = await answer($, args)
  await current?.advance(1)
  return text
}
const start = ($: Engine) => $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
const done = ($: Engine, extra: Record<string, unknown> = {}) =>
  $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer', ...extra } as never)
const call = ($: Engine, tool: string, fields: Record<string, unknown> = {}) => $.tool.call({ tool, ...fields } as never) as Promise<{ result?: unknown }>

// Claude Code ships commands with some names: registering one fails and the whole session.start hook is skipped.
test('the command is alert and the tool is registered, and nothing plays at the start of a session', async ($, on) => {
  const { registered, played, clock } = engine(on)
  await start($)
  await clock.advance(100)
  expect(registered).toEqual(['alert'])
  expect(played()).toEqual([])
  expect(await cmd($, '')).toBe("sound-alerts is on; preset soft; muted: start, task-done, agent-done; Claude may play sounds itself: yes. These are also on the plugin's settings page (the gear in /plugin).")
})

test('the start sound plays once it is unmuted', async ($, on) => {
  const { played, clock } = engine(on)
  await start($)
  expect(await cmd($, 'unmute start')).toBe('Muted: task-done, agent-done.')
  await start($)
  await clock.advance(100)
  expect(played()).toEqual(['soft/start'])
})

test('the player may run as long as the longest clip, not 15 seconds', async ($, on) => {
  const { timeouts } = engine(on)
  await start($)
  expect(await cmd($, 'play done')).toBe('Played done.')
  expect(timeouts.at(-1)).toBeGreaterThanOrEqual(35_000)
})

test('a sound that plays says so in a small notice, unless the notice is off or the sound is muted', async ($, on) => {
  const { files, notices, clock } = engine(on)
  await start($)
  const done = () => $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as never)
  await done()
  await clock.advance(2_500)
  expect(notices.length).toBe(1)
  expect(notices[0]).toContain('soft: done.wav played')

  // The file that was picked, with the preset it is in.
  files[`${USER}/pippo/done-01.mp3`] = 'ID3'
  await cmd($, 'preset pippo')
  await done()
  await clock.advance(2_500)
  expect(notices.at(-1)).toContain('pippo: done-01.mp3 played')

  // A muted sound plays nothing and says nothing.
  await cmd($, 'mute done')
  await done()
  await clock.advance(2_500)
  expect(notices.length).toBe(2)
  await cmd($, 'unmute done')

  expect(await cmd($, 'notice')).toMatch(/is on/)
  expect(await cmd($, 'notice off')).toBe('The notice with what played is off.')
  await done()
  await clock.advance(2_500)
  expect(notices.length).toBe(2)
  expect(await cmd($, 'notice nope')).toMatch(/is off: \/alert notice/)
  await cmd($, 'notice on')
  await done()
  await clock.advance(2_500)
  expect(notices.length).toBe(3)
})

test('a turn that ended plays done, in the player of the system', async ($, on) => {
  const { runs, played, clock } = engine(on)
  await start($)
  await $.turn.start({ text: 'x', turnId: 't1' })
  await done($)
  await clock.advance(100)
  expect(played()).toEqual(['soft/done'])
  expect(runs[0]!.slice(0, 2)).toEqual(['powershell', '-NoProfile'])
  expect(runs[0]!.at(-4)).toBe('-File')
  expect(runs[0]!.at(-3)!.endsWith('/scripts/play.ps1')).toBe(true)
})

for (const system of ['Darwin', 'Linux'] as const) {
  test(`${system}: the player is play.sh with the file as its one argument`, async ($, on) => {
    const { runs, played, clock } = engine(on, system)
    await start($)
    await done($)
    await clock.advance(100)
    expect(played()).toEqual(['soft/done'])
    expect(runs[0]!.slice(0, 1)).toEqual(['bash'])
    expect(runs[0]!.length).toBe(3)
  })
}

test('an interrupted turn is silent, an error and a refusal are not', async ($, on) => {
  const { played, clock } = engine(on)
  await start($)
  await done($, { reason: 'aborted', isAborted: true })
  await clock.advance(100)
  expect(played()).toEqual([])
  await done($, { reason: 'error' })
  await clock.advance(2_000)
  await done($, { reason: 'refusal', refusal: { category: null, explanation: null } })
  await clock.advance(100)
  expect(played()).toEqual(['soft/error', 'soft/attention'])
})

test('a subagent that ended plays agent-done, and several at once play it once', async ($, on) => {
  const { played, clock } = engine(on)
  await start($)
  // Silent at first: it fires often during a long job.
  await done($, { agentId: 'a0' })
  await clock.advance(2_000)
  expect(played()).toEqual([])
  await cmd($, 'unmute agent-done')
  await done($, { agentId: 'a1' })
  await done($, { agentId: 'a2' })
  await done($, { agentId: 'a3' })
  await clock.advance(100)
  expect(played()).toEqual(['soft/agent-done'])
  await clock.advance(2_000)
  await done($, { agentId: 'a4' })
  await clock.advance(100)
  expect(played()).toEqual(['soft/agent-done', 'soft/agent-done'])
})

test('a question, a plan and a permission each have a sound, and an allowed call has none', async ($, on) => {
  const { played, clock } = engine(on)
  on('tool.check', (_, e) => ({ decision: JSON.stringify(e).includes('ASK') ? ('ask' as const) : ('allow' as const) }))
  await start($)
  await call($, 'AskUserQuestion', { questions: [] })
  await clock.advance(2_000)
  await call($, 'ExitPlanMode', { plan: 'p' })
  await clock.advance(2_000)
  await call($, 'Bash', { command: 'ASK me' })
  await clock.advance(2_000)
  await call($, 'Bash', { command: 'ls' })
  await clock.advance(2_000)
  expect(played()).toEqual(['soft/question', 'soft/plan', 'soft/permission'])
})

test('the permission sound reads the mode from the transcript: nothing in auto mode, a sound in the others or when it is not known', async ($, on) => {
  const { played, clock, session } = engine(on)
  on('tool.check', (_, e) => ({ decision: JSON.stringify(e).includes('ASK') ? ('ask' as const) : ('allow' as const) }))
  await start($)

  session.mode = 'auto'
  await call($, 'Bash', { command: 'ASK one' })
  await clock.advance(2_000)
  expect(played()).toEqual([])

  session.mode = 'default'
  await call($, 'Bash', { command: 'ASK two' })
  await clock.advance(2_000)
  expect(played()).toEqual(['soft/permission'])

  // A mode the transcript does not hold yet (a new session): the sound stays, as before.
  session.mode = ''
  await call($, 'Bash', { command: 'ASK three' })
  await clock.advance(2_000)
  expect(played()).toEqual(['soft/permission', 'soft/permission'])

  const log = await cmd($, 'log')
  expect(log).toMatch(/permission: mode auto/)
  expect(log).toMatch(/permission: mode default/)
  expect(log).toMatch(/permission: mode unknown/)
})

test('a permission the auto-mode classifier is asked about (tool.judge) stays silent, whatever the transcript says', async ($, on) => {
  const { played, clock, session } = engine(on)
  session.mode = 'default'
  // The engine under the plugin: in auto mode a judge follows the check of the same call.
  on('tool.check', async ($$, e) => {
    const ask = JSON.stringify(e).includes('ASK')
    if (ask && JSON.stringify(e).includes('CLASSIFIER')) await $$.tool.judge({ ...e, tool_use_id: e.tool_use_id! } as never)
    return { decision: ask ? ('ask' as const) : ('allow' as const) }
  })
  on('tool.judge', () => ({ decision: 'allow' as const }))
  await start($)
  await call($, 'Bash', { command: 'ASK CLASSIFIER' })
  await clock.advance(2_000)
  expect(played()).toEqual([])
  await call($, 'Bash', { command: 'ASK person' })
  await clock.advance(2_000)
  expect(played()).toEqual(['soft/permission'])
})

test('the settings page rules: a change there is heard at once, /alert writes through the same rows, an old store moves over', async ($, on) => {
  const { played, clock, config } = engine(on, 'Windows_NT', { settings: { enabled: true, preset: 'retro', muted: ['done', 'start'], claude: false, notice: true } })
  await start($)
  // The settings kept by an earlier version are on the page now.
  expect(config['sound-alerts.preset']).toBe('retro')
  expect(config['sound-alerts.muted']).toBe('done, start')
  expect(config['sound-alerts.claude']).toBe(false)
  await done($)
  await clock.advance(2_000)
  expect(played()).toEqual([])
  // A change in the menu: unmute done, switch preset.
  config['sound-alerts.muted'] = ''
  config['sound-alerts.preset'] = 'soft'
  await done($, { turnId: 't2' })
  await clock.advance(2_000)
  expect(played()).toEqual(['soft/done'])
  // The command writes the page's rows.
  await cmd($, 'mute question plan')
  expect(config['sound-alerts.muted']).toBe('question, plan')
  await cmd($, 'off')
  expect(config['sound-alerts.enabled']).toBe(false)
})

test('quiet permission in auto mode can be switched off on the page', async ($, on) => {
  const { played, clock, session, config } = engine(on)
  on('tool.check', (_, e) => ({ decision: JSON.stringify(e).includes('ASK') ? ('ask' as const) : ('allow' as const) }))
  await start($)
  session.mode = 'auto'
  config['sound-alerts.quietAuto'] = false
  await call($, 'Bash', { command: 'ASK one' })
  await clock.advance(2_000)
  expect(played()).toEqual(['soft/permission'])
})

test('a test command that exits 0 plays tests-pass, one that fails plays tests-fail, other commands play nothing', async ($, on) => {
  const { played, clock } = engine(on)
  await start($)
  await call($, 'Bash', { command: 'npm test' })
  await clock.advance(2_000)
  await call($, 'PowerShell', { command: 'pytest FAILS' })
  await clock.advance(2_000)
  await call($, 'Bash', { command: 'git commit -m "add pytest"' })
  await call($, 'Bash', { command: 'ls FAILS' })
  await call($, 'Bash', { command: 'npm test BACKGROUND' })
  await clock.advance(2_000)
  expect(played()).toEqual(['soft/tests-pass', 'soft/tests-fail'])
})

test('a test run behind a pipe is judged by its output: a failed run plays tests-fail, a silent pipe plays nothing', async ($, on) => {
  const { played, clock } = engine(on)
  await start($)
  await call($, 'Bash', { command: 'pytest test -v 2>&1 | tail -n 100 PIPED_FAIL' })
  await clock.advance(2_000)
  await call($, 'Bash', { command: 'pytest -q 2>&1 | tail -n 100 PIPED_SILENT' })
  await clock.advance(2_000)
  expect(played()).toEqual(['soft/tests-fail'])
})

test('a background task that finished plays task-done', async ($, on) => {
  const { played, clock } = engine(on)
  await start($)
  await cmd($, 'unmute task-done')
  await $.prompt.submit({ text: '<task-notification><task-id>b1</task-id></task-notification>', origin: { kind: 'task-notification' } } as never)
  await $.prompt.submit({ text: 'hello', origin: { kind: 'composer' } } as never)
  await clock.advance(100)
  expect(played()).toEqual(['soft/task-done'])
})

test('the usage limits and the context window play their sounds once', async ($, on) => {
  const { played, clock } = engine(on)
  await start($)
  const measure = (percentUsed: number, context: number) =>
    $.session.measure({ context: { window: 200_000, percent: context }, rateLimits: [{ kind: 'five_hour', percentUsed, resetsAt: 'r1' }], changed: ['rateLimits'] } as never)
  await measure(50, 50)
  await measure(85, 50)
  await measure(86, 95)
  // The sounds of a measure wait a moment, so they do not play on top of done.
  await clock.advance(1_000)
  expect(played()).toEqual([])
  await clock.advance(1_000)
  expect(played()).toEqual(['soft/limit-5h', 'soft/context-full'])
  await measure(100, 95)
  await clock.advance(2_000)
  expect(played()).toEqual(['soft/limit-5h', 'soft/context-full', 'soft/limit'])
})

test('the turn that hits the limit ends as an error too: only the limit is heard, no waiting; an error after it is heard', async ($, on) => {
  const { played, clock, session } = engine(on)
  let usage = [{ kind: 'five_hour', percentUsed: 40, resetsAt: '2026-11-01T06:00:00Z' }]
  on('session.usage', () => ({ value: { context: { window: 200_000, percent: 10 }, rateLimits: usage } }) as never)
  await start($)
  const turn = async (id: string) => $.turn.start({ text: 'go', turnId: id } as never)
  const measure = () => $.session.measure({ context: { window: 200_000, percent: 10 }, rateLimits: usage, changed: ['rateLimits'] } as never)

  // The usage says the window is used up: the limit, at once, and not the error.
  usage = [{ kind: 'five_hour', percentUsed: 100, resetsAt: '2026-11-01T06:00:00Z' }]
  await turn('t1')
  await done($, { reason: 'error', turnId: 't1' })
  await clock.advance(50)
  expect(played()).toEqual(['soft/limit'])
  // The measure of that turn comes later and says nothing more.
  await measure()
  await clock.advance(3_000)
  expect(played()).toEqual(['soft/limit'])

  // The person writes again, the limit is already there: the error is heard.
  await turn('t2')
  await done($, { reason: 'error', turnId: 't2' })
  await measure()
  await clock.advance(3_000)
  expect(played()).toEqual(['soft/limit', 'soft/error'])

  // The measure came first in a turn: it said the limit, and the error of the same turn is silent.
  usage = [{ kind: 'seven_day', percentUsed: 100, resetsAt: '2026-11-03T06:00:00Z' }]
  await turn('t3')
  await measure()
  await done($, { reason: 'error', turnId: 't3' })
  await clock.advance(3_000)
  expect(played()).toEqual(['soft/limit', 'soft/error', 'soft/limit'])

  // The usage does not show it yet, the transcript's last reply does (a window and its reset in seconds).
  usage = []
  session.limit = 'five_hour|1792619400'
  await turn('t4')
  await clock.advance(2_000)
  await done($, { reason: 'error', turnId: 't4' })
  await clock.advance(50)
  expect(played().at(-1)).toBe('soft/limit')
  // Not a limit at all: an error.
  session.limit = ''
  await turn('t5')
  await done($, { reason: 'error', turnId: 't5' })
  await clock.advance(50)
  expect(played().at(-1)).toBe('soft/error')
})

test('a limit already past its threshold is said once, at the first prompt of the session', async ($, on) => {
  const { played, clock } = engine(on)
  on('session.usage', () => ({ value: { context: { window: 200_000, percent: 10 }, rateLimits: [{ kind: 'seven_day', percentUsed: 80, resetsAt: 'w1' }] } }) as never)
  await start($)
  await $.prompt.submit({ text: 'hello', origin: { kind: 'composer' } } as never)
  await clock.advance(100)
  expect(played()).toEqual(['soft/limit-week'])
  // Once: the second prompt, and the measure that follows, say nothing more.
  await $.prompt.submit({ text: 'again', origin: { kind: 'composer' } } as never)
  await $.session.measure({ context: { window: 200_000, percent: 10 }, rateLimits: [{ kind: 'seven_day', percentUsed: 82, resetsAt: 'w1' }], changed: ['rateLimits'] } as never)
  await clock.advance(3_000)
  expect(played()).toEqual(['soft/limit-week'])
})

test('off, a muted sound and /alert play', async ($, on) => {
  const { played, clock } = engine(on)
  await start($)
  expect(await cmd($, 'mute done question')).toBe('Muted: start, task-done, agent-done, done, question.')
  await done($)
  await clock.advance(100)
  expect(played()).toEqual([])
  // Played by hand, a muted sound is heard: that is how it is tried.
  expect(await cmd($, 'play done')).toBe('Played done.')
  expect(played()).toEqual(['soft/done'])
  expect(await cmd($, 'unmute all')).toBe('Muted: none.')
  expect(await cmd($, 'off')).toBe('Sounds off.')
  await clock.advance(2_000)
  await done($)
  await clock.advance(100)
  expect(played()).toEqual(['soft/done'])
  expect(await cmd($, 'mute nope')).toMatch(/No sound "nope"/)
  expect(await cmd($, 'play ../x')).toMatch(/No sound/)
})

test('a preset is a folder: the bundled ones, yours, and the one you made override the bundled sounds file by file', async ($, on) => {
  const { files, runs, played, clock } = engine(on)
  await start($)
  expect(await cmd($, 'presets')).toMatch(/ {2}retro {2}\(bundled\)\n\* soft {2}\(bundled\)/)
  expect(await cmd($, 'preset nope')).toMatch(/No preset "nope"/)
  expect(await cmd($, 'preset ../retro')).toMatch(/No preset/)
  expect(await cmd($, 'preset retro')).toBe('Preset retro.')
  await done($)
  await clock.advance(100)
  expect(played()).toEqual(['retro/done'])

  // A preset of the user: a folder with the names of the sounds.
  files[`${USER}/pippo/done.wav`] = 'RIFF'
  expect(await cmd($, 'presets')).toMatch(/pippo {2}\(yours\)/)
  expect(await cmd($, 'preset pippo')).toBe('Preset pippo.')
  await clock.advance(2_000)
  await done($)
  await clock.advance(100)
  expect(played().at(-1)).toBe('pippo/done')
  // A sound it has no file for stays silent.
  await clock.advance(2_000)
  await call($, 'Bash', { command: 'npm test' })
  await clock.advance(100)
  expect(played().length).toBe(2)
  expect(await cmd($, 'play question')).toMatch(/Not played: the preset pippo has no file for question/)
  expect(await cmd($, 'sounds')).toMatch(/\[on\] {4}done\s+Claude finished[\s\S]*\[on\] {4}question\s+\(no file\)/)

  // A folder of the user with the name of a bundled preset overrides it file by file.
  files[`${USER}/soft/done.wav`] = 'RIFF'
  expect(await cmd($, 'preset soft')).toBe('Preset soft.')
  await clock.advance(2_000)
  await done($)
  await clock.advance(100)
  expect(norm(runs.at(-1)!.at(-1)!)).toBe(`${USER}/soft/done.wav`)
})

test('/alert test plays every sound of a preset in turn, muted ones too, and says which', async ($, on) => {
  const { files, played, notices } = engine(on)
  await start($)
  const out = await cmd($, 'test')
  expect(played()).toEqual(NAMES.map(n => `soft/${n}`))
  const lines = out.split('\n')
  expect(lines[0]).toBe('Preset soft:')
  expect(lines.length).toBe(NAMES.length + 1)
  expect(lines[1]).toBe('1/17 done: played  (Claude finished its turn)')
  expect(out).toMatch(/14\/17 start: played/)
  expect(notices.length).toBe(NAMES.length)
  expect(notices[0]).toContain('1/17 done')

  // Another preset, named: only what it has.
  files[`${USER}/pippo/done.wav`] = 'RIFF'
  files[`${USER}/pippo/error.wav`] = 'RIFF'
  const pippo = await cmd($, 'test pippo')
  expect(played().slice(NAMES.length)).toEqual(['pippo/done', 'pippo/error'])
  expect(pippo).toMatch(/2\/17 question: \(no file\)/)
  expect(pippo).toMatch(/9\/17 error: played/)
  expect(await cmd($, 'test nope')).toMatch(/No preset "nope"/)
})

test('/alert remove deletes a preset of yours after saying what goes, and never a bundled one', async ($, on) => {
  const { files, runs, played, clock } = engine(on)
  await start($)
  files[`${USER}/pippo/done.wav`] = 'RIFF'
  files[`${USER}/pippo/error.wav`] = 'RIFF'
  await cmd($, 'preset pippo')

  expect(await cmd($, 'remove soft')).toMatch(/comes with the plugin: it cannot be removed/)
  expect(await cmd($, 'remove retro yes')).toMatch(/comes with the plugin/)
  expect(await cmd($, 'remove ../x yes')).toMatch(/No preset/)
  expect(await cmd($, 'remove nope')).toMatch(/No preset "nope"/)
  const preview = await cmd($, 'remove pippo')
  expect(preview).toContain(`${USER}/pippo (2 files)`)
  expect(preview).toContain('/alert remove pippo yes')
  // Saying what goes deletes nothing.
  expect(runs.filter(a => a[0] === 'cmd' || a[0] === 'rm').length).toBe(0)
  expect(Object.keys(files).filter(k => k.includes("sound-alerts")).length).toBe(2)

  expect(await cmd($, 'remove pippo yes')).toBe(`Removed ${USER}/pippo. Preset soft is in use now.`)
  const gone = runs.find(a => a[0] === 'cmd')!
  expect(gone.slice(0, 5)).toEqual(['cmd', '/c', 'rmdir', '/s', '/q'])
  expect(gone[5]!.endsWith('.claude\\sound-alerts\\presets\\pippo')).toBe(true)
  expect(Object.keys(files).filter(k => k.includes("sound-alerts")).length).toBe(0)
  expect(await cmd($, 'presets')).not.toMatch(/pippo/)
  expect(await cmd($, '')).toMatch(/preset soft;/)
  await done($)
  await clock.advance(100)
  expect(played().at(-1)).toBe('soft/done')

  // A folder of yours with the name of a bundled preset: only its files go, the bundled one stays in use.
  files[`${USER}/soft/done.wav`] = 'RIFF'
  expect(await cmd($, 'remove soft')).toMatch(/\(1 files\)\. The bundled soft stays/)
  expect(await cmd($, 'remove soft yes')).toBe(`Removed ${USER}/soft.`)
  expect(await cmd($, '')).toMatch(/preset soft;/)
})

test('a sound with several files plays one at random, never the same twice in a row, wav and mp3 alike', async ($, on) => {
  const { files, runs, played, clock } = engine(on)
  await start($)
  files[`${USER}/pippo/success-01.mp3`] = 'ID3'
  files[`${USER}/pippo/success-02.wav`] = 'RIFF'
  files[`${USER}/pippo/success.mp3`] = 'ID3'
  files[`${USER}/pippo/limit-5h.mp3`] = 'ID3'
  files[`${USER}/pippo/notes.txt`] = 'not audio'
  files[`${USER}/pippo/success-final.mp3`] = 'ID3'
  await cmd($, 'preset pippo')
  const play = () => $.tool.call({ tool: TOOL, sound: 'success' } as never)
  const heard: string[] = []
  for (let i = 0; i < 40; i++) {
    await play()
    await clock.advance(2_500)
    heard.push(played().at(-1)!)
  }
  expect(runs.length).toBe(40)
  expect(new Set(heard)).toEqual(new Set(['pippo/success-01', 'pippo/success-02', 'pippo/success']))
  for (let i = 1; i < heard.length; i++) expect(heard[i]).not.toBe(heard[i - 1])
  // The file that plays is a real one of the sound: neither another sound's nor a file that is not audio.
  expect(runs.every(a => /success(-0[12])?[.](wav|mp3)$/.test(norm(a.at(-1)!)))).toBe(true)
  // The listing says how many files a sound has, and limit-5h is not a variant of limit.
  const sounds = await cmd($, 'sounds')
  expect(sounds).toMatch(/success\s+\(3 files\)/)
  expect(sounds).toMatch(/limit-5h\s+Claude|limit-5h\s+the 5-hour/)
  expect(sounds).toMatch(/limit\s+\(no file\)/)
})

test('/alert test plays every file of every sound, and says which file', async ($, on) => {
  const { files, played } = engine(on)
  await start($)
  files[`${USER}/pippo/done.mp3`] = 'ID3'
  files[`${USER}/pippo/success-01.mp3`] = 'ID3'
  files[`${USER}/pippo/success-02.wav`] = 'RIFF'
  const out = await cmd($, 'test pippo')
  expect(played()).toEqual(['pippo/done', 'pippo/success-01', 'pippo/success-02'])
  expect(out).toMatch(/1\/17 done: played/)
  expect(out).toMatch(/15\/17 success \[success-01\.mp3\]: played/)
  expect(out).toMatch(/15\/17 success \[success-02\.wav\]: played/)
  expect(out).toMatch(/2\/17 question: \(no file\)/)
})

test('a folder of yours with files for a sound replaces the bundled files of that sound only', async ($, on) => {
  const { files, runs, clock } = engine(on)
  await start($)
  files[`${USER}/soft/done-01.mp3`] = 'ID3'
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as never)
  await clock.advance(2_500)
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't2', reason: 'error' } as never)
  await clock.advance(100)
  expect(norm(runs[0]!.at(-1)!)).toBe(`${USER}/soft/done-01.mp3`)
  // error was not touched: the bundled file stays.
  expect(norm(runs[1]!.at(-1)!).endsWith('/presets/soft/error.wav')).toBe(true)
  expect(norm(runs[1]!.at(-1)!).includes('/.claude/')).toBe(false)
})

test('/alert new makes the folder for a preset of yours and says where', async ($, on) => {
  const { files } = engine(on)
  await start($)
  expect(await cmd($, 'new ../x')).toMatch(/Usage/)
  expect(await cmd($, 'new soft')).toMatch(/exists already/)
  const out = await cmd($, 'new pippo')
  expect(out).toContain(`${USER}/pippo`)
  const readme = Object.entries(files).find(([k]) => norm(k) === `${USER}/pippo/README.txt`)![1]
  for (const name of NAMES) expect(readme).toContain(name)
  expect(await cmd($, 'new pippo')).toMatch(/exists already/)
  expect(await cmd($, 'presets')).toMatch(/pippo/)
})

test('Claude plays a sound with its tool only from the list, only if allowed, and not in a burst', async ($, on) => {
  const { played, clock } = engine(on)
  await start($)
  const play = (sound: string) => call($, TOOL, { sound }).then(r => String(r.result))
  expect(await play('success')).toBe('Played success.')
  await clock.advance(100)
  expect(played()).toEqual(['soft/success'])
  expect(await play('warning')).toMatch(/too soon/)
  await clock.advance(2_500)
  expect(await play('../../x')).toMatch(/is not one of/)
  expect(await play('start')).toMatch(/is not one of/)
  expect(await cmd($, 'mute attention')).toMatch(/attention/)
  expect(await play('attention')).toBe('Not played: muted.')
  await clock.advance(2_500)
  expect(await cmd($, 'claude off')).toMatch(/may not/)
  expect(await play('warning')).toMatch(/switched off/)
  expect(played()).toEqual(['soft/success'])
})

test('the log tells what played and what did not', async ($, on) => {
  const { clock } = engine(on)
  await start($)
  await done($)
  await clock.advance(100)
  expect(await cmd($, 'play question')).toBe('Played question.')
  expect(await cmd($, 'log')).toMatch(/done \(turn\): ok:played[\s\S]*question \(by hand\): ok:played/)
  expect(await cmd($, 'wat')).toMatch(/\/alert on \| off/)
})

// VS Code and the SDK: $.config.list() holds no plugin rows.
test('with no config rows the options are read and /alert keeps its change', { options: { preset: 'retro' } }, async ($, on) => {
  const { config, clock, played } = engine(on)
  for (const key of Object.keys(config)) delete config[key]
  await start($)
  expect(await answer($, 'play done')).toBe('Played done.')
  expect(played().at(-1)).toBe('retro/done')
  await answer($, 'preset soft')
  await clock.advance(10)
  await answer($, 'play done')
  expect(played().at(-1)).toBe('soft/done')
})
