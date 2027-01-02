"""A copy of a bb thread under a new ID, made from the file `bb thread export` writes.

bb imports a thread file only while no thread has its ID. So the file is rewritten: the
thread, its events and its rows get new IDs, and what was said stays as it was. The layout
(bb.thread, version 1) is bb's own: a zstd frame with the header, zstd frames with lines of
JSON, then a skippable frame with the table of all frames and the mark BBHSEEK1. Another
version stops here, before anything is touched.
"""
import hashlib, json, pathlib, secrets, struct, subprocess

MARK, SKIPPABLE = b"BBHSEEK1", 407710302
LETTERS = "23456789abcdefghijkmnpqrstuvwxyz"


class Unreadable(Exception):
    pass


def new_id(prefix):
    return prefix + "_" + "".join(secrets.choice(LETTERS) for _ in range(10))


def zstd(data, *flags):
    return subprocess.run(["zstd", "-q", "-c", *flags], input=data, capture_output=True, check=True).stdout


def dumps(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def table_of(raw):
    if raw[-8:] != MARK:
        raise Unreadable("not a whole bb thread file")
    size = struct.unpack("<I", raw[-12:-8])[0]
    table = json.loads(raw[-12 - size:-12])
    if table["formatVersion"] != 1:
        raise Unreadable(f"thread file of version {table['formatVersion']}, only 1 is known")
    return table


def lines_of(raw, table):
    """The lines of each frame. The sums are checked: a damaged file must not replace a history."""
    for frame in table["frames"]:
        data = raw[frame["offset"]:frame["offset"] + frame["compressedBytes"]]
        if hashlib.sha256(data).hexdigest() != frame["sha256"]:
            raise Unreadable(f"damaged frame at {frame['offset']}")
        yield frame, zstd(data, "-d").decode().split("\n")[:-1]


def copy(source, target, title, at):
    """Writes `target`: the same thread, archived at `at`, called `title`. Returns its new ID."""
    raw = pathlib.Path(source).read_bytes()
    table = table_of(raw)
    old, new, events = table["threadId"], new_id("thr"), {}

    def event(key):
        return events.setdefault(key, new_id("evt"))

    def renamed(line):
        row = json.loads(line)
        kind = row["kind"]
        if kind == "event":
            row.update(id=event(row["id"]), threadId=new)
        elif kind == "retained":
            row["eventId"] = event(row["eventId"])
        elif kind == "row" and row["table"] == "threads":
            row["values"].update(id=new, title=title, archived_at=at, pinned_at=None, pin_sort_key=None, parent_thread_id=None)
        elif kind == "row":
            values = row["values"]
            values["thread_id"] = new
            if isinstance(values.get("id"), str):
                values["id"] = values["id"].replace(old, new) if old in values["id"] else new_id(values["id"].split("_")[0])
        return dumps(row)

    header = json.loads(zstd(raw[:table["headerBytes"]], "-d"))
    header.update(threadId=new, title=title, archivedAt=at)
    out = zstd((dumps(header) + "\n").encode(), "-9")
    table.update(threadId=new, headerBytes=len(out), rawBytes=0)
    frames, parts, offset = [], [out], len(out)
    for frame, lines in lines_of(raw, table):
        text = ("\n".join(map(renamed, lines)) + "\n").encode()
        packed = zstd(text, "-9")
        frames.append({**frame, "offset": offset, "compressedBytes": len(packed), "rawBytes": len(text), "sha256": hashlib.sha256(packed).hexdigest()})
        table["rawBytes"] += len(text)
        parts.append(packed)
        offset += len(packed)
    tail = dumps({**table, "frames": frames}).encode()
    tail += struct.pack("<I", len(tail)) + MARK
    pathlib.Path(target).write_bytes(b"".join([*parts, struct.pack("<II", SKIPPABLE, len(tail)), tail]))
    return new


def measure(path):
    """(events, bytes of their data as bb stores it) in a thread file, every frame read and checked."""
    raw, events, size = pathlib.Path(path).read_bytes(), 0, 0
    for _, lines in lines_of(raw, table_of(raw)):
        for row in map(json.loads, lines):
            if row["kind"] == "event":
                events += 1
                size += len(row["dataText"] if "dataText" in row else dumps(row["data"]))
    return events, size
