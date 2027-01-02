# warm-handoff

A Claude Code mod that leaves a session while its prompt cache is warm.

A session left alone for an hour loses its prompt cache, and the next message pays to write the whole conversation into it again. A few minutes before that, this mod asks the model for a handoff note, while the conversation still reads at the cached price. When you come back you choose: a clean context that starts from the note, or the old session at its price.

On a real Opus 5.5 session of 115,000 tokens, the note read 115,436 tokens from the cache and wrote 4. At list price that is about $0.05. One message sent to the same session cold would write those tokens again, about $0.92.

## When it acts

- Six minutes before an idle session's one-hour cache expires, it writes the note, says so in a dim line that Claude does not read, and on a Mac shows a system notification.
- A session may be compacted twice. When the third compaction is due, it is put off, the answer under way finishes, and the note is written. Your next message then goes to a clean context, along with the note. `/warm-handoff stay` keeps the session and lets it compact.
- `/warm-handoff` writes a note now and offers the clean context. Text after it says what the next session is for: `/warm-handoff finish the README, leave the tests`.

It writes nothing by itself for a context under 50,000 tokens, for a five-minute cache, once the 5-hour limit is 95% used, or in the folders you exclude. If a note ever misses the cache, automatic notes stop for that session.

Background commands, monitors and subagents outlive a clear, and their results come to the clean context. So in bb the session moves even while they run: the new context is told what is still running, and a result that arrives after an idle hour comes together with the note.

A schedule keeps the session. Outside bb, where only you can open the clean context, running work does too: after the note, one short forked request an hour reads the cache, so it is still warm when the result arrives. This stops six hours after the last turn.

In the bb cockpit a mod's questions are not shown, so there it works by itself in the same thread:

- After an idle hour or on `/warm-handoff`, the context is cleared once the note is written. Nothing is started; your next message starts from the note. The thread shows a line that says so, if the companion mod `warm-handoff-notice` is linked (see Install). A child thread stays silent after an idle hour, because a finished turn would wake its parent.
- In place of the third compaction, the work goes on in the clean context without waiting for you. The agent is told that the mod sent this message and that the note gives no new approval, so an open question still waits for you.
- A child thread that was given one message gets no automatic note: its parent already has the answer. Of 165 such notes two were used. From the second message on it gets one like any other thread.
- A thread that was handed off gets ♻️ before its title, so the sidebar shows it, child threads included.
- `/warm-handoff stay` holds all of this back.

Notes are in `~/.claude/handoffs/warm-<session id>.md`, one per session.

### One living note across sessions

A thread that runs for weeks passes through many sessions. The note is brought up to date each time instead of being written from nothing: the request for the new note carries the old one, and the answer replaces it. What still binds or is still needed stays, even if this session never mentioned it; what is finished, replaced or already in a file goes to the journal; the last sessions keep a paragraph of history each, older ones a line. What is carried over is held to about 1,000 words, so the note does not grow. Older files stay as backups.

With every note, an entry is added to the project's journal, `~/.claude/handoffs/journal/<project>.md`: what was done and why, decisions, results, faults and how they ended. The journal is only added to, never shortened, and each note's first line names it. The project is the bb project, elsewhere the folder with its whole path.

The old note is found by the session that began from it, or in bb by the thread (`~/.claude/state/warm-handoff/threads/<thread id>`), also when a session in between left no note.

We tried it on two real Opus 5.6 sessions. The notes went from 17.4 to 15.8 KB and from 17.9 to 16.8 KB. In the second, the note written the old way had lost a list of checks for an install, a rollback tag and two commits not yet carried over; the new one kept them.

## Install

You need a Claude Code version with mods (tested on 2.1.345, 2.1.352 and 2.1.358).

```sh
git clone https://github.com/nubaz/warm-handoff ~/.claude/skills/warm-handoff
```

In [bb](https://getbb.app), also link the companion mod that shows the "context cleared" line in the thread:

```sh
ln -s ~/.claude/skills/warm-handoff/companion/warm-handoff-notice ~/.claude/skills/warm-handoff-notice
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

`idleCompaction` is Claude Code's own answer to the same problem, and with both on you pay for two summaries. See the next section before you choose.

## Or use the built-in idle compaction

Claude Code can compact a conversation you stepped away from, shortly before its cache expires. We compared its kind of summary with this mod's note on five real Opus 5.5 sessions, each cut at one point. A blind judge, also Opus 5.5, listed what the rest of the session turned out to need and looked for it in both texts. The note held 89% of it and the compaction summary 87%, which is no difference on five sessions. The note was better on commands, places and open questions, the summary on decisions and exact facts. The note's prompt now asks for exact facts more firmly; we have not measured that version.

So the choice is about the rest. The built-in one needs no mod and stays in the same conversation, from 200,000 tokens by default and 100,000 at the lowest. This mod starts at 50,000, leaves a file that another session or agent can read, lets you choose when you come back, and replaces a third compaction with a clean context.

If you also use cache-tax, its own question about a cold cache comes first, and this mod's second. To get this one first, add `"dependencies": ["cache-tax@claude-code-mods"]` to `.claude-plugin/plugin.json`: Claude Code runs a mod before the mods it depends on.

## Options

Set them under `pluginConfigs` → `warm-handoff@skills-dir` → `options`.

| Option | Default | What it does |
|---|---|---|
| `enabled` | `true` | Automatic notes; off leaves the command |
| `minTokens` | `50000` | Smaller sessions get no automatic note |
| `leadMinutes` | `6` | How long before the cache expires the note is written |
| `compactions` | `2` | Compactions a session may have before it moves to a clean context |
| `maxTokens` | `440000` | A due compaction is put off only below this size. A single turn that grows past it is compacted instead |
| `keepWarmHours` | `6` | How long the cache is kept warm for work still running |
| `maxLimitPercent` | `95` | No automatic notes once the 5-hour limit is this full |
| `skipFolders` | empty | Comma-separated folders without automatic notes |
| `anySizeFolders` | empty | Comma-separated folders where `minTokens` does not apply, for example the home folder of a dispatcher's short chats |
| `notify` | `true` | A Mac notification when an idle session gets its note |
| `markTitle` | `true` | ♻️ before the title of a bb thread that was handed off |
| `language` | `en` | `en` or `ru`, for the mod's own lines. The note follows the conversation |

## What the note holds

The goal, your limits in your own words, where the work stopped, what was checked and what was not, what was tried and dropped, facts already found, how to run things, what is still running, decisions with reasons, the next step, and open questions with enough background to answer them.

The order and the missing length cap for what is new come from [ctx-handoff](https://github.com/cablate/ctx-handoff-mod), whose author compared notes against what the next session turned out to need: a capped note held 52% of it and an uncapped one 92%, on seven real handoffs.

## Limits

- bb behaviour was tested with unit tests and with live sessions that imitate bb's host (idle note, command, message during the note, third compaction, background work). A full idle hour inside bb itself has not been timed yet.
- A computer asleep at the moment, or an app that closed the idle session to free memory, means no note. A request that fails is tried once more.
- If the model has no room above the compaction window (as on a 200,000-token model), the third compaction goes ahead and the move follows it.
- Images can't be carried over. A message with an attachment goes to the old session.
- bb restarts a whole project when the shared skills in `~/.bb/skills` or the shell environment change, and the timers of silent sessions die with it. `bb/rescue.py`, run every minute by a systemd timer, finds a session of 56 to 58.7 idle minutes without a note, wakes it with one short message and sends `/warm-handoff` (seen on 2026-12-26, tested live on a killed session).
- A context cleared in place leaves the thread's events in bb, and they only grow: one of our threads reached 95 MB in nine days and took 6.7 s to open from a cold disk. `bb/fat_chats.py`, run at night by a systemd timer, starts such a thread over (from 40 MB, `FAT_CHATS_MB`). It waits until the thread rests, has no background work, queue, open question or schedule, and its note is up to date. The thread keeps its ID, so its children, automations and scripts go on; its first message now points to the note. The old history becomes an archived thread "<title> (1)", then (2), compared event by event. `~/.claude/handoffs/chats/<thread id>.md` lists all of them: when what was discussed and where its text is, and every later note names that file. The saved file of each move is kept for 30 days. It rewrites bb's own thread file (version 1, bb 0.52) and stops at any other version. To move one thread now: `python3 bb/fat_chats.py --only <thread id> --now`; `--dry-run` only says what it would do. Child threads and other agents than Claude Code are left alone.
- On a five-minute cache the note was not read from the cache in our test, so those sessions are skipped.
- If you expected a note and got none, `~/.claude/state/warm-handoff/trace.jsonl` says when the timer was set and why nothing was written.
- The spend is logged to `~/.claude/state/warm-handoff/`, because forked requests appear in no transcript.
- The question about a cold session, the line of a parked bb thread and `bb/cold-start` name the cost as a share of your plan's limit only if `~/.claude/state/limit-watch/percent.json` exists: `{"window": "d7", "clean_start": 0.004, "percent_per_mtok": {"<model>": {"in": …, "cw5m": …, "cw1h": …, "cr": …, "out": …}}}`, percent per million tokens of each kind, `h5` or `d7` for the limit meant. The mod does not measure this itself.

## Cold chats in bb

bb does not show a mod's questions, so `bb/cold-start` is a small bb plugin that asks instead. A message you write to a Claude chat of 50,000 tokens or more, after its cache is gone, waits above the input box with the number of tokens it would read again. **Send now** sends it anyway. After `/clear` it goes out by itself, within half a minute, into the clean chat. Messages from agents, plugins and schedules, and commands, pass at once.

```sh
bb plugin install ./bb/cold-start
bb plugin config cold-start set language ru   # en by default
```

For an agent that passes messages on, `bb cold-start fresh <thread>` clears such a chat when it is idle and has no background work left, and prints a line to add to the message: where the handoff note and the old conversation are. For any other chat it changes nothing.

## Tests

The scripts: `python3 tests/test_rescue.py` and `python3 tests/test_fat_chats.py`. The plugin: `cd bb/cold-start && npm install && npm test`. The mod:

```sh
claude plugin test .
```

## Credits

[cache-tax](https://github.com/karanb192/cache-tax) (MIT) showed that a forked request can read a session's warm cache. The clean context in the same window, started from a note, comes from Nikita Vels' handoff mod. The shape of the note comes from ctx-handoff (MIT).

MIT license.
