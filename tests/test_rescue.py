import json, os, pathlib, sqlite3, sys, tempfile, unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent.parent / "bb"))
import rescue

T = 1_798_323_640_000
MIN = 60_000


class Rescue(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        rescue.STATE = self.dir
        self.db = sqlite3.connect(":memory:")
        self.db.execute("create table threads (id, provider_id, status, archived_at, deleted_at, environment_id)")
        self.db.execute("create table environments (id, path)")
        rescue.SETTINGS = self.dir / "settings.json"
        self.db.execute("create table events (thread_id, sequence, type, data, created_at)")
        self.n = 0
        self.thread("t1", "s1")

    def event(self, thread, kind, data, at=T):
        self.n += 1
        self.db.execute("insert into events values (?,?,?,?,?)", (thread, self.n, kind, json.dumps(data), at))

    def thread(self, thread, session, tokens=300_000, ttl=3_600_000, status="idle", folder="/w"):
        self.db.execute("insert into threads values (?, 'claude-code', ?, null, null, ?)", (thread, status, thread))
        self.db.execute("insert into environments values (?, ?)", (thread, folder))
        self.event(thread, "turn/started", {}, T - MIN)
        self.event(thread, "thread/tokenUsage/updated", {"tokenUsage": {"promptCacheTtlMs": ttl}})
        self.event(thread, "turn/completed", {"providerThreadId": session})
        self.event(thread, "thread/contextWindowUsage/updated", {"contextWindowUsage": {"snapshot": {"providerSessionId": session, "usedTokens": tokens}}})

    def found(self, minutes=57):
        return [t for t, *_ in rescue.overdue(self.db, T + minutes * MIN, self.dir)]

    def test_only_between_the_note_and_the_cold_cache(self):
        self.assertEqual([self.found(m) for m in (10, 55, 57, 59, 90)], [[], [], ["t1"], [], []])

    def test_small_five_minute_and_busy_sessions_are_left_alone(self):
        self.thread("t2", "s2", tokens=20_000)
        self.thread("t3", "s3", ttl=300_000)
        self.thread("t4", "s4", status="active")
        self.assertEqual(self.found(), ["t1"])

    def test_a_small_session_counts_in_a_folder_named_for_it(self):
        self.thread("t2", "s2", tokens=27_000, folder="/w/chats")
        self.thread("t3", "s3", tokens=27_000, folder="/w/chats-old")
        self.assertEqual(self.found(), ["t1"])
        rescue.SETTINGS.write_text(json.dumps({"pluginConfigs": {"warm-handoff@skills-dir": {"options": {"anySizeFolders": "/w/chats/"}}}}))
        self.assertEqual(self.found(), ["t1", "t2"])

    def test_a_turn_that_has_begun_again_is_left_alone(self):
        self.event("t1", "turn/started", {}, T + MIN)
        self.assertEqual(self.found(), [])

    def test_a_note_or_a_decision_of_the_mod_is_enough(self):
        row = lambda what: json.dumps({"at": "2026-12-26T23:14:41.000Z", "session": "s1", "what": what})
        (self.dir / "trace.jsonl").write_text(row("timer set for 54 min") + "\n")
        self.assertEqual(self.found(), ["t1"])
        (self.dir / "trace.jsonl").write_text(row("context kept: a schedule") + "\n")
        self.assertEqual(self.found(), [])
        (self.dir / "trace.jsonl").unlink()
        note = self.dir / "warm-s1.md"
        note.write_text("x")
        os.utime(note, (T / 1000 - 60, T / 1000 - 60))
        self.assertEqual(self.found(), ["t1"])
        os.utime(note, (T / 1000 + 60, T / 1000 + 60))
        self.assertEqual(self.found(), [])

    def test_a_reached_limit_waits(self):
        self.event("t1", "provider/rateLimits/updated", {"rateLimits": {"windows": [{"status": "rejected", "resetsAtMs": T + 120 * MIN}]}})
        self.assertEqual(self.found(), [])

    def test_wakes_first_and_asks_for_the_note_after_the_answer(self):
        sent = []
        def tell(thread, text):
            sent.append(text)
            if len(sent) == 1:
                self.event("t1", "turn/completed", {"providerThreadId": "s1"}, T + 57 * MIN)
        rescue.tell, rescue.time.sleep, old = tell, lambda s: None, (rescue.tell, rescue.time.sleep)
        try:
            rescue.rescue(self.db, "t1")
        finally:
            rescue.tell, rescue.time.sleep = old
        self.assertEqual(sent, [rescue.WAKE, "/warm-handoff"])

    def test_a_wake_up_without_an_answer_is_taken_back(self):
        calls = []
        rows = [{"id": "q1", "content": [{"type": "text", "text": rescue.WAKE}]}, {"id": "q2", "content": [{"type": "text", "text": "mine"}]}]
        def run(argv, **_):
            calls.append(argv[1:])
            return type("R", (), {"stdout": json.dumps(rows)})
        old, rescue.subprocess.run = rescue.subprocess.run, run
        try:
            rescue.rescue(self.db, "t1", wait_s=0)
        finally:
            rescue.subprocess.run = old
        self.assertEqual([c for c in calls if "delete" in c], [["thread", "queue", "delete", "t1", "q1"]])


if __name__ == "__main__":
    unittest.main()
