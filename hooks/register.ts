/**
 * warm-handoff: a Claude Code mod (function hooks).
 *
 * Leaves a session while its prompt cache is warm, when reading the whole
 * conversation is cheap. One request is forked off the conversation and its
 * answer saved as a handoff note; the conversation itself gets nothing added.
 * A note is written
 *   - a few minutes before an idle session's cache expires. Coming back to the
 *     cold session, the person chooses: a clean context that starts from the
 *     note, or the old one at its price;
 *   - when a session already compacted `compactions` times is due for another.
 *     That compaction is put off, the turn under way finishes, and the next
 *     message goes to a clean context;
 *   - on /warm-handoff.
 *
 * Note:    ~/.claude/handoffs/warm-<session id>.md, one per session, the latest.
 * Spend:   ~/.claude/state/warm-handoff/<session id>.jsonl, in the transcript's
 *          shape, so a tool that counts tokens from transcripts can read it too.
 * Trace:   ~/.claude/state/warm-handoff/trace.jsonl: when the timer was set, and
 *          why a note was or was not written.
 */
import type { EngineInterface as Engine, ModelForkResult, Register } from 'claude-code'
import { notePrompt, textFor } from './text'
import type { Text } from './text'

const MIN = 60_000
/** Under this much time left, a request may land on a cache already gone. */
const TOO_LATE_MS = 45_000
const FORK_TIMEOUT_MS = 5 * MIN
const RETRY_MS = 20_000
const TRACE_LINES = 500
/** Up to this share of the model's own window a due compaction is put off. */
const ROOM = 0.8
/** Prompts a person sent; everything else goes through untouched. */
const FROM_A_PERSON = new Set(['composer', 'bridge', 'sdk', 'unclassified'])

/** The note written after a conversation's latest turn. */
interface Mark {
  path: string
  writtenAt: number
  /** When the cache goes cold, as last known. */
  expiresAt: number
  tokens: number
  /** The session is full: the next message goes to a clean context without a question. */
  full: boolean
}

interface Run {
  enabled: boolean
  minTokens: number
  leadMs: number
  maxLimitPercent: number
  compactions: number
  skipFolders: string[]
  notify: boolean
  text: Text
  timer: { cancel: () => void } | null
  busy: boolean
  stay: boolean
  /** A compaction was put off: this session ends with the turn under way. */
  due: boolean
  /** Background commands and monitors not yet finished; clearing the context would leave their results without a reader. */
  background: Set<string>
  /** Something that wakes the session by itself was set up here. */
  wakes: boolean
  /** Counts turns, so a note finished after a new turn began is not taken for current. */
  turn: number
}

type Written = { path: string; says: string } | { path: null; says: string }

const markKey = (session: string) => `s:${session}`
const nextKey = (session: string) => `n:${session}`
const countKey = (session: string) => `c:${session}`

/** Takes finished background work off the list. A monitor also reports along the way, without a status. */
function finished(run: Run, text: string): void {
  for (const [note] of text.matchAll(/<task-notification>[\s\S]*?<\/task-notification>/g)) {
    const id = /<task-id>(\w+)/.exec(note)?.[1]
    if (id && note.includes('<status>')) run.background.delete(id)
  }
}

async function readMark($: Engine): Promise<Mark | null> {
  return ((await $.store.get(markKey(await $.session.id()))) as Mark | undefined) ?? null
}

/**
 * The bb cockpit shows neither a mod's question nor its lines, and a dropped prompt
 * turns the thread red. So there the context is cleared between messages, and the
 * next prompt carries the note into it.
 */
async function inBb($: Engine): Promise<boolean> {
  return Boolean(await $.env.get('BB_THREAD_ID'))
}

async function readCount($: Engine): Promise<number> {
  return ((await $.store.get(countKey(await $.session.id()))) as number | undefined) ?? 0
}

/** Why no automatic note is wanted here: the switch, the size, the limit, the folder. Null when one is. */
async function unwanted($: Engine, run: Run): Promise<string | null> {
  if (!run.enabled) return 'switched off'
  if (run.busy) return 'busy'
  const usage = await $.session.usage()
  const tokens = usage.context.tokens ?? 0
  if (tokens < run.minTokens) return `context ${tokens}`
  const window = usage.rateLimits.find((limit) => limit.kind === 'five_hour')
  if (window && window.percentUsed >= run.maxLimitPercent) return `limit ${window.percentUsed}%`
  const cwd = await $.session.cwd()
  return run.skipFolders.some((folder) => cwd === folder || cwd.startsWith(`${folder}/`)) ? 'skipped folder' : null
}

/** One line in the trace. A missed note leaves no other sign, so every silent way out says why. */
async function trace($: Engine, what: string): Promise<void> {
  try {
    const file = `${(await $.env.get('HOME')) ?? ''}/.claude/state/warm-handoff/trace.jsonl`
    const old = (await $.fs.exists(file)) ? ((await $.fs.read(file)) as string) : ''
    const row = JSON.stringify({ at: new Date(await $.clock.now()).toISOString(), session: await $.session.id(), what })
    await $.fs.write(file, `${old.split('\n').slice(-TRACE_LINES).join('\n')}${row}\n`)
  } catch {
    // The trace is an aid; the note matters more.
  }
}

/** Sets the timer for the idle note, from the engine's own expiry time. */
async function arm($: Engine, run: Run): Promise<void> {
  run.timer?.cancel()
  run.timer = null
  if (!run.enabled) return
  const cache = (await $.session.usage()).promptCache
  // A five-minute cache would mean a note in every short pause.
  if (!cache?.expiresAt || cache.ttl !== '1h') return trace($, `no timer: cache ${cache?.ttl ?? 'unknown'}, expires ${cache?.expiresAt ?? 'unknown'}`)
  const left = cache.expiresAt - (await $.clock.now())
  if (left < TOO_LATE_MS) return trace($, `no timer: ${Math.round(left / 1000)} s left`)
  const wait = Math.max(0, left - run.leadMs)
  run.timer = $.clock.after(wait, () => void due($, run).catch((error) => trace($, `failed: ${String(error)}`)))
  await trace($, `timer set for ${Math.round(wait / MIN)} min`)
}

/** The timer fired: write the note if it is still wanted, or wait again if the cache was read meanwhile. */
async function due($: Engine, run: Run): Promise<void> {
  run.timer = null
  const left = ((await $.session.usage()).promptCache?.expiresAt ?? 0) - (await $.clock.now())
  // The machine slept through the moment: the cache is gone, and a note now would cost what it is meant to save.
  if (left < TOO_LATE_MS) return trace($, `too late: ${Math.round(left / 1000)} s left`)
  if (left > run.leadMs + MIN / 2) return arm($, run)
  const why = await unwanted($, run)
  if (why) return trace($, `not wanted: ${why}`)
  if (await readMark($)) return trace($, 'a note is already there')
  const turn = run.turn
  let note = await write($, run, '', false)
  if (!note.path && run.enabled && run.turn === turn) {
    await trace($, `first try: ${note.says}`)
    await $.clock.sleep(RETRY_MS)
    if (run.turn !== turn) return
    if (((await $.session.usage()).promptCache?.expiresAt ?? 0) - (await $.clock.now()) > TOO_LATE_MS) note = await write($, run, '', false)
  }
  if (!note.path) {
    await trace($, note.says)
    if (run.turn === turn) $.ui.log(note.says)
    return
  }
  await trace($, 'note written')
  if (!(await inBb($))) return announce($, run, note.path)
  // bb stops an agent's process within minutes of an hour's silence, and a timer dies with it: move now or never.
  await park($, run, note.path)
}

/** bb: a clean context now; the next prompt, whoever sends it, starts from the note. */
async function park($: Engine, run: Run, path: string): Promise<void> {
  const agents = await $.agent.list().catch(() => [])
  const held = run.stay ? 'asked to stay'
    : run.background.size > 0 ? `background work ${[...run.background].join(', ')}`
    : run.wakes ? 'a schedule'
    : agents.some((agent) => agent.status === 'running' || agent.status === 'pending') ? 'subagents at work'
    : (await readMark($)) ? null : 'a new turn began'
  if (held) return trace($, `context kept: ${held}`)
  await $.command.run({ command: 'clear' })
  run.due = false
  await $.store.set(nextKey(await $.session.id()), path)
  await trace($, 'context cleared')
}

/** Says that an idle session got its note: a line in the conversation and, on a Mac, a system notification. */
async function announce($: Engine, run: Run, path: string): Promise<void> {
  const expiresAt = (await readMark($))?.expiresAt
  if (!expiresAt) return
  $.ui.log(run.text.idle(path, new Date(expiresAt).toTimeString().slice(0, 5)))
  if (!run.notify || !((await $.env.get('HOME')) ?? '').startsWith('/Users/')) return
  const folder = (await $.session.cwd()).split('/').pop() ?? ''
  const script = ['on run argv', 'display notification (item 1 of argv) with title (item 2 of argv)', 'end run']
  await $.process.run(['osascript', ...script.flatMap((line) => ['-e', line]), run.text.idleShort, `${run.text.header}: ${folder}`]).catch(() => null)
}

/** Whether a compaction that is due now should give way to a clean context. */
async function leaving($: Engine, run: Run): Promise<boolean> {
  if (run.stay || (await readCount($)) < run.compactions || (await unwanted($, run))) return false
  const { tokens, window } = (await $.session.usage()).context
  // The turn under way has to fit above the compaction window; where the model has no room for it, compact after all.
  return (tokens ?? 0) < ROOM * window
}

/** A turn ended in a session whose time is up: the note is written now, while the cache is warm. */
async function leaveWhenFull($: Engine, run: Run): Promise<void> {
  const count = await readCount($)
  // Past the allowed count, a compaction went ahead for want of room.
  if (run.stay || (!run.due && count <= run.compactions) || (await unwanted($, run))) return
  // A clean context would cut off subagents still at work; the turn that takes their results asks again.
  const agents = await $.agent.list().catch(() => [])
  if (agents.some((agent) => agent.status === 'running' || agent.status === 'pending')) return
  const turn = run.turn
  const note = await write($, run, '', true)
  if (!note.path || run.turn !== turn) return
  if (await inBb($)) return park($, run, note.path)
  $.ui.log(run.text.full(count))
}

/** One forked request, its answer saved as the note. */
async function write($: Engine, run: Run, focus: string, full: boolean): Promise<Written> {
  const none = (why: string): Written => ({ path: null, says: run.text.failed(why) })
  run.busy = true
  const turn = run.turn
  try {
    const session = await $.session.id()
    const before = await $.session.usage()
    const model = (await $.session.model()) ?? 'unknown'
    const started = await $.clock.now()
    const prompt = notePrompt(new Date(started).toString().slice(0, 33), focus)
    const reply: ModelForkResult | null | void = await Promise.race([$.model.fork({ prompt }), $.clock.sleep(FORK_TIMEOUT_MS)])
    if (!reply) return none('timeout')
    if (!reply.isAnswered) return none(reply.reason)
    const home = (await $.env.get('HOME')) ?? ''
    const at = await $.clock.now()
    await logSpend($, home, session, model, at, reply.usage)
    const { cache_read_input_tokens: read, cache_creation_input_tokens: wrote, output_tokens: out } = reply.usage
    if (wrote > read) {
      // The fork missed the cache, so the note cost what it is meant to save. Once is enough.
      run.enabled = false
      $.ui.log(run.text.missed)
    }
    if (!reply.text.trim()) return none('empty answer')
    if (run.turn !== turn || (await $.session.id()) !== session) return none('the conversation moved on')
    const path = `${home}/.claude/handoffs/warm-${session}.md`
    const cwd = await $.session.cwd()
    await $.fs.write(path, `<!-- session ${session}, ${new Date(at).toISOString()}, folder ${cwd}. Full transcript: claude --resume ${session} -->\n\n${reply.text.trim()}\n`)
    // The fork read the cache, which keeps it alive for another hour.
    const expiresAt = (await $.session.usage()).promptCache?.expiresAt ?? before.promptCache?.expiresAt ?? at
    const mark: Mark = { path, writtenAt: at, expiresAt, tokens: before.context.tokens ?? 0, full }
    if (run.turn === turn) await $.store.set(markKey(session), mark)
    return { path, says: run.text.written(path, read, wrote, out) }
  } finally {
    run.busy = false
  }
}

async function logSpend($: Engine, home: string, session: string, model: string, at: number, usage: object): Promise<void> {
  const file = `${home}/.claude/state/warm-handoff/${session}.jsonl`
  const old = (await $.fs.exists(file)) ? ((await $.fs.read(file)) as string) : ''
  const row = { type: 'assistant', timestamp: new Date(at).toISOString(), requestId: `warm-handoff-${session}-${at}`, message: { model, usage } }
  await $.fs.write(file, `${old}${JSON.stringify(row)}\n`)
}

/** What a cold send takes of the 5-hour limit, where limit-watch has measured it; empty elsewhere. */
async function shareOf($: Engine, run: Run, tokens: number): Promise<string> {
  try {
    const home = (await $.env.get('HOME')) ?? ''
    const rates = JSON.parse((await $.fs.read(`${home}/.claude/state/limit-watch/rates.json`)) as string)
    const model = ((await $.session.model()) ?? '').replace(/\[.*$/, '')
    const rate = rates.percent_per_mtok_cold_write[model]?.h5
    return typeof rate === 'number' ? run.text.share(((tokens / 1e6) * rate).toFixed(1)) : ''
  } catch {
    return ''
  }
}

/** A clean context in the same window, started from the note and the message that was about to be sent, if any. */
async function continueFresh($: Engine, run: Run, path: string, text: string): Promise<void> {
  try {
    await $.command.run({ command: 'clear' })
    // A dropped prompt goes back into the box, and it is about to be sent from here.
    const box = await $.prompt.read().catch(() => null)
    if (text && box && box.text.trim() === text.trim()) await $.prompt.fill({ text: '' }).catch(() => null)
    run.stay = false
    run.due = false
    await $.prompt.submit({ text: run.text.start(path, text), asUser: true })
  } catch (error) {
    $.ui.log(run.text.notOpened(String(error).slice(0, 120), path))
  }
}

export const register: Register = (on, options) => {
  const number = (key: string, fallback: number) => (typeof options[key] === 'number' ? (options[key] as number) : fallback)
  const run: Run = {
    enabled: options.enabled !== false,
    minTokens: number('minTokens', 50_000),
    leadMs: number('leadMinutes', 6) * MIN,
    maxLimitPercent: number('maxLimitPercent', 95),
    compactions: number('compactions', 2),
    skipFolders: String(options.skipFolders ?? '').split(',').map((f) => f.trim().replace(/\/+$/, '')).filter(Boolean),
    notify: options.notify !== false,
    text: textFor(String(options.language ?? 'en')),
    timer: null,
    busy: false,
    stay: false,
    due: false,
    background: new Set(),
    wakes: false,
    turn: 0,
  }

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({ name: 'warm-handoff', description: run.text.command, argumentHint: '[what the next session is for | stay]' })
    return result
  })

  on('command.run', { command: 'warm-handoff' }, async ($, e) => {
    const focus = (e.args ?? '').trim()
    if (focus === 'stay') {
      run.stay = true
      await $.store.delete(markKey(await $.session.id()))
      return { text: run.text.stay }
    }
    if (run.busy) return { text: run.text.busy }
    const note = await write($, run, focus, false)
    const { path } = note
    if (path) {
      const answer = (await inBb($))
        ? run.text.clean
        : await $.ui.ask(run.text.openNow, { header: run.text.header, options: [run.text.clean, run.text.remain] }).catch(() => null)
      if (answer === run.text.clean) $.clock.after(0, () => void continueFresh($, run, path, ''))
    }
    return { text: note.says }
  })

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      run.turn += 1
      run.timer?.cancel()
      run.timer = null
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (!e.agentId) {
      // The conversation has moved past any earlier note.
      await $.store.delete(markKey(await $.session.id()))
      await arm($, run)
      // Beside the turn's end, so the person is not kept waiting for the note.
      $.clock.after(0, () => void leaveWhenFull($, run).catch((error) => $.ui.log(`warm-handoff: ${String(error)}`)))
    }
    return result
  })

  on('session.compact', async ($, e, next) => {
    // `precompute` only prepares a summary; the compaction that uses it comes as its own event.
    const ahead = e.trigger === 'precompute'
    if (!e.agentId && (ahead || e.trigger === 'auto') && (await leaving($, run))) {
      if (!ahead) run.due = true
      return { skip: run.text.putOff }
    }
    const result = await next(e)
    if (!e.agentId && !ahead && result.messages) {
      const session = await $.session.id()
      await $.store.set(countKey(session), (await readCount($)) + 1)
    }
    return result
  })

  on('tool.call', { tool: ['Bash', 'Monitor', 'CronCreate', 'ScheduleWakeup'] }, async ($, e, next) => {
    const result = await next(e)
    if (e.tool === 'CronCreate' || e.tool === 'ScheduleWakeup') run.wakes = true
    // A slow command can also be moved to the background on its own.
    else {
      const { backgroundTaskId, taskId } = ((result as { result?: unknown }).result ?? {}) as { backgroundTaskId?: string; taskId?: string }
      const id = e.tool === 'Monitor' ? taskId : backgroundTaskId
      if (id) run.background.add(id)
    }
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'task-notification') finished(run, e.text)
    if (await inBb($)) {
      const key = nextKey(await $.session.id())
      const path = (await $.store.get(key)) as string | undefined
      if (!path || e.command || e.text.trimStart().startsWith('/')) return next(e)
      await $.store.delete(key)
      return next({ ...e, text: run.text.start(path, e.text) })
    }
    if (e.command || e.attachments?.length || e.text.trimStart().startsWith('/') || !FROM_A_PERSON.has(e.origin.kind)) return next(e)
    const mark = await readMark($)
    if (!mark || !(await $.fs.exists(mark.path))) return next(e)
    const { path } = mark
    if (!mark.full) {
      const expiresAt = (await $.session.usage()).promptCache?.expiresAt ?? mark.expiresAt
      if ((await $.clock.now()) < expiresAt) return next(e)
      const time = new Date(mark.writtenAt).toTimeString().slice(0, 5)
      const tokens = `${Math.round(mark.tokens / 1000)}k`
      const question = run.text.cold(tokens, await shareOf($, run, mark.tokens), time)
      const answer = await $.ui.ask(question, { header: run.text.header, options: [run.text.clean, run.text.here] }).catch(() => null)
      if (answer !== run.text.clean) return next(e)
    }
    $.clock.after(0, () => void continueFresh($, run, path, e.text))
    return { drop: run.text.moving }
  })
}
