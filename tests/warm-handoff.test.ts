import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const MIN = 60_000
const NOTE = '/h/.claude/handoffs/warm-s1.md'

function world(on: On, opts: { title?: string; projects?: { id: string; name: string }[]; reply?: string; tokens?: number; ttl?: '5m' | '1h'; used?: number; answer?: string; cwd?: string; miss?: boolean; home?: string; bb?: boolean; parent?: string; agents?: string[]; failures?: number } = {}) {
  const clock = mock.clock(on, { now: 1_000_000 })
  const files = new Map<string, string>()
  const submitted: string[] = []
  const commands: string[] = []
  const questions: string[] = []
  const args: string[] = []
  const w = { clock, files, submitted, commands, args, questions, box: '', tokens: opts.tokens ?? 200_000, agents: opts.agents ?? [], logs: [] as string[], gate: null as Promise<void> | null, processes: [] as string[][], prompts: [] as string[], forks: 0, expiresAt: 0 }
  mock.store(on, {})
  on('fs.exists', ($, e) => ({ value: files.has(e.path) }))
  on('fs.read', ($, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', ($, e) => {
    files.set(e.path, String(e.text))
    return { value: undefined }
  })
  on('env.get', async ($, e) => {
    const gate = w.gate
    w.gate = null
    await gate
    return { value: e.name === 'BB_THREAD_ID' ? (opts.bb ? 'thr_1' : undefined) : (opts.home ?? '/h') }
  })
  on('process.run', ($, e) => {
    w.processes.push(e.argv as string[])
    return { value: { exitCode: 0, stdout: JSON.stringify({ title: opts.title ?? 'Plan', parentThreadId: opts.parent ?? null, projectId: 'p1', projects: opts.projects ?? [{ id: 'p1', name: 'HOD bot' }] }), stderr: '' } } as never
  })
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: opts.cwd ?? '/w' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: w.tokens, window: 1_000_000 },
      rateLimits: [{ kind: 'five_hour', percentUsed: opts.used ?? 10 }],
      promptCache: { isWarm: true, ttl: opts.ttl ?? '1h', expiresAt: w.expiresAt },
    },
  }))
  on('ui.log', ($, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  on('agent.list', () => ({ value: w.agents.map((status) => ({ status })) as never }))
  on('session.compact', ($, e) => ({ messages: e.messages }))
  on('model.fork', ($, e) => {
    w.prompts.push(e.prompt)
    w.forks += 1
    if (w.forks <= (opts.failures ?? 0)) return { value: { isAnswered: false, reason: 'overloaded' } } as never
    w.expiresAt = clock.now() + 60 * MIN
    return { value: { isAnswered: true, text: opts.reply ?? '# Goal\nShip it', usage: { input_tokens: 5, output_tokens: 900, cache_read_input_tokens: opts.miss ? 0 : 200_000, cache_creation_input_tokens: opts.miss ? 200_000 : 600 } } }
  })
  // `$.ui.ask` is a call of the question tool.
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const question = e.questions[0]!.question
    questions.push(question)
    return { result: { questions: e.questions, answers: { [question]: opts.answer ?? 'Clean context from the note' } } } as never
  })
  on('command.run', ($, e) => {
    commands.push(e.command)
    args.push(e.args ?? '')
    return {}
  })
  on('prompt.read', () => ({ value: { text: w.box, cursor: 0 } }) as never)
  on('prompt.fill', ($, e) => {
    w.box = e.text
    return { isFilled: true }
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  return w
}

let n = 0
async function turn($: any, w: { clock: { now: () => number }; expiresAt: number }) {
  const turnId = `t${++n}`
  await $.turn.start({ turnId, text: 'go' })
  w.expiresAt = w.clock.now() + 60 * MIN
  await $.turn.complete({ turnId, answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' })
}
const type = ($: any, text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })

test('one note is written shortly before the cache expires', async ($, on) => {
  const w = world(on)
  await turn($, w)
  await w.clock.advance(53 * MIN)
  expect(w.forks).toBe(0)
  await w.clock.advance(2 * MIN)
  expect(w.forks).toBe(1)
  expect(w.files.get(NOTE)).toContain('Ship it')
  expect(JSON.parse(w.files.get('/h/.claude/state/warm-handoff/s1.jsonl') ?? '').message.usage.output_tokens).toBe(900)
  await w.clock.advance(300 * MIN)
  expect(w.forks).toBe(1)
})

test('the idle note is announced, with a system notification only on a Mac', async ($, on) => {
  const w = world(on, { home: '/Users/k', cwd: '/w/site' })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.logs.at(-1)).toContain('/Users/k/.claude/handoffs/warm-s1.md')
  expect(w.processes.length).toBe(1)
  expect(w.processes[0]?.[0]).toBe('osascript')
  expect(w.processes[0]?.at(-1)).toContain('site')
})

test('a failed note is tried once more', async ($, on) => {
  const w = world(on, { failures: 1 })
  await turn($, w)
  await w.clock.advance(54 * MIN)
  await w.clock.advance(MIN)
  expect(w.forks).toBe(2)
  expect(w.files.has(NOTE)).toBe(true)
})

test('a note that fails twice is reported, and the trace says why', async ($, on) => {
  const w = world(on, { failures: 9 })
  await turn($, w)
  await w.clock.advance(54 * MIN)
  await w.clock.advance(MIN)
  expect(w.forks).toBe(2)
  expect(w.logs.some((line) => line.includes('overloaded'))).toBe(true)
  expect(w.files.get('/h/.claude/state/warm-handoff/trace.jsonl')).toContain('overloaded')
})

test('a note that is not wanted leaves its reason in the trace', async ($, on) => {
  const w = world(on, { tokens: 20_000 })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.files.get('/h/.claude/state/warm-handoff/trace.jsonl')).toContain('context 20000')
})

test('elsewhere the note is announced in the conversation alone', async ($, on) => {
  const w = world(on)
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.logs.at(-1)).toContain(NOTE)
  expect(w.processes.length).toBe(0)
})

test('in bb the context is cleared with the note, before bb stops the process, and the next prompt carries the note', async ($, on) => {
  const w = world(on, { bb: true })
  await turn($, w)
  await w.clock.advance(50 * MIN)
  expect(w.commands).toEqual([])
  await w.clock.advance(5 * MIN)
  expect(w.forks).toBe(1)
  expect(w.commands).toEqual(['clear', 'handoff-notice'])
  expect(w.submitted).toEqual([])
  await w.clock.advance(120 * MIN)
  expect(w.commands).toEqual(['clear', 'handoff-notice'])
  await type($, 'what is left?')
  expect(w.submitted.at(-1)).toContain(NOTE)
  expect(w.submitted.at(-1)).toContain('what is left?')
  await type($, 'and then?')
  expect(w.submitted.at(-1)).toBe('and then?')
  expect(w.questions.length).toBe(0)
})

test('a child thread in bb is parked without a word, so its parent is not woken', async ($, on) => {
  const w = world(on, { bb: true, parent: 'thr_p' })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.commands).toEqual(['clear'])
  expect(w.submitted).toEqual([])
})

test('a child thread in bb that was told one thing gets no note, a second message brings it back', async ($, on) => {
  const w = world(on, { bb: true, parent: 'thr_p' })
  w.tokens = 0
  await type($, 'do this')
  w.tokens = 200_000
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.forks).toBe(0)
  expect(w.files.get('/h/.claude/state/warm-handoff/trace.jsonl')).toContain('a child thread with one task')
  await type($, 'and this')
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.forks).toBe(1)
})

test('a result of background work is not a second message to a child thread', async ($, on) => {
  const w = world(on, { bb: true, parent: 'thr_p' })
  w.tokens = 0
  await type($, 'do this')
  w.tokens = 200_000
  await $.prompt.submit({ text: '<task-notification><task-id>b1</task-id><status>completed</status></task-notification>', wait: false, origin: { kind: 'task-notification' } } as never)
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.forks).toBe(0)
})

test('a thread of its own in bb gets its note after one message', async ($, on) => {
  const w = world(on, { bb: true })
  w.tokens = 0
  await type($, 'do this')
  w.tokens = 200_000
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.forks).toBe(1)
})

test('a child thread that was handed off before gets its next note', async ($, on) => {
  const w = world(on, { bb: true, parent: 'thr_p' })
  w.files.set('/h/.claude/state/warm-handoff/threads/thr_1', '/h/.claude/handoffs/warm-s0.md\n')
  w.tokens = 0
  await type($, 'do this')
  w.tokens = 200_000
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.forks).toBe(1)
})

test('a child thread already long before its first counted message gets its note', async ($, on) => {
  const w = world(on, { bb: true, parent: 'thr_p' })
  await type($, 'and this')
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.forks).toBe(1)
})

test('in bb the title of a handed off thread is marked, once, for a child thread too', async ($, on) => {
  const w = world(on, { bb: true, parent: 'thr_0' })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.processes.at(-1)).toEqual(['bb', 'thread', 'update', 'thr_1', '--title', '♻️ Plan'])
})

test('in bb a marked title is left alone', async ($, on) => {
  const w = world(on, { bb: true, title: '♻️ Plan' })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.commands).toEqual(['clear', 'handoff-notice'])
  expect(w.processes.filter((argv) => argv[2] === 'update')).toEqual([])
})

test('in bb an idle thread moves although a command runs, and its result comes with the note', async ($, on) => {
  const w = world(on, { bb: true })
  on('tool.call', { tool: 'Bash' }, () => ({ result: { backgroundTaskId: 'b1' } }) as never)
  await $.tool.call({ tool: 'Bash', command: 'sleep 9999', description: 'Wait for the gate', run_in_background: true } as never)
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.commands).toEqual(['clear', 'handoff-notice'])
  await $.prompt.submit({ text: '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } } as never)
  const sent = w.submitted.at(-1)!
  expect(sent).toContain(NOTE)
  expect(sent).toContain('<task-id>b1</task-id>')
  expect(sent).toContain('not the person')
  expect(sent).not.toContain('My message')
})

test('in bb a full session moves although work runs, and says what is still running', async ($, on) => {
  const w = world(on, { bb: true, tokens: 390_000, agents: ['running'] })
  on('tool.call', { tool: 'Bash' }, () => ({ result: { backgroundTaskId: 'b1' } }) as never)
  await $.tool.call({ tool: 'Bash', command: 'sleep 9999', description: 'Wait for the gate', run_in_background: true } as never)
  for (let i = 0; i < 3; i++) await compact($)
  await turn($, w)
  await settle(w)
  expect(w.commands).toEqual(['clear'])
  expect(w.submitted[0]).toContain('b1 (Wait for the gate)')
})

test('outside bb a background command keeps the cache warm, for six hours', async ($, on) => {
  const w = world(on)
  on('tool.call', { tool: 'Bash' }, () => ({ result: { backgroundTaskId: 'b1' } }) as never)
  await $.tool.call({ tool: 'Bash', command: 'sleep 9999', run_in_background: true } as never)
  await turn($, w)
  for (let i = 0; i < 12; i++) await w.clock.advance(20 * MIN)
  expect(w.commands).toEqual([])
  expect(w.forks).toBe(4)
  expect(w.prompts.filter((prompt) => prompt.includes('single word')).length).toBe(3)
  const trace = () => w.files.get('/h/.claude/state/warm-handoff/trace.jsonl')
  expect(trace()).toContain('context kept: background work b1')
  expect(trace()).toContain('cache kept warm')
  for (let i = 0; i < 24; i++) await w.clock.advance(20 * MIN)
  expect(w.forks).toBe(6)
  expect(trace()).toContain('left to go cold')
  await $.prompt.submit({ text: '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } } as never)
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.commands).toEqual([])
  expect(w.logs.at(-1)).toContain(NOTE)
})

test('background work that was stopped no longer keeps the cache', async ($, on) => {
  const w = world(on)
  on('tool.call', { tool: 'Bash' }, () => ({ result: { backgroundTaskId: 'b1' } }) as never)
  on('tool.call', { tool: 'TaskStop' }, () => ({ result: { message: 'Successfully stopped task: b1' } }) as never)
  await $.tool.call({ tool: 'Bash', command: 'sleep 9999' } as never)
  await $.tool.call({ tool: 'TaskStop', task_id: 'b1' } as never)
  await turn($, w)
  await w.clock.advance(300 * MIN)
  expect(w.forks).toBe(1)
  expect(w.logs.at(-1)).toContain(NOTE)
})

test('in bb a note asked for while a schedule is due leaves the timer sane', async ($, on) => {
  const w = world(on, { bb: true })
  on('tool.call', { tool: 'CronCreate' }, () => ({ result: {} }) as never)
  await $.tool.call({ tool: 'CronCreate' } as never)
  await turn($, w)
  await w.clock.advance(20 * MIN)
  const old = w.expiresAt - 20 * MIN
  await $.command.run({ command: 'warm-handoff', args: '' })
  w.expiresAt = old // the engine does not count a forked request
  await w.clock.advance(35 * MIN)
  expect(w.commands).toEqual([])
  expect(w.forks).toBe(1)
  await w.clock.advance(20 * MIN)
  expect(w.forks).toBe(2)
})

test('in bb a prompt sent right after the command is not lost: it stays in the old context, uncleared', async ($, on) => {
  const w = world(on, { bb: true })
  await turn($, w)
  await $.command.run({ command: 'warm-handoff', args: '' })
  const sent = type($, 'at once')
  await w.clock.advance(5000)
  await sent
  expect(w.commands).toEqual([])
  expect(w.submitted).toEqual(['at once'])
})

test('in bb a prompt still on its way when the idle note is done keeps the old context', async ($, on) => {
  const w = world(on, { bb: true })
  await turn($, w)
  await w.clock.advance(50 * MIN)
  let open = () => {}
  w.gate = new Promise<void>((resolve) => (open = resolve))
  const sent = type($, 'just in time')
  await w.clock.advance(5 * MIN)
  expect(w.forks).toBe(1)
  open()
  await sent
  expect(w.commands).toEqual([])
  expect(w.submitted).toEqual(['just in time'])
})

test('in bb a one-time wakeup holds the context only until it is due', async ($, on) => {
  const w = world(on, { bb: true })
  on('tool.call', { tool: 'ScheduleWakeup' }, () => ({ result: {} }) as never)
  await $.tool.call({ tool: 'ScheduleWakeup', delaySeconds: 600 } as never)
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.commands).toEqual(['clear', 'handoff-notice'])
})

test('in bb "stay" keeps the context and sends nothing more', async ($, on) => {
  const w = world(on, { bb: true })
  await $.command.run({ command: 'warm-handoff', args: 'stay' })
  await turn($, w)
  for (let i = 0; i < 12; i++) await w.clock.advance(20 * MIN)
  expect(w.commands).toEqual([])
  expect(w.forks).toBe(1)
})

test('in bb the third compaction gives way to a cleared context, and the work goes on by itself', async ($, on) => {
  const w = world(on, { bb: true, tokens: 390_000 })
  for (let i = 0; i < 3; i++) await compact($)
  await turn($, w)
  await settle(w)
  expect(w.commands).toEqual(['clear'])
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0]).toContain(NOTE)
  expect(w.submitted[0]).toContain('gives no new approval')
})

test('in bb the command clears the context and starts nothing', async ($, on) => {
  const w = world(on, { bb: true })
  await turn($, w)
  const reply = await $.command.run({ command: 'warm-handoff', args: 'later' })
  await w.clock.advance(1000)
  expect(JSON.stringify(reply)).toContain(NOTE)
  expect(w.questions.length).toBe(0)
  expect(w.commands).toEqual(['clear'])
  expect(w.submitted).toEqual([])
  await type($, 'go')
  expect(w.submitted.at(-1)).toContain(NOTE)
})

test('a new turn puts it off', async ($, on) => {
  const w = world(on)
  await turn($, w)
  await w.clock.advance(50 * MIN)
  await turn($, w)
  await w.clock.advance(50 * MIN)
  expect(w.forks).toBe(0)
  await w.clock.advance(5 * MIN)
  expect(w.forks).toBe(1)
})

test('a small context gets no note', async ($, on) => {
  const w = world(on, { tokens: 20_000 })
  await turn($, w)
  await w.clock.advance(100 * MIN)
  expect(w.forks).toBe(0)
})
test('a five-minute cache gets no note', async ($, on) => {
  const w = world(on, { ttl: '5m' })
  await turn($, w)
  await w.clock.advance(100 * MIN)
  expect(w.forks).toBe(0)
})
test('a nearly full five-hour limit gets no note', async ($, on) => {
  const w = world(on, { used: 96 })
  await turn($, w)
  await w.clock.advance(100 * MIN)
  expect(w.forks).toBe(0)
})
test('a note that missed the cache is the last automatic one', async ($, on) => {
  const w = world(on, { miss: true })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.forks).toBe(1)
  await turn($, w)
  await w.clock.advance(100 * MIN)
  expect(w.forks).toBe(1)
})
test('a skipped folder gets no note', { options: { skipFolders: '/w/' } }, async ($, on) => {
  const w = world(on, { cwd: '/w/sub' })
  await turn($, w)
  await w.clock.advance(100 * MIN)
  expect(w.forks).toBe(0)
})

test('a small session gets a note only in a folder named for it', { options: { anySizeFolders: '/w/chats/' } }, async ($, on) => {
  const w = world(on, { cwd: '/w/chats', tokens: 27_000, bb: true })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  await w.clock.settle()
  expect(w.forks).toBe(1)
  expect(w.commands).toEqual(['clear', 'handoff-notice'])
})
test('a small session elsewhere gets no note', { options: { anySizeFolders: '/w/chats/' } }, async ($, on) => {
  const w = world(on, { cwd: '/w/chats-old', tokens: 27_000 })
  await turn($, w)
  await w.clock.advance(100 * MIN)
  expect(w.forks).toBe(0)
})
test('a cold return opens a clean context from the note, with the message', async ($, on) => {
  const w = world(on)
  await turn($, w)
  await w.clock.advance(60 * MIN)
  // Still warm: the note's own read extended the cache.
  await type($, 'warm message')
  expect(w.questions.length).toBe(0)
  await w.clock.advance(120 * MIN)
  const r = await type($, 'what is left?')
  w.box = 'what is left?'
  expect(r.drop).toContain('clean context')
  await w.clock.settle()
  expect(w.commands).toEqual(['clear'])
  expect(w.box).toBe('')
  expect(w.submitted.at(-1)).toContain(NOTE)
  expect(w.submitted.at(-1)).toContain('what is left?')
})

test('the person can stay in the old session', async ($, on) => {
  const w = world(on, { answer: 'Send here' })
  await turn($, w)
  await w.clock.advance(240 * MIN)
  await type($, 'stay')
  expect(w.questions.length).toBe(1)
  expect(w.submitted).toEqual(['stay'])
  expect(w.commands).toEqual([])
})

test('a note older than the latest turn is not offered', async ($, on) => {
  const w = world(on)
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.forks).toBe(1)
  await turn($, w)
  // The machine sleeps through the next note.
  w.expiresAt = 0
  await w.clock.advance(300 * MIN)
  await type($, 'hello')
  expect(w.questions.length).toBe(0)
})

const compact = ($: any, trigger = 'auto') => $.session.compact({ trigger, messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
async function settle(w: { clock: { settle: () => Promise<void> } }) {
  await w.clock.settle()
}

test('the third compaction is put off: a note after the turn, then a clean context', async ($, on) => {
  const w = world(on, { tokens: 390_000 })
  expect((await compact($)).messages?.length).toBe(1)
  expect((await compact($, 'precompute')).messages?.length).toBe(1)
  expect((await compact($, 'manual')).messages?.length).toBe(1)
  await turn($, w)
  await settle(w)
  expect(w.forks).toBe(0)
  expect((await compact($, 'precompute')).skip).toContain('clean context')
  await turn($, w)
  await settle(w)
  expect(w.forks).toBe(0)
  expect((await compact($)).skip).toContain('clean context')
  await turn($, w)
  await settle(w)
  expect(w.forks).toBe(1)
  expect(w.logs.at(-1)).toContain('2 compactions')
  const r = await type($, 'next thing')
  expect(r.drop).toContain('clean context')
  expect(w.questions.length).toBe(0)
  await settle(w)
  expect(w.commands).toEqual(['clear'])
  expect(w.submitted.at(-1)).toContain('next thing')
})

test('without room above the window the third compaction goes ahead, and the session still ends', async ($, on) => {
  const w = world(on, { tokens: 850_000 })
  for (let i = 0; i < 3; i++) expect((await compact($)).messages?.length).toBe(1)
  w.tokens = 60_000
  await turn($, w)
  await settle(w)
  expect(w.forks).toBe(1)
})

test('a session held back by a schedule is compacted at the largest size instead of growing on', async ($, on) => {
  const w = world(on, { tokens: 370_000 })
  on('tool.call', { tool: 'CronCreate' }, () => ({ result: {} }) as never)
  on('tool.call', { tool: 'CronDelete' }, () => ({ result: {} }) as never)
  await $.tool.call({ tool: 'CronCreate' } as never)
  for (let i = 0; i < 2; i++) await compact($)
  expect((await compact($)).skip).toContain('clean context')
  await turn($, w)
  await settle(w)
  expect(w.forks).toBe(0)
  expect(w.files.get('/h/.claude/state/warm-handoff/trace.jsonl')).toContain('full, but kept: a schedule')
  w.tokens = 440_000
  expect((await compact($)).messages?.length).toBe(1)
  expect(w.files.get('/h/.claude/state/warm-handoff/trace.jsonl')).toContain('compacted after all: context 440000')
  // The work is done: now the session moves.
  w.tokens = 60_000
  await $.tool.call({ tool: 'CronDelete' } as never)
  await turn($, w)
  await settle(w)
  expect(w.forks).toBe(1)
})

test('/compact typed by the person always runs', async ($, on) => {
  world(on, { tokens: 390_000 })
  for (let i = 0; i < 4; i++) expect((await compact($, 'manual')).messages?.length).toBe(1)
})

test('"stay" calls the move off', async ($, on) => {
  const w = world(on, { tokens: 390_000 })
  for (let i = 0; i < 3; i++) await compact($)
  expect((await $.command.run({ command: 'warm-handoff', args: 'stay' })).text).toContain('stays')
  expect((await compact($)).messages?.length).toBe(1)
  await turn($, w)
  await settle(w)
  expect(w.forks).toBe(0)
})

test('the command passes on what the next session is for, and opens it', async ($, on) => {
  const w = world(on)
  await turn($, w)
  const r = await $.command.run({ command: 'warm-handoff', args: 'finish the README' })
  expect(w.prompts[0]).toContain('"finish the README"')
  expect(r.text).toContain(NOTE)
  await settle(w)
  expect(w.commands).toEqual(['clear'])
  expect(w.submitted.at(-1)).toContain('Go on from its next step')
})

const percent = (window: string) =>
  JSON.stringify({ window, clean_start: 0.0043, percent_per_mtok: { 'claude-opus-5-5': { in: 0.125, cw5m: 0.156, cw1h: 0.25, cr: 0.00625, out: 0.625 } } })
const PERCENT = '/h/.claude/state/limit-watch/percent.json'

test('the cold question gives the share of the limit when it was measured', { options: { language: 'ru' } }, async ($, on) => {
  const w = world(on, { answer: 'Отправить сюда' })
  w.files.set(PERCENT, percent('d7'))
  await turn($, w)
  await w.clock.advance(240 * MIN)
  await type($, 'ещё здесь')
  expect(w.questions[0]).toContain('% недельного лимита (чистый старт: около 0,004%)')
  expect(w.submitted).toEqual(['ещё здесь'])
})

test('a plan with a 5-hour limit has its share named', async ($, on) => {
  const w = world(on, { answer: 'Send here' })
  w.files.set(PERCENT, percent('h5'))
  await turn($, w)
  await w.clock.advance(240 * MIN)
  await type($, 'still here')
  expect(w.questions[0]).toContain('% of the 5-hour limit')
})

test('a thread parked after an idle hour says what its note took', { options: { language: 'ru' } }, async ($, on) => {
  const w = world(on, { bb: true })
  w.files.set(PERCENT, percent('d7'))
  await turn($, w)
  await w.clock.advance(55 * MIN)
  // 200,000 read, 600 written, 5 fresh and 900 answered, against 200,605 written cold.
  expect(w.args.at(-1)).toContain('Передача взяла 0,002% недельного лимита. Продолжение в остывшем разговоре взяло бы около 0,050%.')
})

test('the next note in a bb thread brings the last one up to date', async ($, on) => {
  const w = world(on, { bb: true })
  w.files.set('/h/.claude/state/warm-handoff/threads/thr_1', '/h/.claude/handoffs/warm-s0.md\n')
  w.files.set('/h/.claude/handoffs/warm-s0.md', '<!-- session s0 -->\n\n# Handoff: old\nNever sell on Friday')
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.prompts[0]).toContain('<earlier-note>\n# Handoff: old\nNever sell on Friday\n</earlier-note>')
  expect(w.files.get(NOTE)).toContain('Brings up to date: /h/.claude/handoffs/warm-s0.md')
  expect(w.files.get('/h/.claude/handoffs/warm-s0.md')).toContain('Never sell on Friday')
  expect(w.files.get('/h/.claude/state/warm-handoff/threads/thr_1')).toBe(`${NOTE}\n`)
})

test('the note names the earlier chats of a thread whose history was moved', async ($, on) => {
  const w = world(on, { bb: true })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.files.get(NOTE)).not.toContain('Earlier chats')
  w.files.set('/h/.claude/handoffs/chats/thr_1.md', '# Earlier chats')
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.files.get(NOTE)).toContain('where it is: /h/.claude/handoffs/chats/thr_1.md -->')
})

test('a session handed a note by its first message brings that one up to date', async ($, on) => {
  const w = world(on)
  w.files.set('/x/handoffs/warm-s0.md', 'the old one')
  await type($, 'Прочитай /x/handoffs/warm-s0.md и продолжай работу')
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.prompts[0]).toContain('<earlier-note>\nthe old one\n')
})

test('a note only mentioned later is not taken for the earlier one', async ($, on) => {
  const w = world(on)
  w.files.set('/x/handoffs/warm-s0.md', 'the old one')
  await turn($, w)
  await type($, 'Прочитай /x/handoffs/warm-s0.md, что там не так?')
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.prompts[0]).not.toContain('<earlier-note>')
})

test('a second note in one session builds on the first', async ($, on) => {
  const w = world(on)
  await turn($, w)
  await w.clock.advance(55 * MIN)
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.prompts[0]).not.toContain('<earlier-note>')
  expect(w.prompts[1]).toContain('<earlier-note>\n# Goal\nShip it\n')
})

const REPLY = '# Goal\nShip it\n\n<journal>\n### Shipped 1.2\nTwo faults mended.\n</journal>'
const appended = (w: { processes: string[][] }) => w.processes.filter((argv) => argv[0] === 'sh')

test('the journal entry goes to the journal of the bb project, not into the note', async ($, on) => {
  const w = world(on, { bb: true, title: 'Bot', reply: REPLY })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.files.get(NOTE)).toContain('Ship it')
  expect(w.files.get(NOTE)).not.toContain('Two faults mended')
  expect(w.files.get(NOTE)).toContain('/h/.claude/handoffs/journal/hod-bot.md')
  expect(appended(w).length).toBe(1)
  expect(appended(w)[0]?.at(-2)).toBe('/h/.claude/handoffs/journal/hod-bot.md')
  expect(appended(w)[0]?.at(-1)).toContain('Bot (thr_1) · session s1')
  expect(appended(w)[0]?.at(-1)).toContain('Two faults mended.')
  expect(appended(w)[0]?.at(-1)).not.toContain('journal>')
})

test('outside bb the journal is named after the folder, and an answer without an entry adds nothing', async ($, on) => {
  const w = world(on, { cwd: '/w/My Site', reply: REPLY })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(appended(w)[0]?.at(-2)).toBe('/h/.claude/handoffs/journal/w-my-site.md')
})

test('two bb projects of one name keep separate journals', async ($, on) => {
  const w = world(on, { bb: true, reply: REPLY, projects: [{ id: 'p1', name: 'App' }, { id: 'p2', name: 'app' }] })
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(appended(w)[0]?.at(-2)).toBe('/h/.claude/handoffs/journal/app-p1.md')
})

test('an answer without an entry still gives a note', async ($, on) => {
  const w = world(on)
  await turn($, w)
  await w.clock.advance(55 * MIN)
  expect(w.files.get(NOTE)).toContain('Ship it')
  expect(appended(w).length).toBe(0)
})
