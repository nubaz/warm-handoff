import type { Register } from 'claude-code'

/** warm-handoff runs /handoff-notice with its line; the answer appears in the conversation and costs no model request. */
export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({ name: 'handoff-notice', description: 'Used by warm-handoff to show its line', argumentHint: '<text>' })
    return result
  })
  on('command.run', { command: 'handoff-notice' }, async ($, e) => ({ text: (e.args ?? '').trim() }))
}
