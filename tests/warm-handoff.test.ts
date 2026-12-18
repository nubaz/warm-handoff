import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const MIN = 60_000
const NOTE = '/h/.claude/handoffs/warm-s1.md'

function world(on: On, opts: { tokens?: number; ttl?: '5m' | '1h'; used?: number; answer?: string; cwd?: string; miss?: boolean; agents?: string[] } = {}) {
  const clock = mock.clock(on, { now: 1_000_000 })
  const files = new Map<string, string>()
  const submitted: string[] = []
  const commands: string[] = []
  const questions: string[] = []
  const w = { clock, files, submitted, commands, questions, box: '', tokens: opts.tokens ?? 200_000, agents: opts.agents ?? [], logs: [] as string[], prompts: [] as string[], forks: 0, expiresAt: 0 }
  mock.store(on, {})
  on('fs.exists', ($, e) => ({ value: files.has(e.path) }))
  on('fs.read', ($, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', ($, e) => {
    files.set(e.path, String(e.text))
    return { value: undefined }
  })
  on('env.get', () => ({ value: '/h' }))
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
    w.expiresAt = clock.now() + 60 * MIN
    return { value: { isAnswered: true, text: '# Goal\nShip it', usage: { input_tokens: 5, output_tokens: 900, cache_read_input_tokens: opts.miss ? 0 : 200_000, cache_creation_input_tokens: opts.miss ? 200_000 : 600 } } }
  })
  // `$.ui.ask` is a call of the question tool.
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const question = e.questions[0]!.question
    questions.push(question)
    return { result: { questions: e.questions, answers: { [question]: opts.answer ?? 'Clean context from the note' } } } as never
  })
  on('command.run', ($, e) => {
    commands.push(e.command)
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

test('/compact typed by the person always runs', async ($, on) => {
  world(on, { tokens: 390_000 })
  for (let i = 0; i < 4; i++) expect((await compact($, 'manual')).messages?.length).toBe(1)
})

test('running subagents hold the move back, and "stay" calls it off', async ($, on) => {
  const w = world(on, { tokens: 390_000, agents: ['running'] })
  for (let i = 0; i < 3; i++) await compact($)
  await turn($, w)
  await settle(w)
  expect(w.forks).toBe(0)
  w.agents = []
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

test('the cold question gives the share of the limit when it was measured', { options: { language: 'ru' } }, async ($, on) => {
  const w = world(on, { answer: 'Отправить сюда' })
  w.files.set('/h/.claude/state/limit-watch/rates.json', JSON.stringify({ percent_per_mtok_cold_write: { 'claude-opus-5-5': { h5: 3 } } }))
  await turn($, w)
  await w.clock.advance(240 * MIN)
  await type($, 'ещё здесь')
  expect(w.questions[0]).toContain('около 0.6% лимита 5h')
  expect(w.submitted).toEqual(['ещё здесь'])
})
