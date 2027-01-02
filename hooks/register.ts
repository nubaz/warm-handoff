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
 * Background work outlives a clear and reports to the clean context, so in bb the
 * session moves while it runs. Outside bb, and while a schedule is due, the session
 * is kept, and its cache is kept warm for up to `keepWarmHours`.
 *
 * Note:    ~/.claude/handoffs/warm-<session id>.md, one per session, the latest. A
 *          session that began from a note, or runs in a bb thread that has one,
 *          brings that note up to date in its own; the older files stay as backups.
 * Journal: ~/.claude/handoffs/journal/<project>.md, an entry with every note; only added to.
 * Threads: ~/.claude/state/warm-handoff/threads/<bb thread>, the path of its latest note.
 * Chats:   ~/.claude/handoffs/chats/<bb thread>.md, its earlier histories (bb/fat_chats.py).
 * Spend:   ~/.claude/state/warm-handoff/<session id>.jsonl, in the transcript's
 *          shape, so a tool that counts tokens from transcripts can read it too.
 * Trace:   ~/.claude/state/warm-handoff/trace.jsonl: when the timer was set, and
 *          why a note was or was not written.
 */
import type { EngineInterface as Engine, ModelForkResult, Register } from 'claude-code'
import { KEEP_WARM, notePrompt, splitJournal, textFor } from './text'
import type { Text } from './text'

const MIN = 60_000
/** Under this much time left, a request may land on a cache already gone. */
const TOO_LATE_MS = 45_000
const FORK_TIMEOUT_MS = 5 * MIN
const RETRY_MS = 20_000
/** A message typed while the note was being written is delivered first and calls the clear off. */
const SETTLE_MS = 300
const MARK = '♻️'
/** A read keeps the one-hour cache for another hour. */
const CACHE_MS = 60 * MIN
/** The companion mod's command: a mod does not hear a command it runs itself. */
const NOTICE = 'handoff-notice'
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
  /** What the option says; `enabled` also goes off when a request misses the cache. */
  wanted: boolean
  minTokens: number
  leadMs: number
  maxLimitPercent: number
  compactions: number
  /** A due compaction is put off only below this size. */
  maxTokens: number
  skipFolders: string[]
  /** Folders whose sessions get a note at any size. */
  anySizeFolders: string[]
  notify: boolean
  markTitle: boolean
  text: Text
  timer: { cancel: () => void } | null
  busy: boolean
  stay: boolean
  /** A compaction was put off: this session ends with the turn under way. */
  due: boolean
  /** Background commands and monitors not yet finished, with their descriptions. They outlive a clear, and their results come to the new context. */
  background: Map<string, string>
  /** Schedules that wake the session by themselves, and until when a one-time wakeup is due. */
  crons: number
  wakeUntil: number
  /** How long after the last turn the cache is kept warm for work still running. */
  keepWarmMs: number
  /** When the last turn ended, and until when a forked request has kept the cache since. */
  endedAt: number
  warmUntil: number
  /** A turn is under way. */
  inTurn: boolean
  /** The context is being cleared; a prompt that comes meanwhile waits for it. */
  parking: Promise<void> | null
  waiting: number
  /** Counts turns, so a note finished after a new turn began is not taken for current. */
  turn: number
}

type Written = { path: string; says: string; spent: string } | { path: null; says: string }

const markKey = (session: string) => `s:${session}`
const nextKey = (session: string) => `n:${session}`
const countKey = (session: string) => `c:${session}`
const baseKey = (session: string) => `b:${session}`
const toldKey = (session: string) => `p:${session}`
/** A first message that hands a note over, as the mod's own lines word it. */
const HANDED = /^\s*(?:Read|Прочитай)(?: all of)? (\/\S+\/handoffs\/warm-[\w-]+\.md)/
const notePath = (home: string, session: string) => `${home}/.claude/handoffs/warm-${session}.md`
const threadFile = (home: string, thread: string) => `${home}/.claude/state/warm-handoff/threads/${thread}`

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
  const cwd = await $.session.cwd()
  if (tokens < run.minTokens && !inside(cwd, run.anySizeFolders)) return `context ${tokens}`
  const window = usage.rateLimits.find((limit) => limit.kind === 'five_hour')
  if (window && window.percentUsed >= run.maxLimitPercent) return `limit ${window.percentUsed}%`
  return inside(cwd, run.skipFolders) ? 'skipped folder' : null
}

const inside = (cwd: string, folders: string[]) => folders.some((folder) => cwd === folder || cwd.startsWith(`${folder}/`))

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

/** When the cache goes cold: the engine's own time, or later when a forked request has read it since. */
async function coldAt($: Engine, run: Run): Promise<number> {
  return Math.max((await $.session.usage()).promptCache?.expiresAt ?? 0, run.warmUntil)
}

/** A schedule wakes the session it was set in, so it holds the context. Background work does not: a clear leaves it running. */
async function scheduled($: Engine, run: Run): Promise<string | null> {
  return run.crons > 0 || (await $.clock.now()) < run.wakeUntil ? 'a schedule' : null
}

/** Work that will wake this session by itself. Null when there is none. */
async function working($: Engine, run: Run): Promise<string | null> {
  if (run.background.size > 0) return `background work ${[...run.background.keys()].join(', ')}`
  const plan = await scheduled($, run)
  if (plan) return plan
  const agents = await $.agent.list().catch(() => [])
  return agents.some((agent) => agent.status === 'running' || agent.status === 'pending') ? 'subagents at work' : null
}

/** In bb the thread moves by itself, also while work runs. Elsewhere only a person can move it, so there the cache is kept for the result. */
const holding = async ($: Engine, run: Run) => ((await inBb($)) ? scheduled($, run) : working($, run))

/** Told to the clean context, so that it knows whose result will come. */
const running = (run: Run) => [...run.background].map(([id, what]) => (what ? `${id} (${what})` : id))

/** Sets the timer for the idle note, from the engine's own expiry time. */
async function arm($: Engine, run: Run): Promise<void> {
  run.timer?.cancel()
  run.timer = null
  if (!run.enabled) return
  const cache = (await $.session.usage()).promptCache
  // A five-minute cache would mean a note in every short pause.
  if (!cache?.expiresAt || cache.ttl !== '1h') return trace($, `no timer: cache ${cache?.ttl ?? 'unknown'}, expires ${cache?.expiresAt ?? 'unknown'}`)
  const left = (await coldAt($, run)) - (await $.clock.now())
  if (left < TOO_LATE_MS) return trace($, `no timer: ${Math.round(left / 1000)} s left`)
  const wait = Math.max(0, left - run.leadMs)
  run.timer = $.clock.after(wait, () => void due($, run).catch((error) => trace($, `failed: ${String(error)}`)))
  await trace($, `timer set for ${Math.round(wait / MIN)} min`)
}

/** The timer fired: write the note if it is still wanted, or wait again if the cache was read meanwhile. */
async function due($: Engine, run: Run): Promise<void> {
  run.timer = null
  const left = (await coldAt($, run)) - (await $.clock.now())
  // The machine slept through the moment: the cache is gone, and a note now would cost what it is meant to save.
  if (left < TOO_LATE_MS) return trace($, `too late: ${Math.round(left / 1000)} s left`)
  if (left > run.leadMs + MIN / 2) return arm($, run)
  const why = (await unwanted($, run)) ?? ((await oneErrand($, run)) ? 'a child thread with one task' : null)
  if (why) return trace($, `not wanted: ${why}`)
  const turn = run.turn
  const old = await readMark($)
  if (old) {
    if (!run.stay && (await holding($, run))) return keepWarm($, run, turn)
    await trace($, 'a note is already there')
    if ((await inBb($)) && !run.stay) await park($, run, old.path, 'idle', turn)
    return
  }
  let note = await write($, run, '', false)
  if (!note.path && run.enabled && run.turn === turn) {
    await trace($, `first try: ${note.says}`)
    await $.clock.sleep(RETRY_MS)
    if (run.turn !== turn) return
    if ((await coldAt($, run)) - (await $.clock.now()) > TOO_LATE_MS) note = await write($, run, '', false)
  }
  if (!note.path) {
    await trace($, note.says)
    if (run.turn === turn) $.ui.log(note.says)
    return
  }
  await trace($, 'note written')
  const work = run.stay ? null : await holding($, run)
  if (work) {
    // The note stays as a safety net; its request has just kept the cache for another hour.
    await trace($, `context kept: ${work}`)
    if (run.turn === turn) rearm($, run)
    return
  }
  if (!(await inBb($))) return announce($, run, note.path)
  // bb stops an agent's process within minutes of an hour's silence, and a timer dies with it: move now or never.
  await park($, run, note.path, 'idle', turn, note.spent)
}

function rearm($: Engine, run: Run): void {
  run.timer?.cancel()
  run.timer = $.clock.after(CACHE_MS - run.leadMs, () => void due($, run).catch((error) => trace($, `failed: ${String(error)}`)))
}

/** The session waits for its own work and will be needed again: one short forked request reads the cache and keeps it. */
async function keepWarm($: Engine, run: Run, turn: number): Promise<void> {
  if ((await $.clock.now()) - run.endedAt > run.keepWarmMs) return trace($, 'cache left to go cold: the work takes too long')
  run.busy = true
  try {
    const session = await $.session.id()
    const reply: ModelForkResult | null | void = await Promise.race([$.model.fork({ prompt: KEEP_WARM }), $.clock.sleep(MIN)])
    if (!reply || !reply.isAnswered) return await trace($, `cache not kept: ${reply ? reply.reason : 'timeout'}`)
    const at = await $.clock.now()
    await logSpend($, (await $.env.get('HOME')) ?? '', session, (await $.session.model()) ?? 'unknown', at, reply.usage)
    if (run.turn !== turn || (await $.session.id()) !== session) return
    if (reply.usage.cache_creation_input_tokens > reply.usage.cache_read_input_tokens) {
      run.enabled = false
      return await trace($, 'cache missed; automatic work is off for this session')
    }
    run.warmUntil = at + CACHE_MS
    await trace($, 'cache kept warm')
    if (run.turn === turn) rearm($, run)
  } finally {
    run.busy = false
  }
}

/**
 * bb: a clean context now, in the same thread. After an idle hour or on the command it
 * waits, and the next prompt, whoever sends it, starts from the note. A full session was
 * in the middle of its work, so there the work goes on by itself.
 */
async function park($: Engine, run: Run, path: string, why: 'idle' | 'asked' | 'full', turn: number, spent = ''): Promise<void> {
  let done = () => {}
  run.parking = new Promise((resolve) => (done = resolve))
  try {
    // A finished turn in a child thread wakes its parent, so only a thread of its own says that it was parked.
    const quiet = why !== 'idle' || (await isChild($))
    const held = run.stay ? 'asked to stay' : await scheduled($, run)
    if (held) return await trace($, `context kept: ${held}`)
    if (run.inTurn || run.waiting > 0 || run.turn !== turn) return await trace($, 'context kept: a new turn began')
    await $.command.run({ command: 'clear' })
    fresh(run)
    const now = run.turn
    if (why !== 'full') await $.store.set(nextKey(await $.session.id()), path)
    await trace($, why === 'full' ? 'context cleared, going on' : 'context cleared')
    if (why === 'full') {
      // Sent first, then waiting prompts may go: they join the work that has the note.
      const sent = $.prompt.submit({ text: run.text.goOn(path, running(run)), asUser: true })
      done()
      await sent
    } else if (!quiet && run.waiting === 0 && !run.inTurn && run.turn === now) {
      await $.command.run({ command: NOTICE, args: run.text.parked(path, true, spent) })
    }
    // Last and beside the rest: nobody waits for a title.
    void markTitle($, run)
  } finally {
    done()
    run.parking = null
  }
}

/** Nothing measured in the old context holds in the new one. */
function fresh(run: Run): void {
  run.timer?.cancel()
  run.timer = null
  run.due = false
  run.warmUntil = 0
  run.endedAt = 0
  run.crons = 0
  run.wakeUntil = 0
  run.enabled = run.wanted
  run.turn += 1
}

async function isChild($: Engine): Promise<boolean> {
  // Unknown counts as a child: a missing line costs less than waking a parent.
  const thread = await bbThread($)
  return !thread || Boolean(thread.parentThreadId)
}

/**
 * A child thread in bb that was told one thing and did it: its parent has the answer, and hardly anyone comes back.
 * Of 165 notes written for such threads two were used. A folder in `anySizeFolders` still gets its note.
 */
async function oneErrand($: Engine, run: Run): Promise<boolean> {
  const id = await $.env.get('BB_THREAD_ID')
  if (!id || inside(await $.session.cwd(), run.anySizeFolders)) return false
  const told = (await $.store.get(toldKey(await $.session.id()))) as number | undefined
  // Not counted means not known. A thread that moved to a clean context before has had more than one message.
  if (told !== 1 || (await $.fs.exists(threadFile((await $.env.get('HOME')) ?? '', id)))) return false
  return Boolean((await bbThread($))?.parentThreadId)
}

async function bbThread($: Engine): Promise<{ id: string; title?: string | null; parentThreadId?: string | null; projectId?: string | null } | null> {
  try {
    const id = (await $.env.get('BB_THREAD_ID')) ?? ''
    const { stdout } = await $.process.run(['bb', 'thread', 'show', id, '--json'])
    const shown = JSON.parse(stdout) as { title?: string | null; parentThreadId?: string | null; projectId?: string | null; thread?: { title?: string | null; parentThreadId?: string | null; projectId?: string | null } }
    return { ...(shown.thread ?? shown), id }
  } catch {
    return null
  }
}

/** The sidebar shows only a thread's title, so the title says that this thread was handed off. */
async function markTitle($: Engine, run: Run): Promise<void> {
  if (!run.markTitle) return
  const thread = await bbThread($)
  if (!thread?.title || thread.title.startsWith(MARK)) return
  await $.process.run(['bb', 'thread', 'update', thread.id, '--title', `${MARK} ${thread.title}`]).catch(() => null)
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
  // The turn under way has to fit above the compaction window. Where the model has no room for it, or where one long turn
  // or a schedule holds the session back while it grows, compact after all: every step reads the whole context.
  if ((tokens ?? 0) < Math.min(run.maxTokens, ROOM * window)) return true
  await trace($, `compacted after all: context ${tokens}`)
  return false
}

/** A turn ended in a session whose time is up: the note is written now, while the cache is warm. */
async function leaveWhenFull($: Engine, run: Run): Promise<void> {
  if (run.inTurn) return
  const count = await readCount($)
  // Past the allowed count, a compaction went ahead for want of room.
  if (run.stay || (!run.due && count <= run.compactions)) return
  const held = (await unwanted($, run)) ?? (await scheduled($, run))
  if (held) return trace($, `full, but kept: ${held}`)
  const turn = run.turn
  const note = await write($, run, '', true)
  if (!note.path) return trace($, `full, but kept: ${note.says}`)
  if (run.turn !== turn) return trace($, 'full, but kept: a new turn began')
  if (await inBb($)) return park($, run, note.path, 'full', turn)
  $.ui.log(run.text.full(count))
}

/** The note this session's own one brings up to date: its earlier one, the one it began from, or the bb thread's latest. */
async function earlierNote($: Engine, home: string, session: string): Promise<{ path: string; text: string } | null> {
  const thread = await $.env.get('BB_THREAD_ID')
  const last = thread ? threadFile(home, thread) : ''
  const paths = [
    notePath(home, session),
    (await $.store.get(baseKey(session))) as string | undefined,
    last && (await $.fs.exists(last)) ? ((await $.fs.read(last)) as string).trim() : '',
  ]
  for (const path of paths) {
    if (!path || !(await $.fs.exists(path))) continue
    const text = ((await $.fs.read(path)) as string).replace(/^<!--[\s\S]*?-->\s*/, '').trim()
    if (text) return { path, text }
  }
  return null
}

const slugOf = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'other'

/** The journal of the bb project, elsewhere of the folder, and how this conversation is called in it. */
async function journalOf($: Engine, home: string, cwd: string): Promise<{ file: string; from: string }> {
  // The whole path: two folders may share their last name.
  let name = cwd
  let from = cwd
  const thread = (await $.env.get('BB_THREAD_ID')) ? await bbThread($) : null
  if (thread) {
    from = `${thread.title ?? 'thread'} (${thread.id})`
    try {
      const { stdout } = await $.process.run(['bb', 'project', 'list', '--include-personal', '--json'])
      const listed = JSON.parse(stdout) as { id: string; name: string }[] | { projects: { id: string; name: string }[] }
      const projects = Array.isArray(listed) ? listed : listed.projects
      const own = projects.find((project) => project.id === thread.projectId)
      if (own) name = projects.some((project) => project !== own && slugOf(project.name) === slugOf(own.name)) ? `${own.name} ${own.id}` : own.name
    } catch {
      // The folder's name will do.
    }
  }
  return { file: `${home}/.claude/handoffs/journal/${slugOf(name)}.md`, from }
}

/** Appended by the shell in one write: sessions of one project may finish at the same moment. */
async function addToJournal($: Engine, file: string, entry: string): Promise<void> {
  const script = 'umask 077; mkdir -p "$(dirname "$1")" && printf "%s\\n" "$2" >> "$1"'
  const { exitCode, stderr } = await $.process.run(['sh', '-c', script, 'sh', file, entry])
  if (exitCode !== 0) throw new Error(stderr.slice(0, 200))
}

/** One forked request, its answer saved as the note. */
async function write($: Engine, run: Run, focus: string, full: boolean): Promise<Written> {
  const none = (why: string): Written => ({ path: null, says: run.text.failed(why) })
  if (run.busy) return { path: null, says: run.text.busy }
  run.busy = true
  const turn = run.turn
  try {
    const session = await $.session.id()
    const before = await $.session.usage()
    const model = (await $.session.model()) ?? 'unknown'
    const started = await $.clock.now()
    const home = (await $.env.get('HOME')) ?? ''
    // Without the earlier note there is still a note to write.
    const earlier = await earlierNote($, home, session).catch(() => null)
    const prompt = notePrompt(new Date(started).toString().slice(0, 33), focus, earlier?.text)
    const reply: ModelForkResult | null | void = await Promise.race([$.model.fork({ prompt }), $.clock.sleep(FORK_TIMEOUT_MS)])
    if (!reply) return none('timeout')
    if (!reply.isAnswered) return none(reply.reason)
    const at = await $.clock.now()
    await logSpend($, home, session, model, at, reply.usage)
    const { cache_read_input_tokens: read, cache_creation_input_tokens: wrote, output_tokens: out } = reply.usage
    if (run.turn !== turn || (await $.session.id()) !== session) return none('the conversation moved on')
    if (wrote > read) {
      // The fork missed the cache, so the note cost what it is meant to save. Once is enough.
      run.enabled = false
      $.ui.log(run.text.missed)
    }
    else run.warmUntil = at + CACHE_MS
    if (!reply.text.trim()) return none('empty answer')
    if (run.turn !== turn || (await $.session.id()) !== session) return none('the conversation moved on')
    const path = notePath(home, session)
    const cwd = await $.session.cwd()
    const { note, entry } = splitJournal(reply.text)
    if (!note) return none('empty answer')
    const journal = await journalOf($, home, cwd)
    const thread = await $.env.get('BB_THREAD_ID')
    // Written by bb/fat_chats.py: what was said in this thread before its history moved to the archive.
    const chapters = `${home}/.claude/handoffs/chats/${thread}.md`
    const moved = thread && (await $.fs.exists(chapters)) ? `. Earlier chats of this thread, when what was discussed and where it is: ${chapters}` : ''
    await $.fs.write(path, `<!-- session ${session}, ${new Date(at).toISOString()}, folder ${cwd}. Full transcript: claude --resume ${session}${earlier && earlier.path !== path ? `. Brings up to date: ${earlier.path}` : ''}. Whole history of the project, newest last: ${journal.file}${moved} -->\n\n${note}\n`)
    const when = new Date(at).toISOString().slice(0, 16).replace('T', ' ')
    if (entry) await addToJournal($, journal.file, `\n## ${when} UTC · ${journal.from} · session ${session}\n\n${entry}\n\nNote: ${path}`).catch((error) => trace($, `journal: ${String(error)}`))
    else await trace($, 'journal: the answer held no entry')
    if (thread) await $.fs.write(threadFile(home, thread), `${path}\n`).catch(() => null)
    // The fork read the cache, which keeps it alive for another hour.
    const expiresAt = (await coldAt($, run)) || before.promptCache?.expiresAt || at
    const mark: Mark = { path, writtenAt: at, expiresAt, tokens: before.context.tokens ?? 0, full }
    if (run.turn === turn) await $.store.set(markKey(session), mark)
    const spent = await spentOn($, run, reply.usage)
    return { path, says: `${run.text.written(path, read, wrote, out)}${spent && `\n${spent}`}`, spent }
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

/** What a million tokens of each kind take of the limit that binds on this plan, in percent. */
interface Rates {
  window: 'h5' | 'd7'
  clean_start?: number | null
  percent_per_mtok: Record<string, { in: number; cw5m: number; cw1h: number; cr: number; out: number }>
}

/** Measured by limit-watch. Null where it does not run, and then no line names a share. */
async function ratesOf($: Engine): Promise<{ rates: Rates; mine: Rates['percent_per_mtok'][string] } | null> {
  try {
    const home = (await $.env.get('HOME')) ?? ''
    const rates = JSON.parse((await $.fs.read(`${home}/.claude/state/limit-watch/percent.json`)) as string) as Rates
    const mine = rates.percent_per_mtok[((await $.session.model()) ?? '').replace(/\[.*$/, '')]
    return mine ? { rates, mine } : null
  } catch {
    return null
  }
}

/** What a cold send takes of the limit. */
async function shareOf($: Engine, run: Run, tokens: number): Promise<string> {
  const known = await ratesOf($)
  return known ? run.text.share((tokens / 1e6) * known.mine.cw1h, known.rates.window === 'd7', known.rates.clean_start ?? null) : ''
}

/** What the note just written took of the limit, beside the cold send it saves. */
async function spentOn($: Engine, run: Run, usage: ModelForkResult['usage']): Promise<string> {
  const known = await ratesOf($)
  if (!known) return ''
  const { cache_read_input_tokens: read, cache_creation_input_tokens: wrote, input_tokens: fresh, output_tokens: out } = usage
  const { mine, rates } = known
  const note = (read * mine.cr + wrote * mine.cw1h + fresh * mine.in + out * mine.out) / 1e6
  return run.text.spent(note, ((read + wrote + fresh) / 1e6) * mine.cw1h, rates.window === 'd7')
}

/** A clean context in the same window, started from the note and the message that was about to be sent, if any. */
async function continueFresh($: Engine, run: Run, path: string, text: string): Promise<void> {
  try {
    await $.command.run({ command: 'clear' })
    // A dropped prompt goes back into the box, and it is about to be sent from here.
    const box = await $.prompt.read().catch(() => null)
    if (text && box && box.text.trim() === text.trim()) await $.prompt.fill({ text: '' }).catch(() => null)
    fresh(run)
    run.stay = false
    await $.store.set(baseKey(await $.session.id()), path)
    await $.prompt.submit({ text: run.text.start(path, text), asUser: true })
  } catch (error) {
    $.ui.log(run.text.notOpened(String(error).slice(0, 120), path))
  }
}

export const register: Register = (on, options) => {
  const number = (key: string, fallback: number) => (typeof options[key] === 'number' ? (options[key] as number) : fallback)
  const folders = (key: string) => String(options[key] ?? '').split(',').map((f) => f.trim().replace(/\/+$/, '')).filter(Boolean)
  const run: Run = {
    enabled: options.enabled !== false,
    wanted: options.enabled !== false,
    minTokens: number('minTokens', 50_000),
    leadMs: number('leadMinutes', 6) * MIN,
    maxLimitPercent: number('maxLimitPercent', 95),
    compactions: number('compactions', 2),
    maxTokens: number('maxTokens', 440_000),
    skipFolders: folders('skipFolders'),
    anySizeFolders: folders('anySizeFolders'),
    notify: options.notify !== false,
    markTitle: options.markTitle !== false,
    text: textFor(String(options.language ?? 'en')),
    timer: null,
    busy: false,
    stay: false,
    due: false,
    background: new Map(),
    crons: 0,
    wakeUntil: 0,
    keepWarmMs: number('keepWarmHours', 6) * 60 * MIN,
    endedAt: 0,
    warmUntil: 0,
    inTurn: false,
    parking: null,
    waiting: 0,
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
    if (path && (await inBb($))) {
      if (await scheduled($, run)) return { text: run.text.kept(path) }
      run.stay = false
      // Set before the reply is out, so that a quick next prompt waits for the clean context.
      const parked = new Promise<void>((resolve) => {
        const turn = run.turn
        $.clock.after(SETTLE_MS, () => void park($, run, path, 'asked', turn).then(resolve, (error) => trace($, `failed: ${String(error)}`).then(resolve)))
      })
      run.parking = parked
      void parked.then(() => run.parking === parked && (run.parking = null))
      return { text: run.text.parked(path, false, note.spent) }
    }
    if (path) {
      const answer = await $.ui.ask(run.text.openNow, { header: run.text.header, options: [run.text.clean, run.text.remain] }).catch(() => null)
      if (answer === run.text.clean) $.clock.after(0, () => void continueFresh($, run, path, ''))
    }
    return { text: note.says }
  })

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      run.turn += 1
      run.inTurn = true
      run.timer?.cancel()
      run.timer = null
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (!e.agentId) {
      run.inTurn = false
      // The conversation has moved past any earlier note.
      await $.store.delete(markKey(await $.session.id()))
      run.endedAt = await $.clock.now()
      run.warmUntil = 0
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

  on('tool.call', { tool: ['Bash', 'Monitor', 'TaskStop', 'CronCreate', 'CronDelete', 'ScheduleWakeup'] }, async ($, e, next) => {
    const result = await next(e)
    // What a subagent starts reports to the subagent.
    if (e.agentId) return result
    if (e.tool === 'CronCreate') run.crons += 1
    else if (e.tool === 'CronDelete') run.crons = Math.max(0, run.crons - 1)
    else if (e.tool === 'ScheduleWakeup') {
      const { stop, delaySeconds } = e as { stop?: boolean; delaySeconds?: number }
      run.wakeUntil = stop ? 0 : (await $.clock.now()) + (delaySeconds ?? 3600) * 1000 + MIN
    }
    // Stopped work never reports back, so nothing else would take it off the list.
    else if (e.tool === 'TaskStop') {
      const { task_id: id } = e as { task_id?: string }
      if (id && !(result as { isError?: boolean }).isError) run.background.delete(id)
    }
    // A slow command can also be moved to the background on its own.
    else {
      const { backgroundTaskId, taskId } = ((result as { result?: unknown }).result ?? {}) as { backgroundTaskId?: string; taskId?: string }
      const id = e.tool === 'Monitor' ? taskId : backgroundTaskId
      if (id) run.background.set(id, String((e as { description?: string }).description ?? '').slice(0, 100))
    }
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'task-notification') finished(run, e.text)
    const handed = run.turn === 0 ? HANDED.exec(e.text)?.[1] : undefined
    if (handed) await $.store.set(baseKey(await $.session.id()), handed)
    if (e.origin.kind !== 'task-notification') {
      const key = toldKey(await $.session.id())
      // A conversation that is long before its first counted message had others before it.
      const before = ((await $.store.get(key)) as number | undefined) ?? (((await $.session.usage()).context.tokens ?? 0) >= run.minTokens ? 1 : 0)
      await $.store.set(key, before + 1)
    }
    // Counted from the first moment, so that a clear is not decided while this message is on its way.
    run.waiting += 1
    let prompt: typeof e | null = null
    try {
      if (await inBb($)) {
        prompt = e
        // Before the clear, the person's message wins: it goes to the old context, still warm. After it, the note
        // is a moment away. Never wait without an end: the clear itself may be queued behind this prompt.
        if (run.parking) await Promise.race([run.parking, $.clock.sleep(3000)])
        const key = nextKey(await $.session.id())
        const path = (await $.store.get(key)) as string | undefined
        if (path && !e.command && !e.text.trimStart().startsWith('/')) {
          await $.store.delete(key)
          prompt = { ...e, text: e.origin.kind === 'task-notification' ? run.text.woke(path, e.text) : run.text.start(path, e.text) }
        }
      }
    } finally {
      run.waiting -= 1
    }
    if (prompt) return next(prompt)
    if (e.command || e.attachments?.length || e.text.trimStart().startsWith('/') || !FROM_A_PERSON.has(e.origin.kind)) return next(e)
    const mark = await readMark($)
    if (!mark || !(await $.fs.exists(mark.path))) return next(e)
    const { path } = mark
    if (!mark.full) {
      const expiresAt = Math.max(await coldAt($, run), mark.expiresAt)
      if ((await $.clock.now()) < expiresAt || (await working($, run))) return next(e)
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
