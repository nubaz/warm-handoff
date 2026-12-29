#!/usr/bin/env python3
"""Second line for warm-handoff inside bb.

The mod's timer lives in the agent's process. When the shared skills or the shell
environment change, bb restarts a whole project, silent sessions included, and the
timers die with it. This script runs every minute from systemd, finds sessions whose
note is overdue while the cache is still warm, and wakes them: bb starts the process
again. The first message is an ordinary one, because a fresh process has nothing to
fork a note from before its first request. Then `/warm-handoff` writes the note.

  rescue.py            one pass
  rescue.py --dry-run  one pass that only says what it would do
"""
import calendar, json, pathlib, sqlite3, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor

HOME = pathlib.Path.home()
DB = HOME / ".bb/bb.db"
STATE = HOME / ".claude/state/warm-handoff"
NOTES = HOME / ".claude/handoffs"
MIN = 60_000
FROM, UNTIL = 56 * MIN, 58.7 * MIN  # the mod writes at 54 min; the cache is gone at 60
MIN_TOKENS = 50_000
SETTINGS = HOME / ".claude/settings.json"
WAKE = "Служебное сообщение: bb перезапустил эту сессию, сейчас я сохраню её контекст в заметку. Ничего не делай, ответь одним словом: сохраняю."


def last(db, thread, kind):
    return db.execute(
        "select created_at, data from events where thread_id=? and type=? order by sequence desc limit 1", (thread, kind)
    ).fetchone()


def limit_reached(db, thread, now_ms):
    row = last(db, thread, "provider/rateLimits/updated")
    windows = json.loads(row[1]).get("rateLimits", {}).get("windows", []) if row else []
    return any(w.get("status") == "rejected" and (w.get("resetsAtMs") or 0) > now_ms for w in windows)


def spoke(session, since_ms):
    """The mod said something after the last turn besides setting its timer: it lives and has decided."""
    path = STATE / "trace.jsonl"
    if not path.exists():
        return False
    for line in path.read_text().splitlines():
        try:
            row = json.loads(line)
            at = calendar.timegm(time.strptime(row["at"][:19], "%Y-%m-%dT%H:%M:%S"))
        except (ValueError, KeyError):
            continue
        if row.get("session") == session and at * 1000 > since_ms + 5_000 and not row["what"].startswith("timer set"):
            return True
    return False


def any_size_folders():
    """The mod's option of that name: there a small session counts too."""
    try:
        options = json.loads(SETTINGS.read_text())["pluginConfigs"]["warm-handoff@skills-dir"]["options"]
    except (OSError, ValueError, KeyError):
        return []
    return [f.strip().rstrip("/") for f in str(options.get("anySizeFolders", "")).split(",") if f.strip()]


def overdue(db, now_ms, notes=NOTES):
    """(thread, session, reason it is overdue) for each session to wake."""
    found = []
    folders = any_size_folders()
    threads = db.execute(
        "select t.id, e.path from threads t left join environments e on e.id=t.environment_id"
        " where t.provider_id='claude-code' and t.status='idle' and t.archived_at is null and t.deleted_at is null"
    ).fetchall()
    for thread, cwd in threads:
        least = 1 if any(f"{cwd}/".startswith(f"{f}/") for f in folders) else MIN_TOKENS
        done = last(db, thread, "turn/completed")
        if not done or not FROM <= now_ms - done[0] <= UNTIL:
            continue
        started = last(db, thread, "turn/started")
        if started and started[0] > done[0]:
            continue
        session = json.loads(done[1]).get("providerThreadId")
        usage = last(db, thread, "thread/tokenUsage/updated")
        if not session or not usage or json.loads(usage[1])["tokenUsage"].get("promptCacheTtlMs") != 3_600_000:
            continue
        window = last(db, thread, "thread/contextWindowUsage/updated")
        snapshot = json.loads(window[1])["contextWindowUsage"].get("snapshot") or {} if window else {}
        if snapshot.get("providerSessionId") != session or (snapshot.get("usedTokens") or 0) < least:
            continue
        note = notes / f"warm-{session}.md"
        if note.exists() and note.stat().st_mtime * 1000 > done[0]:
            continue
        if spoke(session, done[0]) or limit_reached(db, thread, now_ms):
            continue
        found.append((thread, session, f"{(now_ms - done[0]) / MIN:.1f} min idle, {snapshot['usedTokens']} tokens"))
    return found


def tell(thread, text):
    subprocess.run(["bb", "thread", "tell", thread, text], check=True, timeout=50)


def take_back(thread):
    """A wake-up that bb still holds is of no use once the cache is gone; it would stand above the person's input box."""
    out = subprocess.run(["bb", "thread", "queue", "list", thread, "--json"], check=True, timeout=50, capture_output=True, text=True).stdout
    rows = json.loads(out)
    for row in rows if isinstance(rows, list) else rows.get("messages", []):
        if [part.get("text") for part in row.get("content") or row.get("input") or []] == [WAKE]:
            subprocess.run(["bb", "thread", "queue", "delete", thread, row["id"]], check=True, timeout=50)


def rescue(db, thread, wait_s=70):
    """Wake the session, and once it has answered, let the mod write the note."""
    before = last(db, thread, "turn/completed")[0]
    tell(thread, WAKE)
    end = time.time() + wait_s
    while time.time() < end:
        time.sleep(1)
        if last(db, thread, "turn/completed")[0] > before:
            return tell(thread, "/warm-handoff")
    print(f"{thread}: no answer in {wait_s} s, no note", flush=True)
    take_back(thread)


def wake(thread):
    try:
        rescue(sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=10), thread)
    except (subprocess.SubprocessError, sqlite3.Error) as error:
        print(f"{thread}: {error}", flush=True)


def main():
    dry = "--dry-run" in sys.argv
    STATE.mkdir(parents=True, exist_ok=True)
    sent_file = STATE / "rescue.json"
    sent = json.loads(sent_file.read_text()) if sent_file.exists() else {}
    now = time.time() * 1000
    db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=10)
    due = []
    for thread, session, why in overdue(db, now):
        if session in sent and now - sent[session] < 50 * MIN:
            continue
        print(f"{thread} {session}: {why}{' (dry run)' if dry else ''}", flush=True)
        if dry:
            continue
        sent[session] = now
        sent_file.write_text(json.dumps({k: v for k, v in sent.items() if now - v < 24 * 60 * MIN}))
        due.append(thread)
    # Together: a restart takes a whole project at once, and the cache leaves only minutes.
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(wake, due))


if __name__ == "__main__":
    main()
