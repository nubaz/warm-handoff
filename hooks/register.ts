/**
 * warm-handoff: a Claude Code mod (function hooks).
 *
 * A session left alone for an hour loses its prompt cache, and the next message
 * pays to write the whole conversation into it again. A few minutes before that,
 * while the conversation still reads at the cached price, this mod forks one
 * request off it and saves the answer as a handoff note. The conversation
 * itself gets nothing added. Coming back to the cold session, the person
 * chooses: a clean context that starts from the note, or the old one at its price.
 *
 * Note:    ~/.claude/handoffs/warm-<session id>.md, one per session, the latest.
 * Spend:   ~/.claude/state/warm-handoff/<session id>.jsonl, in the transcript's
 *          shape, so a tool that counts tokens from transcripts can read it too.
 */
import type { EngineInterface as Engine, ModelForkResult, Register } from 'claude-code'

const MIN = 60_000
/** Under this much time left, a request may land on a cache already gone. */
const TOO_LATE_MS = 45_000
const CONTINUE = 'Чистый контекст по передаче'
const HERE = 'Отправить сюда'
/** Prompts a person sent; everything else goes through without a question. */
const FROM_A_PERSON = new Set(['composer', 'bridge', 'sdk', 'unclassified'])

export const NOTE_PROMPT = `The person has stepped away and this conversation's cache is about to expire. Do not continue the task and do not call tools. Answer with one Markdown document and nothing else: a handoff note from which a fresh session, seeing none of this conversation, can go on.

Write it in the language the person uses here. Sections, leaving out any that would be empty:
1. Goal: what the person wants and why, with their standing requirements in their own words.
2. State: what is done and verified, what is done but unverified, what is running or waiting.
3. Decisions: each one with its reason, and what was tried and rejected.
4. Files and places: full paths, branches, commands and ids a successor needs, with a few words on each.
5. Open: what is unfinished, and any question the person has not answered yet, quoted.
6. Next step: the one thing to do first.
7. Traps: what cost time here and would again.

Point to files, commits and documents instead of retelling them. Leave out keys, passwords and personal data. State only what this conversation shows. Keep it under 900 words.`

/** What is kept about one conversation, here and in the store. */
interface Mark {
  /** The note, when one was written after the latest turn. */
  path: string | null
  writtenAt: number
  /** When the cache goes cold, as last known. */
  expiresAt: number
  tokens: number
}

interface Run {
  enabled: boolean
  minTokens: number
  leadMs: number
  maxLimitPercent: number
  skipFolders: string[]
  timer: { cancel: () => void } | null
  busy: boolean
  /** Counts turns, so a note finished after a new turn began is not taken for current. */
  turn: number
}

const keyOf = (session: string) => `s:${session}`

async function readMark($: Engine, session: string): Promise<Mark | null> {
  return ((await $.store.get(keyOf(session))) as Mark | undefined) ?? null
}

/** Sets the timer for the note, from the engine's own expiry time. */
async function arm($: Engine, run: Run): Promise<void> {
  run.timer?.cancel()
  run.timer = null
  if (!run.enabled) return
  const usage = await $.session.usage()
  const cache = usage.promptCache
  // A five-minute cache would mean a note in every short pause.
  if (!cache?.expiresAt || cache.ttl !== '1h') return
  const left = cache.expiresAt - (await $.clock.now())
  if (left < TOO_LATE_MS) return
  run.timer = $.clock.after(Math.max(0, left - run.leadMs), () => void due($, run).catch((error) => $.ui.log(`warm-handoff: ${String(error)}`)))
}

/** The timer fired: write the note if it is still wanted, or wait again if the cache was read meanwhile. */
async function due($: Engine, run: Run): Promise<void> {
  run.timer = null
  if (run.busy) return
  const usage = await $.session.usage()
  const now = await $.clock.now()
  const left = (usage.promptCache?.expiresAt ?? 0) - now
  // The machine slept through the moment: the cache is gone, and a note now would cost what it is meant to save.
  if (left < TOO_LATE_MS) return
  if (left > run.leadMs + MIN / 2) return arm($, run)
  if ((usage.context.tokens ?? 0) < run.minTokens) return
  const window = usage.rateLimits.find((limit) => limit.kind === 'five_hour')
  if (window && window.percentUsed >= run.maxLimitPercent) return
  const cwd = await $.session.cwd()
  if (run.skipFolders.some((folder) => cwd === folder || cwd.startsWith(`${folder}/`))) return
  const mark = await readMark($, await $.session.id())
  if (mark?.path) return
  await write($, run)
}

/** One forked request, its answer saved as the note. Says what happened. */
async function write($: Engine, run: Run): Promise<string> {
  run.busy = true
  const turn = run.turn
  try {
    const session = await $.session.id()
    const before = await $.session.usage()
    const model = (await $.session.model()) ?? 'unknown'
    const reply: ModelForkResult | null = await $.model.fork({ prompt: NOTE_PROMPT })
    if (!reply?.isAnswered) return `no note: ${reply?.reason ?? 'no answer'}`
    const home = (await $.env.get('HOME')) ?? ''
    const at = await $.clock.now()
    await logSpend($, home, session, model, at, reply.usage)
    const { cache_read_input_tokens: read, cache_creation_input_tokens: wrote, output_tokens: out } = reply.usage
    const spent = `read ${read} cached tokens, wrote ${wrote}, answered ${out}`
    if (wrote > read) {
      // The fork missed the cache, so the note cost what it is meant to save. Once is enough.
      run.enabled = false
      $.ui.log(`warm-handoff: the note missed the cache (${spent}); automatic notes are off until this session restarts`)
    }
    if (!reply.text.trim()) return `no note: empty answer (${spent})`
    if (run.turn !== turn || (await $.session.id()) !== session) return `note dropped: the conversation moved on (${spent})`
    const path = `${home}/.claude/handoffs/warm-${session}.md`
    const cwd = await $.session.cwd()
    await $.fs.write(path, `<!-- session ${session}, ${new Date(at).toISOString()}, folder ${cwd}. Full transcript: claude --resume ${session} -->\n\n${reply.text.trim()}\n`)
    // The fork read the cache, which keeps it alive for another hour.
    const after = await $.session.usage()
    const expiresAt = after.promptCache?.expiresAt ?? before.promptCache?.expiresAt ?? at
    const mark: Mark = { path, writtenAt: at, expiresAt, tokens: before.context.tokens ?? 0 }
    if (run.turn === turn) await $.store.set(keyOf(session), mark)
    return `${path} (${spent})`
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

/** A clean context in the same window, with the note and the message that was about to be sent. */
async function continueFresh($: Engine, path: string, text: string): Promise<void> {
  try {
    await $.command.run({ command: 'clear' })
    // A dropped prompt goes back into the box, and it is about to be sent from here.
    const box = await $.prompt.read().catch(() => null)
    if (box && box.text.trim() === text.trim()) await $.prompt.fill({ text: '' }).catch(() => null)
    await $.prompt.submit({ text: `Прочитай ${path}: это передача из прошлой сессии, продолжай по ней. Старый разговор открывай, только если не хватает конкретной детали.\n\nМоё сообщение:\n${text}`, asUser: true })
  } catch (error) {
    $.ui.toast(`Чистый контекст не открылся: ${String(error).slice(0, 80)}. Передача: ${path}`)
  }
}

export const register: Register = (on, options) => {
  const number = (key: string, fallback: number) => (typeof options[key] === 'number' ? (options[key] as number) : fallback)
  const run: Run = {
    enabled: options.enabled !== false,
    minTokens: number('minTokens', 50_000),
    leadMs: number('leadMinutes', 6) * MIN,
    maxLimitPercent: number('maxLimitPercent', 95),
    skipFolders: String(options.skipFolders ?? '').split(',').map((f) => f.trim().replace(/\/+$/, '')).filter(Boolean),
    timer: null,
    busy: false,
    turn: 0,
  }

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({ name: 'warm-handoff', description: 'Записать передачу сессии сейчас, пока кэш тёплый' })
    return result
  })

  on('command.run', { command: 'warm-handoff' }, async ($) => ({ text: run.busy ? 'Передача уже пишется.' : await write($, run) }))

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
      await $.store.delete(keyOf(await $.session.id()))
      await arm($, run)
    }
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.attachments?.length || e.text.trimStart().startsWith('/') || !FROM_A_PERSON.has(e.origin.kind)) return next(e)
    const mark = await readMark($, await $.session.id())
    if (!mark?.path) return next(e)
    const now = await $.clock.now()
    const expiresAt = (await $.session.usage()).promptCache?.expiresAt ?? mark.expiresAt
    if (now < expiresAt || !(await $.fs.exists(mark.path))) return next(e)
    const time = new Date(mark.writtenAt).toTimeString().slice(0, 5)
    const answer = await $.ui
      .ask(`Кэш остыл: ответ в этой сессии заново запишет около ${Math.round(mark.tokens / 1000)} тыс. токенов. Есть передача от ${time}. Где продолжить?`, { header: 'Передача', options: [CONTINUE, HERE] })
      .catch(() => null)
    if (answer !== CONTINUE) return next(e)
    const { path } = mark
    $.clock.after(0, () => void continueFresh($, path, e.text))
    return { drop: 'Продолжаю в чистом контексте по передаче.' }
  })
}
