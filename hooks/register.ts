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
 */
import type { EngineInterface as Engine, ModelForkResult, Register } from 'claude-code'
import { notePrompt, textFor } from './text'
import type { Text } from './text'

const MIN = 60_000
/** Under this much time left, a request may land on a cache already gone. */
const TOO_LATE_MS = 45_000
const FORK_TIMEOUT_MS = 5 * MIN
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
  text: Text
  timer: { cancel: () => void } | null
  busy: boolean
  stay: boolean
  /** A compaction was put off: this session ends with the turn under way. */
  due: boolean
  /** Counts turns, so a note finished after a new turn began is not taken for current. */
  turn: number
}

type Written = { path: string; says: string } | { path: null; says: string }

const markKey = (session: string) => `s:${session}`
const countKey = (session: string) => `c:${session}`

async function readMark($: Engine): Promise<Mark | null> {
  return ((await $.store.get(markKey(await $.session.id()))) as Mark | undefined) ?? null
}

async function readCount($: Engine): Promise<number> {
  return ((await $.store.get(countKey(await $.session.id()))) as number | undefined) ?? 0
}

/** Whether automatic notes are wanted here at all: the switch, the folder, the limit, the size. */
async function wanted($: Engine, run: Run): Promise<boolean> {
  if (!run.enabled || run.busy) return false
  const usage = await $.session.usage()
  if ((usage.context.tokens ?? 0) < run.minTokens) return false
  const window = usage.rateLimits.find((limit) => limit.kind === 'five_hour')
  if (window && window.percentUsed >= run.maxLimitPercent) return false
  const cwd = await $.session.cwd()
  return !run.skipFolders.some((folder) => cwd === folder || cwd.startsWith(`${folder}/`))
}

/** Sets the timer for the idle note, from the engine's own expiry time. */
async function arm($: Engine, run: Run): Promise<void> {
  run.timer?.cancel()
  run.timer = null
  if (!run.enabled) return
  const cache = (await $.session.usage()).promptCache
  // A five-minute cache would mean a note in every short pause.
  if (!cache?.expiresAt || cache.ttl !== '1h') return
  const left = cache.expiresAt - (await $.clock.now())
  if (left < TOO_LATE_MS) return
  run.timer = $.clock.after(Math.max(0, left - run.leadMs), () => void due($, run).catch((error) => $.ui.log(`warm-handoff: ${String(error)}`)))
}

/** The timer fired: write the note if it is still wanted, or wait again if the cache was read meanwhile. */
async function due($: Engine, run: Run): Promise<void> {
  run.timer = null
  const left = ((await $.session.usage()).promptCache?.expiresAt ?? 0) - (await $.clock.now())
  // The machine slept through the moment: the cache is gone, and a note now would cost what it is meant to save.
  if (left < TOO_LATE_MS) return
  if (left > run.leadMs + MIN / 2) return arm($, run)
  if (!(await wanted($, run)) || (await readMark($))) return
  await write($, run, '', false)
}

/** Whether a compaction that is due now should give way to a clean context. */
async function leaving($: Engine, run: Run): Promise<boolean> {
  if (run.stay || (await readCount($)) < run.compactions || !(await wanted($, run))) return false
  const { tokens, window } = (await $.session.usage()).context
  // The turn under way has to fit above the compaction window; where the model has no room for it, compact after all.
  return (tokens ?? 0) < ROOM * window
}

/** A turn ended in a session whose time is up: the note is written now, while the cache is warm. */
async function leaveWhenFull($: Engine, run: Run): Promise<void> {
  const count = await readCount($)
  // Past the allowed count, a compaction went ahead for want of room.
  if (run.stay || (!run.due && count <= run.compactions) || !(await wanted($, run))) return
  // A clean context would cut off subagents still at work; the turn that takes their results asks again.
  const agents = await $.agent.list().catch(() => [])
  if (agents.some((agent) => agent.status === 'running' || agent.status === 'pending')) return
  const turn = run.turn
  const note = await write($, run, '', true)
  if (note.path && run.turn === turn) $.ui.log(run.text.full(count))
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
    text: textFor(String(options.language ?? 'en')),
    timer: null,
    busy: false,
    stay: false,
    due: false,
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
      const answer = await $.ui.ask(run.text.openNow, { header: run.text.header, options: [run.text.clean, run.text.remain] }).catch(() => null)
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

  on('prompt.submit', async ($, e, next) => {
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
