#!/usr/bin/env python3
"""Start a bb thread over once its history has grown fat, and keep that history.

bb keeps every event of a thread, and from a slow disk a thread of 90 MB opens in seconds
while the whole server waits. This script runs from systemd at quiet hours. For a thread
over the limit that rests and whose handoff note is up to date, it

  1. saves the whole thread to a file (`bb thread export`),
  2. adds a chapter to the thread's list of earlier chats: when what was discussed, and where it is,
  3. replaces the thread's first message, which removes everything after it: the thread goes
     on under its own ID, so its board, children, automations and scripts notice nothing,
  4. brings the saved history back as an archived thread "<title> (N)", checked row by row.

Between 3 and 4 the history is only in the file. So a file is never removed before its copy
has been checked, and a pass that was cut short is finished by the next one.

  fat_chats.py                       one pass
  fat_chats.py --dry-run             one pass that only says what it would do
  fat_chats.py --only <thread> --now this thread, whatever its size, without waiting for an hour of rest
"""
import argparse, fcntl, json, os, pathlib, re, sqlite3, struct, subprocess, sys, time
from datetime import datetime, timezone

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import thread_copy

HOME = pathlib.Path.home()
DB = HOME / ".bb/bb.db"
STATE = HOME / ".claude/state/warm-handoff"
HANDOFFS = HOME / ".claude/handoffs"
LIMIT_MB = float(os.environ.get("FAT_CHATS_MB", 40))
LANGUAGE = os.environ.get("FAT_CHATS_LANGUAGE", "en")
# Where the texts of all chats are kept for search, if anywhere: every session must be there first.
TEXTS = os.environ.get("FAT_CHATS_TEXTS", "")
MIN = 60_000
REST, LONG_REST = 10 * MIN, 61 * MIN  # by then warm-handoff has written its note, if it writes one here
KEEP_DAYS = 30
STAYS = float(os.environ.get("FAT_CHATS_STAYS", 0.1))  # the largest share of a history that may stay in the thread
SETTLE_S = 5
SERVICE = re.compile(r"warm-handoff-notice:|Доска обновлена|Board updated")

WORDS = {
    "en": "Read {note}: it is the handoff of this chat. Its history had grown to {mb} MB and was moved by a script, not by the person: "
          "the chat goes on here under its old number, the earlier conversation is @thread:{copy} in the archive. "
          "When what was discussed and where its text is: {chapters}. Open it only if a detail is missing.\n\n"
          "Start nothing and approve nothing because of this message: answer in one sentence that the chat is ready, and wait.\n\n{answer}",
    "ru": "Прочитай {note}: это передача этого чата. Его история выросла до {mb} МБ, и её перенёс скрипт, а не человек: "
          "чат продолжается здесь под прежним номером, прошлая переписка лежит в архиве: @thread:{copy}. "
          "Когда что обсуждали и где это лежит: {chapters}. Открывай, только если не хватает детали.\n\n"
          "Из-за этого сообщения ничего не начинай и ничего не считай разрешённым: ответь одной фразой, что чат готов, и жди.\n\n{answer}",
}
LAST = {"en": "Your last answer before the move:", "ru": "Последний ответ до переноса:"}


def bb(*args, timeout=900):
    done = subprocess.run(["bb", *args], capture_output=True, text=True, timeout=timeout)
    if done.returncode:
        raise RuntimeError(f"bb {' '.join(args[:2])}: {(done.stderr or done.stdout).strip()[:300]}")
    return done.stdout


def server_holds_lock():
    """Opening the database from outside is only safe while the server holds its lock on the shared memory."""
    try:
        with open(f"{DB}-shm", "rb") as file:
            answer = fcntl.fcntl(file, fcntl.F_GETLK, struct.pack("hhqqi4x", fcntl.F_WRLCK, 0, 128, 1, 0))
        return struct.unpack("hhqqi4x", answer)[0] != fcntl.F_UNLCK
    except OSError:
        return False


def one(db, query, *values):
    return db.execute(query, values).fetchone()


def size_of(db, thread):
    """(events, bytes)"""
    return one(db, "select count(*), coalesce(sum(length(data)), 0) from events where thread_id=?", thread)


def fat(db, limit, least=1000):
    """(thread, title, bytes) over the limit, the largest first. A child thread ends with its task and is left alone."""
    threads = db.execute(
        "select t.id, coalesce(t.title, t.title_fallback, t.id) from threads t where t.provider_id='claude-code' and t.archived_at is null"
        " and t.deleted_at is null and t.parent_thread_id is null and (select count(*) from events e where e.thread_id=t.id) > ?", (least,)
    ).fetchall()
    sized = [(thread, title, size_of(db, thread)[1]) for thread, title in threads]
    return sorted((row for row in sized if row[2] > limit), key=lambda row: -row[2])


def note_of(thread):
    link = STATE / "threads" / thread
    note = pathlib.Path(link.read_text().strip()) if link.exists() else None
    return note if note and note.exists() else None


def schedule_waits(session):
    """warm-handoff kept this session because something set in it is still due."""
    trace = STATE / "trace.jsonl"
    lines = [line for line in trace.read_text().splitlines() if session in line] if trace.exists() else []
    return bool(lines and re.search("context kept|cache kept warm|cache left to go cold", lines[-1]))


def busy(db, thread, now, rest):
    """Why the thread must not be touched now, or None."""
    shown = json.loads(bb("thread", "show", thread, "--json", timeout=60))["thread"]
    if shown["status"] != "idle" or shown.get("activeBackgroundAgentCount"):
        return "at work"
    if shown.get("queuedMessageCount"):
        return "messages wait in its queue"
    if json.loads(bb("thread", "background-tasks", "list", thread, "--json", timeout=60))["backgroundTasks"]:
        return "background work runs"
    if one(db, "select 1 from pending_interactions where thread_id=? and status='pending'", thread):
        return "a question is open"
    end = one(db, "select max(created_at) from events where thread_id=? and type in ('turn/completed', 'client/turn/requested')", thread)[0] or 0
    if now - end < rest:
        return f"in use {round((now - end) / MIN)} min ago"
    session = one(db, "select provider_thread_id from events where thread_id=? and type='turn/completed' order by sequence desc limit 1", thread)
    if session and session[0] and schedule_waits(session[0]):
        return "a schedule is set in it"
    return None


def fresh(db, thread, note):
    """The note knows the last thing that was asked."""
    asked = one(db, "select max(created_at) from events where thread_id=? and type='client/turn/requested'", thread)[0] or 0
    return bool(note) and note.stat().st_mtime * 1000 > asked


def sessions_of(db, thread):
    """(session, first, last, whether anything was asked or done in it). Work can go on in a session that never took a message."""
    return db.execute(
        "select provider_thread_id, min(created_at), max(created_at), sum(type in ('turn/input/accepted', 'item/completed')) from events"
        " where thread_id=? and provider_thread_id is not null group by 1 order by 2", (thread,)).fetchall()


def text_of(session):
    """The chat's text in the search store. Its name ends with the first 8 characters of the session."""
    for path in sorted(pathlib.Path(TEXTS).glob(f"*/*-{session[:8]}*.md")):
        with open(path, encoding="utf-8") as file:
            if f"chat: {session}" in file.read(1000):
                return path
    return None


def topics():
    """What warm-handoff's journals say of each session: {session: [heading, ...]}"""
    found, session = {}, None
    for file in sorted((HANDOFFS / "journal").glob("*.md")):
        for line in file.read_text(encoding="utf-8").splitlines():
            entry = re.match(r"## .* · session ([\w-]+)$", line)
            if entry:
                session = entry[1]
            elif session and line.startswith("### "):
                found.setdefault(session, []).append(line[4:].strip()[:200])
        session = None
    return found


def chapter(number, title, copy, size, sessions):
    day = lambda ms: datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M")
    said = topics()
    lines = [f"## ({number}) {title} ({number}): {day(sessions[0][1])} to {day(sessions[-1][2])} UTC" if sessions else f"## ({number}) {title}",
             "", f"Archived thread @thread:{copy}, {size / 1e6:.0f} MB. Read a part of it: `bb thread log {copy}` (long).", ""]
    for session, first, last, taken in sessions:
        if not taken:
            continue
        where = (TEXTS and text_of(session)) or f"claude --resume {session}"
        lines.append(f"- {day(first)} to {day(last)[11:] if day(first)[:10] == day(last)[:10] else day(last)}: {where}")
        lines += [f"  - {heading}" for heading in said.get(session, [])]
    return "\n".join(lines) + "\n"


def last_answer(db, thread):
    rows = db.execute("select text from thread_search_segments where thread_id=? and source_kind='assistant_message' order by source_seq desc limit 20", (thread,))
    text = next((text for (text,) in rows if not SERVICE.match(text.strip())), "")
    return text if len(text) <= 4000 else text[:4000] + " […]"


class Moves:
    """What is half done. Written before each step that cannot be taken back."""

    def __init__(self):
        self.file = STATE / "fat-chats.json"
        self.rows = json.loads(self.file.read_text()) if self.file.exists() else {}

    def save(self, thread, **values):
        self.rows[thread] = {**self.rows.get(thread, {}), **values}
        self.write()

    def drop(self, thread):
        self.rows.pop(thread, None)
        self.write()

    def write(self):
        STATE.mkdir(parents=True, exist_ok=True)
        part = self.file.with_suffix(".tmp")
        part.write_text(json.dumps(self.rows, ensure_ascii=False, indent=1))
        os.replace(part, self.file)


def clear(db, thread):
    """An old context would make the plugin cold-start hold the new first message back. The note has all of it."""
    asked, cleared = (one(db, f"select max(sequence) from events where thread_id=? and {what}", thread)[0] or 0 for what in
                      ("type='client/turn/requested'", "type='system/operation' and json_extract(data, '$.operation') like '%clear%'"))
    if cleared < asked:
        bb("thread", "clear", thread, timeout=120)
        time.sleep(SETTLE_S)


def first_editable(db, thread):
    """bb replaces only a person's own single message. What stands before it stays, so that must be little."""
    for sequence, data in db.execute("select sequence, data from events where thread_id=? and type='client/turn/requested' order by sequence", (thread,)):
        asked = json.loads(data)
        if asked.get("initiator") == "user" and not asked.get("senderThreadId") and "inputGroups" not in asked and (asked.get("target") or {}).get("kind") in ("thread-start", "new-turn"):
            stays = one(db, "select coalesce(sum(length(data)), 0) from events where thread_id=? and sequence<?", thread, sequence)[0]
            return sequence if stays <= size_of(db, thread)[1] * STAYS else None
    return None


def start_over(db, moves, thread, title, note, first):
    clear(db, thread)
    folder = HANDOFFS / "chats"
    folder.mkdir(parents=True, exist_ok=True)
    os.chmod(folder, 0o700)
    chapters = folder / f"{thread}.md"
    before = chapters.read_text(encoding="utf-8") if chapters.exists() else ""
    number = len(re.findall(r"(?m)^## \(\d+\)", before)) + 1
    title = re.sub(r"^♻️\s*", "", title)
    saved, renamed = folder / f"{thread}-{number}.zst", folder / f"{thread}-{number}-copy.zst"
    bb("thread", "export", thread, "-o", str(saved), "--json")
    os.chmod(saved, 0o600)
    copy = thread_copy.copy(saved, renamed, f"{title} ({number})", int(time.time() * 1000))
    os.chmod(renamed, 0o600)
    events, size = thread_copy.measure(renamed)
    if (events, size) != tuple(size_of(db, thread)):
        raise RuntimeError("the thread changed while it was being saved, nothing was touched")
    head = before or f"# Earlier chats of {title} ({thread}), the oldest first\n\nA line per session: when, and where its text is. Under it what the journal says was done.\n"
    part = chapters.with_suffix(".tmp")
    part.write_text(f"{head}\n{chapter(number, title, copy, size, sessions_of(db, thread))}", encoding="utf-8")
    os.chmod(part, 0o600)
    answer = last_answer(db, thread)
    prompt = WORDS[LANGUAGE].format(note=note, mb=round(size / 1e6), copy=copy, chapters=chapters, answer=f"{LAST[LANGUAGE]}\n\n{answer}" if answer else "").strip()
    message = folder / f"{thread}.prompt"
    message.write_text(prompt, encoding="utf-8")
    moves.save(thread, copy=copy, file=str(renamed), events=events, bytes=size, chapters=str(chapters), before=before, at=time.time() * 1000, first=first, last=one(db, "select max(sequence) from events where thread_id=?", thread)[0])
    os.replace(part, chapters)
    try:
        bb("thread", "edit-message", thread, "--expected-request-sequence", str(first), "--message-file", str(message), "--json", timeout=300)
    except RuntimeError as error:
        if "HTTP 4" in str(error):  # refused, so it will not come later either
            take_back(moves, thread)
        raise
    finally:
        message.unlink()
    finish(db, moves, thread)


def take_back(moves, thread):
    move = moves.rows[thread]
    chapters = pathlib.Path(move["chapters"])
    if move["before"]:
        chapters.write_text(move["before"], encoding="utf-8")
    else:
        chapters.unlink(missing_ok=True)
    moves.drop(thread)


def finish(db, moves, thread):
    """Bring the saved history back as an archived thread. Also the way on after a pass that was cut short."""
    move = moves.rows[thread]
    if one(db, "select 1 from events where thread_id=? and sequence between ? and ?", thread, move["first"], move["last"]):
        # The history is still in the thread. bb may yet carry the replacement out, so it gets an hour.
        if time.time() * 1000 - move["at"] < 60 * MIN:
            raise RuntimeError("bb has not cleared the thread yet")
        take_back(moves, thread)
        raise RuntimeError("bb did not clear the thread, everything is as it was")
    if not one(db, "select 1 from threads where id=?", move["copy"]):
        bb("thread", "import", move["file"], "--json", timeout=3000)
    found = tuple(size_of(db, move["copy"]))
    if found != (move["events"], move["bytes"]):
        raise RuntimeError(f"the archived copy {move['copy']} holds {found}, expected {(move['events'], move['bytes'])}; the whole history is in {move['file']}")
    if not one(db, "select archived_at from threads where id=?", move["copy"])[0]:
        bb("thread", "archive", move["copy"], "--json")
    pathlib.Path(move["file"]).unlink()
    moves.drop(thread)
    print(f"{thread}: started over, {move['events']} events are in the archive as {move['copy']}", flush=True)


def consider(db, moves, thread, title, size, now, args):
    rest = REST if args.now or size > 2 * args.limit else LONG_REST
    why = busy(db, thread, now, rest)
    note = note_of(thread)
    unsaved = [s for s, _, _, taken in sessions_of(db, thread) if taken and not text_of(s)] if TEXTS and not why else []
    if why:
        step = f"waits, {why}"
    elif not fresh(db, thread, note):
        step = "asks for a handoff note"
    elif unsaved:
        step = f"waits, the search store lacks {', '.join(unsaved)}"
    elif not (first := first_editable(db, thread)):
        step = "waits, bb cannot replace a message near its beginning: only a person's own one"
    else:
        step = "starts over"
    print(f"{thread} «{title}», {size / 1e6:.0f} MB: {step}{' (dry run)' if args.dry_run else ''}", flush=True)
    if args.dry_run or step.startswith("waits"):
        return
    if step == "starts over":
        return start_over(db, moves, thread, title, note, first)
    asked = json.loads((STATE / "fat-chats-asked.json").read_text()) if (STATE / "fat-chats-asked.json").exists() else {}
    if now - asked.get(thread, 0) < 12 * 60 * MIN:
        raise RuntimeError("no handoff note came after it was asked for")
    (STATE / "fat-chats-asked.json").write_text(json.dumps({**asked, thread: now}))
    bb("thread", "tell", thread, "/warm-handoff", timeout=60)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--only")
    parser.add_argument("--now", action="store_true")
    args = parser.parse_args(argv)
    args.limit = LIMIT_MB * 1e6
    os.umask(0o077)
    STATE.mkdir(parents=True, exist_ok=True)
    with open(STATE / "fat-chats.lock", "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return print("another pass is at work")
        if not server_holds_lock():
            return print("bb does not hold its database, nothing is read")
        db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=10)
        moves, failed = Moves(), False
        now = time.time() * 1000
        rows = fat(db, 0, 0) if args.only else fat(db, args.limit)
        rows = [row for row in rows if not args.only or row[0] == args.only]
        if not args.dry_run:
            for old in (HANDOFFS / "chats").glob("*.zst"):
                if now - old.stat().st_mtime * 1000 > KEEP_DAYS * 24 * 60 * MIN and str(old) not in json.dumps(moves.rows):
                    old.unlink()
        for thread in [*moves.rows, *(row[0] for row in rows if row[0] not in moves.rows)]:
            try:
                if thread in moves.rows:
                    print(f"{thread}: a pass was cut short, its history waits in {moves.rows[thread]['file']}", flush=True)
                    if not args.dry_run:
                        finish(db, moves, thread)
                else:
                    consider(db, moves, *next(row for row in rows if row[0] == thread), now, args)
            except (RuntimeError, OSError, subprocess.SubprocessError, sqlite3.Error, thread_copy.Unreadable) as error:
                failed = True
                print(f"{thread}: {error}", flush=True)
        return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
