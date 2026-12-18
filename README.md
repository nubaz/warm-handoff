# warm-handoff

A Claude Code mod. A few minutes before an idle session's one-hour prompt cache expires, it forks one request off the conversation and saves the answer as a handoff note. The conversation itself gets nothing added.

Reading a warm conversation is cheap and rewriting a cold one is not. Measured on 2026-12-18 on a real 115,000-token Opus 5.5 session: the note took 115,436 cached tokens and 1,457 output tokens, about $0.05 at list price. Sending one message to the same session cold writes those 115,000 tokens again, about $0.92.

When you come back and the cache is cold, the mod asks where to go on: in a clean context that starts from the note, or in the old session at its price.

- Note: `~/.claude/handoffs/warm-<session id>.md`, one per session.
- Spend log: `~/.claude/state/warm-handoff/<session id>.jsonl`. limit-watch counts it.
- `/warm-handoff` writes a note now.
- No note is written for a context under 50,000 tokens, for a five-minute cache, with the 5-hour limit at 95% or more, or in `skipFolders`.
- A computer asleep at that moment, or an app that closed the idle session to free memory, means no note.

Options are in `.claude-plugin/plugin.json`. `cache-tax` is listed as a dependency so that this mod's question comes before its own.

Test: `claude plugin test .`
