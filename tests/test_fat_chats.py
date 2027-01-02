import contextlib, hashlib, io, json, os, pathlib, sqlite3, struct, sys, tempfile, time, unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent.parent / "bb"))
import fat_chats as f, thread_copy as c

H = 3_600_000
ASKED = {"initiator": "user", "senderThreadId": None, "target": {"kind": "thread-start"}}
SCHEMA = """
pragma synchronous=off; pragma journal_mode=memory;
create table threads (id, title, title_fallback, provider_id, status, archived_at, deleted_at, parent_thread_id);
create table events (id, thread_id, provider_thread_id, sequence, type, data, created_at);
create table thread_search_segments (id, thread_id, source_kind, source_seq, text);
create table pending_interactions (thread_id, status);
"""


def export(db, thread, path):
    """A file as bb writes it, 400 events to a frame."""
    title, = db.execute("select title from threads where id=?", (thread,)).fetchone()
    head = c.zstd((c.dumps({"kind": "header", "format": "bb.thread", "formatVersion": 1, "archivedAt": None, "threadId": thread, "title": title}) + "\n").encode())
    frames, out = [], [head]
    lines = [{"kind": "row", "table": "threads", "values": {"id": thread, "title": title, "archived_at": None, "pinned_at": 5, "parent_thread_id": None}},
             {"kind": "row", "table": "thread_search_segments", "values": {"id": f"{thread}:title", "thread_id": thread, "text": title}}]
    events = [{"kind": "event", "id": i, "threadId": thread, "providerThreadId": p, "sequence": s, "type": t, "createdAt": at, "data": json.loads(d)}
              for i, p, s, t, d, at in db.execute("select id, provider_thread_id, sequence, type, data, created_at from events where thread_id=? order by sequence", (thread,))]
    for group in [lines, *(events[n:n + 400] for n in range(0, len(events), 400))]:
        raw = ("\n".join(map(c.dumps, group)) + "\n").encode()
        data = c.zstd(raw)
        frames.append({"offset": sum(map(len, out)), "compressedBytes": len(data), "rawBytes": len(raw), "rows": sum(r["kind"] == "event" for r in group),
                       "firstSequence": 0, "lastSequence": 0, "sha256": hashlib.sha256(data).hexdigest()})
        out.append(data)
    tail = c.dumps({"formatVersion": 1, "frames": frames, "headerBytes": len(head), "lastSequence": len(events), "rawBytes": 0, "rows": len(events), "threadId": thread}).encode()
    tail += struct.pack("<I", len(tail)) + c.MARK
    pathlib.Path(path).write_bytes(b"".join([*out, struct.pack("<II", c.SKIPPABLE, len(tail)), tail]))


def rows_of(path):
    raw = pathlib.Path(path).read_bytes()
    return [json.loads(line) for _, lines in c.lines_of(raw, c.table_of(raw)) for line in lines]


class FatChats(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = pathlib.Path(folder.name)
        f.DB, f.STATE, f.HANDOFFS, f.TEXTS, f.LANGUAGE, f.SETTLE_S = self.dir / "bb.db", self.dir / "state", self.dir / "handoffs", "", "en", 0
        f.LIMIT_MB = 0.001
        f.server_holds_lock = lambda: True
        f.bb = self.bb
        (f.STATE / "threads").mkdir(parents=True)
        (f.HANDOFFS / "journal").mkdir(parents=True)
        self.db = sqlite3.connect(f.DB, isolation_level=None)
        self.db.executescript(SCHEMA)
        self.calls, self.broken, self.why, self.queued, self.background = [], None, "failed", 0, []
        self.now = time.time() * 1000
        self.thread("thr_a", "Radar")

    def thread(self, thread, title, rest=2 * H, note=True, events=1100, parent=None):
        self.db.execute("insert into threads values (?, ?, null, 'claude-code', 'idle', null, null, ?)", (thread, title, parent))
        at = self.now - rest
        kinds = ["client/turn/requested", "turn/input/accepted", *["item/completed"] * (events - 3), "turn/completed"]
        self.db.executemany("insert into events values (?, ?, ?, ?, ?, ?, ?)", [
            (f"evt_{thread}{n}", thread, None if n == 0 else "s1-of-" + thread, n + 1, kind, c.dumps({"text": "привет thr_a", **ASKED} if n == 0 else {"text": "привет thr_a"}), at - (events - n)) for n, kind in enumerate(kinds)])
        self.db.execute("insert into events values (?, ?, null, ?, 'system/operation', '{\"operation\":\"context_cleared\"}', ?)", (f"evt_{thread}x", thread, events + 1, at))
        self.db.executemany("insert into thread_search_segments values (?, ?, 'assistant_message', ?, ?)",
                            [("a", thread, 5, "The fee is 5 $."), ("b", thread, 9, "warm-handoff-notice: the note is written")])
        if note:
            path = f.HANDOFFS / f"warm-s1-of-{thread}.md"
            path.write_text("# Handoff")
            os.utime(path, (at / 1000, at / 1000))
            (f.STATE / "threads" / thread).write_text(f"{path}\n")

    def bb(self, *args, timeout=0):
        name, thread = args[1], args[2]
        self.calls.append(name)
        if self.broken == name:
            raise RuntimeError(f"{name} {self.why}")
        if name == "show":
            return json.dumps({"thread": {"status": self.db.execute("select status from threads where id=?", (thread,)).fetchone()[0], "queuedMessageCount": self.queued}})
        if name == "background-tasks":
            return json.dumps({"backgroundTasks": self.background})
        if name == "export":
            export(self.db, thread, args[args.index("-o") + 1])
        if name == "edit-message":
            self.prompt = pathlib.Path(args[args.index("--message-file") + 1]).read_text()
            self.db.execute("delete from events where thread_id=?", (thread,))
            self.db.execute("insert into events values ('evt_new', ?, 's2', 5000, 'client/turn/requested', '{}', ?)", (thread, self.now))
        if name == "import":
            for row in rows_of(thread):
                if row["kind"] == "row" and row["table"] == "threads":
                    v = row["values"]
                    self.db.execute("insert into threads values (?, ?, null, 'claude-code', 'idle', ?, null, null)", (v["id"], v["title"], v["archived_at"]))
                if row["kind"] == "event":
                    self.db.execute("insert into events values (?, ?, ?, ?, ?, ?, ?)", (row["id"], row["threadId"], row["providerThreadId"], row["sequence"], row["type"], c.dumps(row["data"]), row["createdAt"]))
        return ""

    def run_pass(self, *args):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            code = f.main(list(args))
        self.said = out.getvalue()
        return code

    def archived(self):
        return self.db.execute("select id, title from threads where archived_at is not null order by title").fetchall()

    def untouched(self):
        self.assertNotIn("edit-message", self.calls)
        self.assertEqual(self.db.execute("select count(*) from events where thread_id='thr_a'").fetchone()[0], 1101)

    def test_the_thread_keeps_its_id_and_its_history_goes_to_the_archive(self):
        before = self.db.execute("select sequence, type, data, created_at, provider_thread_id from events where thread_id='thr_a' order by sequence").fetchall()
        (f.HANDOFFS / "journal/radar.md").write_text("## 2027-01-01 · Radar (thr_a) · session s1-of-thr_a\n\n### Fees of Bybit\n\ntext\n### Second\n## 2027 · Other · session zz\n\n### Not ours\n")
        self.assertEqual(self.run_pass(), 0, self.said)
        (copy, title), = self.archived()
        self.assertEqual(title, "Radar (1)")
        self.assertEqual(self.db.execute("select sequence, type, data, created_at, provider_thread_id from events where thread_id=? order by sequence", (copy,)).fetchall(), before)
        self.assertEqual(self.db.execute("select count(*) from events where thread_id='thr_a'").fetchone()[0], 1)
        chapters = (f.HANDOFFS / "chats/thr_a.md").read_text()
        self.assertIn(f"@thread:{copy}", chapters)
        self.assertIn("  - Fees of Bybit\n  - Second\n", chapters)
        self.assertNotIn("Not ours", chapters)
        self.assertTrue(self.prompt.startswith(f"Read {f.HANDOFFS}/warm-s1-of-thr_a.md: "))
        for part in (f"@thread:{copy}", str(f.HANDOFFS / "chats/thr_a.md"), "The fee is 5 $."):
            self.assertIn(part, self.prompt)
        self.assertNotIn("warm-handoff-notice", self.prompt)
        self.assertEqual(json.loads((f.STATE / "fat-chats.json").read_text()), {})
        self.assertEqual([p.name for p in (f.HANDOFFS / "chats").glob("*.zst")], ["thr_a-1.zst"])

    def test_the_chapters_name_a_session_that_only_worked_on(self):
        add = lambda session, kind, n: self.db.execute("insert into events values (?, 'thr_a', ?, ?, ?, '{}', ?)", (f"evt_{session}", session, n, kind, self.now))
        add("s-worked", "item/completed", 9001)
        add("s-empty", "thread/identity", 9002)
        text = f.chapter(1, "Radar", "thr_copy", 1, f.sessions_of(self.db, "thr_a"))
        self.assertIn("claude --resume s-worked", text)
        self.assertNotIn("s-empty", text)

    def test_the_second_time_adds_a_chapter(self):
        self.run_pass()
        self.db.execute("delete from threads where id='thr_a'")
        self.db.execute("delete from events where thread_id='thr_a'")
        self.thread("thr_a", "♻️ Radar")
        self.assertEqual(self.run_pass(), 0)
        self.assertEqual([t for _, t in self.archived()], ["Radar (1)", "Radar (2)"])
        chapters = (f.HANDOFFS / "chats/thr_a.md").read_text()
        self.assertLess(chapters.index("## (1)"), chapters.index("## (2)"))

    def test_left_alone(self):
        self.thread("thr_small", "Small", events=10)
        self.thread("thr_child", "Child", parent="thr_a")
        for change in ("update threads set status='active' where id='thr_a'", "insert into pending_interactions values ('thr_a', 'pending')"):
            with self.subTest(change):
                self.db.execute("begin")
                self.db.execute(change)
                self.db.execute("commit")
                self.assertEqual(self.run_pass(), 0)
                self.assertIn("waits", self.said)
                self.assertNotIn("thr_small", self.said)
                self.assertNotIn("thr_child", self.said)
                self.untouched()
                self.db.execute("update threads set status='idle'")
                self.db.execute("delete from pending_interactions")
        for name, value in (("queued", 1), ("background", [{"id": 1}])):
            with self.subTest(name):
                old = getattr(self, name)
                setattr(self, name, value)
                self.run_pass()
                self.assertIn("waits", self.said)
                self.untouched()
                setattr(self, name, old)

    def test_rest_is_an_hour_or_ten_minutes_when_told_or_twice_as_fat(self):
        self.db.execute("update events set created_at = created_at + ?", (H + 40 * 60_000,))  # 20 minutes ago
        os.utime(f.HANDOFFS / "warm-s1-of-thr_a.md")
        f.LIMIT_MB = 0.02
        self.run_pass("--dry-run")
        self.assertIn("in use 20 min ago", self.said)
        self.run_pass("--dry-run", "--now")
        self.assertIn("starts over", self.said)
        f.LIMIT_MB = 0.001
        self.run_pass("--dry-run")
        self.assertIn("starts over", self.said)
        self.untouched()

    def test_a_thread_begun_by_an_agent_is_cut_at_the_first_message_of_a_person(self):
        self.db.execute("update events set data=json_set(data, '$.initiator', 'agent') where sequence=1")
        self.assertEqual(self.run_pass(), 0)
        self.assertIn("only a person's own one", self.said)
        self.untouched()
        for at, cut in ((900, False), (40, True)):
            self.db.execute("update events set type='client/turn/requested', data=? where sequence=?", (c.dumps(ASKED), at))
            self.assertEqual(f.first_editable(self.db, "thr_a"), at if cut else None)

    def test_a_schedule_set_in_the_session_keeps_the_thread(self):
        (f.STATE / "trace.jsonl").write_text('{"session":"s1-of-thr_a","what":"context kept: a schedule"}\n')
        self.run_pass()
        self.assertIn("a schedule is set", self.said)
        self.untouched()

    def test_an_old_note_is_asked_for_again_once(self):
        os.utime(f.HANDOFFS / "warm-s1-of-thr_a.md", (1, 1))
        self.assertEqual(self.run_pass(), 0)
        self.assertEqual(self.calls.count("tell"), 1)
        self.assertEqual(self.run_pass(), 1)
        self.assertEqual(self.calls.count("tell"), 1)
        self.untouched()

    def test_a_session_missing_in_the_search_store_holds_the_move(self):
        f.TEXTS = str(self.dir / "texts")
        self.run_pass()
        self.assertIn("the search store lacks s1-of-thr_a", self.said)
        self.untouched()
        text = self.dir / "texts/radar/2027-claude-Radar-s1-of-th.md"
        text.parent.mkdir(parents=True)
        text.write_text("# Radar\nagent: claude, chat: s1-of-thr_a\n")
        self.assertEqual(self.run_pass(), 0)
        self.assertIn(str(text), (f.HANDOFFS / "chats/thr_a.md").read_text())

    def test_cut_short_after_the_thread_was_cleared(self):
        self.broken = "import"
        self.assertEqual(self.run_pass(), 1)
        self.assertEqual(self.archived(), [])
        self.broken = None
        self.assertEqual(self.run_pass(), 0)
        self.assertEqual(len(self.archived()), 1)
        self.assertEqual(self.calls.count("edit-message"), 1)

    def test_bb_refuses_to_clear(self):
        self.broken = "edit-message"
        self.assertEqual(self.run_pass(), 1)
        self.broken = None
        self.assertEqual(self.run_pass(), 1)  # it may still come
        self.untouched_events()
        moves = f.Moves()
        moves.save("thr_a", at=0)
        self.assertEqual(self.run_pass(), 1)
        self.assertEqual(f.Moves().rows, {})
        self.assertFalse((f.HANDOFFS / "chats/thr_a.md").exists())
        self.assertEqual(self.archived(), [])
        self.untouched_events()

    def test_a_refusal_is_taken_back_at_once(self):
        self.broken, self.why = "edit-message", "Error: HTTP 409: not editable"
        self.assertEqual(self.run_pass(), 1)
        self.assertEqual(f.Moves().rows, {})
        self.assertFalse((f.HANDOFFS / "chats/thr_a.md").exists())
        self.untouched_events()

    def untouched_events(self):
        self.assertEqual(self.db.execute("select count(*) from events where thread_id='thr_a'").fetchone()[0], 1101)

    def test_a_copy_that_lost_rows_is_reported_and_the_file_stays(self):
        whole = self.bb

        def lossy(*args, **kw):
            out = whole(*args, **kw)
            if args[1] == "import":
                self.db.execute("delete from events where thread_id != 'thr_a' and sequence = 7")
            return out
        f.bb = lossy
        self.assertEqual(self.run_pass(), 1)
        self.assertIn("the whole history is in", self.said)
        self.assertEqual(len(list((f.HANDOFFS / "chats").glob("*-copy.zst"))), 1)

    def test_a_damaged_or_newer_file_stops_before_anything_is_touched(self):
        path = self.dir / "t.zst"
        export(self.db, "thr_a", path)
        raw = bytearray(path.read_bytes())
        raw[c.table_of(bytes(raw))["frames"][1]["offset"] + 12] ^= 1
        path.write_bytes(raw)
        with self.assertRaises(c.Unreadable):
            c.copy(path, self.dir / "u.zst", "x", 1)
        export(self.db, "thr_a", path)
        path.write_bytes(path.read_bytes().replace(b'{"formatVersion":1', b'{"formatVersion":2'))
        with self.assertRaises(c.Unreadable):
            c.copy(path, self.dir / "u.zst", "x", 1)

    def test_what_was_said_about_the_thread_stays_as_it_was(self):
        export(self.db, "thr_a", self.dir / "t.zst")
        new = c.copy(self.dir / "t.zst", self.dir / "u.zst", "x", 1)
        rows = rows_of(self.dir / "u.zst")
        self.assertEqual({r["data"].get("text") for r in rows if r["kind"] == "event"} - {None}, {"привет thr_a"})
        self.assertEqual({r["threadId"] for r in rows if r["kind"] == "event"}, {new})
        self.assertIsNone(rows[0]["values"]["pinned_at"])


if __name__ == "__main__":
    unittest.main()
