# warm-handoff

A Claude Code mod that leaves a session while its prompt cache is warm.

A session left alone for an hour loses its prompt cache, and the next message pays to write the whole conversation into it again. A few minutes before that, this mod asks the model for a handoff note, while the conversation still reads at the cached price. When you come back you choose: a clean context that starts from the note, or the old session at its price.

On a real Opus 5.5 session of 115,000 tokens, the note read 115,436 tokens from the cache and wrote 4. At list price that is about $0.05. One message sent to the same session cold would write those tokens again, about $0.92.

## When it acts

- Six minutes before an idle session's one-hour cache expires, it writes the note. Nothing is added to the conversation.
- When a session has been compacted twice and is nearly full again, it writes the note and says so. Your next message then goes to a clean context, along with the note. `/warm-handoff stay` keeps the session.
- `/warm-handoff` writes a note now and offers the clean context. Text after it says what the next session is for: `/warm-handoff finish the README, leave the tests`.

It writes nothing by itself for a context under 50,000 tokens, for a five-minute cache, once the 5-hour limit is 95% used, in the folders you exclude, or while subagents are running. If a note ever misses the cache, automatic notes stop for that session.

Notes are in `~/.claude/handoffs/warm-<session id>.md`, one per session.

## Install

You need a Claude Code version with mods (tested on 2.1.345 and 2.1.352).

```sh
git clone https://github.com/nubaz/warm-handoff ~/.claude/skills/warm-handoff
```

Merge this into `~/.claude/settings.json`, then start a new session:

```json
{
  "env": { "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1" },
  "autoCompactEnabled": true,
  "autoCompactWindow": 400000,
  "idleCompaction": false
}
```

`idleCompaction` is Claude Code's own answer to the same problem: it replaces a conversation of 200,000 tokens or more with a summary after about an hour away. With both on, you pay for two summaries. Keep the built-in one if you would rather stay in the same session and don't need a file.

If you also use cache-tax, its own question about a cold cache comes first, and this mod's second. To get this one first, add `"dependencies": ["cache-tax@claude-code-mods"]` to `.claude-plugin/plugin.json`: Claude Code runs a mod before the mods it depends on.

## Options

Set them under `pluginConfigs` → `warm-handoff@skills-dir` → `options`.

| Option | Default | What it does |
|---|---|---|
| `enabled` | `true` | Automatic notes; off leaves the command |
| `minTokens` | `50000` | Smaller sessions get no automatic note |
| `leadMinutes` | `6` | How long before the cache expires the note is written |
| `compactions` | `2` | Compactions a session may have before it moves to a clean context |
| `maxLimitPercent` | `95` | No automatic notes once the 5-hour limit is this full |
| `skipFolders` | empty | Comma-separated folders without automatic notes |
| `language` | `en` | `en` or `ru`, for the mod's own lines. The note follows the conversation |

## What the note holds

The goal, your limits in your own words, where the work stopped, what was checked and what was not, what was tried and dropped, facts already found, how to run things, what is still running, decisions with reasons, the next step, and open questions with enough background to answer them.

The order and the missing length cap come from [ctx-handoff](https://github.com/cablate/ctx-handoff-mod), whose author compared notes against what the next session turned out to need: a capped note held 52% of it and an uncapped one 92%, on seven real handoffs.

## Limits

- A computer asleep at the moment, or an app that closed the idle session to free memory, means no note.
- Images can't be carried over. A message with an attachment goes to the old session.
- On a five-minute cache the note was not read from the cache in our test, so those sessions are skipped.
- The spend is logged to `~/.claude/state/warm-handoff/`, because forked requests appear in no transcript.

## Tests

```sh
claude plugin test .
```

## Credits

[cache-tax](https://github.com/karanb192/cache-tax) (MIT) showed that a forked request can read a session's warm cache. The clean context in the same window, started from a note, comes from Nikita Vels' handoff mod. The shape of the note comes from ctx-handoff (MIT).

MIT license.
