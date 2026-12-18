import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const MIN = 60_000
const NOTE = '/h/.claude/handoffs/warm-s1.md'

function world(on: On, opts: { tokens?: number; ttl?: '5m' | '1h'; used?: number; answer?: string; cwd?: string; miss?: boolean } = {}) {
  const clock = mock.clock(on, { now: 1_000_000 })
  const files = new Map<string, string>()
  const submitted: string[] = []
  const commands: string[] = []
  const questions: string[] = []
  const w = { clock, files, submitted, commands, questions, box: '', forks: 0, expiresAt: 0 }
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
      context: { tokens: opts.tokens ?? 200_000, window: 1_000_000 },
      rateLimits: [{ kind: 'five_hour', percentUsed: opts.used ?? 10 }],
      promptCache: { isWarm: true, ttl: opts.ttl ?? '1h', expiresAt: w.expiresAt },
    },
  }))
  on('model.fork', () => {
    w.forks += 1
    w.expiresAt = clock.now() + 60 * MIN
    return { value: { isAnswered: true, text: '# Goal\nShip it', usage: { input_tokens: 5, output_tokens: 900, cache_read_input_tokens: opts.miss ? 0 : 200_000, cache_creation_input_tokens: opts.miss ? 200_000 : 600 } } }
  })
  // `$.ui.ask` is a call of the question tool.
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const question = e.questions[0]!.question
    questions.push(question)
    return { result: { questions: e.questions, answers: { [question]: opts.answer ?? 'Чистый контекст по передаче' } } } as never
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
  on('ui.log', () => ({ value: undefined }))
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
  expect(r.drop).toContain('чистом контексте')
  await w.clock.settle()
  expect(w.commands).toEqual(['clear'])
  expect(w.box).toBe('')
  expect(w.submitted.at(-1)).toContain(NOTE)
  expect(w.submitted.at(-1)).toContain('what is left?')
})

test('the person can stay in the old session', async ($, on) => {
  const w = world(on, { answer: 'Отправить сюда' })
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
