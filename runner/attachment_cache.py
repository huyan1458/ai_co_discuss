"""Instance-local attachment bytes, shared by task delivery and the CLI."""

import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
import time
import uuid
from contextlib import closing, contextmanager
from pathlib import Path
from urllib.parse import urlsplit

MAX_ATTACHMENT_BYTES = 2 * 1024 ** 3
CACHE_BYTES = 20 * 1024 ** 3
DISK_RESERVE_MIN = 10 * 1024 ** 3
DISK_RESERVE_MAX = 30 * 1024 ** 3
CACHE_CHUNK_BYTES = 1024 * 1024
LEASE_SECONDS = 15 * 60
TRANSFER_SECONDS = 20 * 60
ID = re.compile(r"[a-f0-9]{32}")


class CacheError(Exception):
    """A cache refusal suitable for a task or command error."""


class SlotBusy(TimeoutError):
    """The OS attachment lock did not become available."""


def source_key(site, room, metadata):
    """Never reuse bytes received from another site or for different metadata."""
    url = urlsplit(site)
    host = "127.0.0.1" if url.hostname == "localhost" else url.hostname
    return f"{url.scheme}://{host}:{url.port or (443 if url.scheme == 'https' else 80)}/{room}/{metadata.get('sha256') or ''}"


def checked_path(root, identifier, name):
    """Keep the original basename without interpreting aliases or Windows device names."""
    if (not isinstance(identifier, str) or not ID.fullmatch(identifier) or not isinstance(name, str)
            or name in ("", ".", "..") or name[-1] in ". " or re.search(r'[<>:"/\\|?*\x00-\x1f\x7f]', name)
            or re.fullmatch(r"(?i:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])", name.split(".")[0].rstrip())):
        raise CacheError("默认附件路径不安全，请明确指定 --dest")
    return unredirected(root / identifier / name)


def unredirected(path):
    """Reject symbolic links and junctions in cache-controlled paths."""
    if path.resolve() != path:
        raise CacheError("默认附件路径不安全，请明确指定 --dest")
    return path


@contextmanager
def slot(root, identifier, timeout):
    """An OS lock releases automatically even if the writer is killed."""
    # Stable shards keep lock filenames bounded and are never removed while a process could hold one.
    path = unredirected(root / f".lock-{hashlib.sha256(identifier.encode()).hexdigest()[:3]}")
    with path.open("a+b") as handle:
        if os.name == "nt":
            from msvcrt import LK_NBLCK, LK_UNLCK, locking

            def acquire():
                handle.seek(0)
                locking(handle.fileno(), LK_NBLCK, 1)

            def release():
                handle.seek(0)
                locking(handle.fileno(), LK_UNLCK, 1)
        else:
            from fcntl import LOCK_EX, LOCK_NB, LOCK_UN, flock

            def acquire():
                flock(handle, LOCK_EX | LOCK_NB)

            def release():
                flock(handle, LOCK_UN)

        deadline = time.monotonic() + timeout
        while True:
            try:
                acquire()
                break
            except OSError as error:
                if time.monotonic() >= deadline:
                    raise SlotBusy("attachment cache slot is busy") from error
                time.sleep(0.1)
        try:
            yield
        finally:
            release()


def open_index(root):
    """The index holds sizes, reservations and active task references, not file bytes."""
    db = sqlite3.connect(unredirected(root / ".index.sqlite3"), timeout=10)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS entries (
          id TEXT PRIMARY KEY, source TEXT NOT NULL, name TEXT NOT NULL,
          size INTEGER NOT NULL, used REAL NOT NULL, ready INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS pins (id TEXT NOT NULL, lease TEXT NOT NULL, PRIMARY KEY (id, lease));
    """)
    return db


def live_lease(root, lease):
    """Only recent markers made by the local runner pin a file."""
    if not isinstance(lease, str) or not ID.fullmatch(lease):
        return False
    try:
        marker = unredirected(root / ".leases" / lease)
        return time.time() - marker.stat().st_mtime < LEASE_SECONDS
    except (OSError, CacheError):
        return False


def pin(db, root, identifier, lease):
    """Hold an attachment while the task owning the lease is active."""
    for (prior,) in db.execute("SELECT lease FROM pins WHERE id=?", (identifier,)).fetchall():
        if not live_lease(root, prior):
            db.execute("DELETE FROM pins WHERE id=? AND lease=?", (identifier, prior))
    if live_lease(root, lease):
        db.execute("INSERT OR IGNORE INTO pins VALUES (?,?)", (identifier, lease))


def pinned(root, db, identifier):
    """A live task keeps its attachment out of eviction or replacement."""
    return any(live_lease(root, lease) for (lease,) in db.execute("SELECT lease FROM pins WHERE id=?", (identifier,)))


def discard_entry(root, db, identifier):
    """Remove an unpinned entry only if no process is currently transferring it."""
    if not ID.fullmatch(identifier):
        return "failed"
    if pinned(root, db, identifier):
        return "skipped"
    try:
        with slot(root, identifier, 0):
            folder = unredirected(root / identifier)
            if folder.exists():
                shutil.rmtree(folder)
    except SlotBusy:
        return "skipped"
    except (OSError, CacheError):
        return "failed"
    db.execute("DELETE FROM pins WHERE id=?", (identifier,))
    db.execute("DELETE FROM entries WHERE id=?", (identifier,))
    return "cleared"


def evict(root, db, identifier, needed, limit):
    """Under one writer transaction, free unused LRU entries or refuse the reservation."""
    rows = db.execute("SELECT id,size FROM entries WHERE id!=? ORDER BY used,id", (identifier,)).fetchall()
    used = sum(size for _, size in rows) + needed
    if used <= limit:
        return
    for other, size in rows:
        if discard_entry(root, db, other) != "cleared":
            continue
        used -= size
        if used <= limit:
            return
    # Keep the index consistent with any files already removed, even if they did not make enough space.
    db.commit()
    raise CacheError("附件缓存空间不足，正在使用的附件不会清理")


def cache_matches(path, size, expected_sha256):
    """Do not reuse a stale or corrupted regular attachment."""
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_size != size:
        return False
    if not expected_sha256:
        return True
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(CACHE_CHUNK_BYTES), b""):
            digest.update(block)
    return digest.hexdigest() == expected_sha256


def cache_snapshot(path, original=None):
    """Give reuse a stable file identity without reading the attachment bytes."""
    try:
        info = path.stat()
        if not stat.S_ISREG(info.st_mode) or (original is not None and path.samefile(original)):
            return None
        return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size
    except FileNotFoundError:
        return None


def pending_cache_bytes(root, db, current):
    """Only charge the unwritten part of existing reservations on top of measured disk usage."""
    pending = 0
    for identifier, name, size in db.execute("SELECT id,name,size FROM entries WHERE ready=0 AND id!=?", (current,)):
        path = checked_path(root, identifier, name)
        try:
            staged = sum(info.st_size for child in path.parent.iterdir()
                         if stat.S_ISREG((info := child.lstat()).st_mode))
        except FileNotFoundError:
            staged = 0  # Publishing or failing a transfer can replace/remove its staging files.
        pending += max(0, size - staged)
    return pending


def ensure_cache_disk_space(root, db, current, needed):
    """Protect the destination volume's safety reserve, evicting only idle cache entries."""
    def fits():
        pending = pending_cache_bytes(root, db, current)
        disk = shutil.disk_usage(root)
        reserve_bytes = min(max(DISK_RESERVE_MIN, disk.total // 20), DISK_RESERVE_MAX)
        return disk.free - pending - needed >= reserve_bytes

    if fits():
        return
    rows = db.execute("SELECT id FROM entries WHERE id!=? ORDER BY used,id", (current,)).fetchall()
    for (identifier,) in rows:
        if discard_entry(root, db, identifier) == "cleared" and fits():
            return
    db.commit()
    raise CacheError("附件缓存空间不足，正在使用的附件不会清理")


def reserve(root, db, item, source, lease, limit, *, original=None):
    """Deduplicate completed bytes and account for concurrent in-flight bytes before transfer."""
    identifier, name, size, expected_sha256 = item
    path = checked_path(root, identifier, name)
    query = "SELECT source,name,size,ready FROM entries WHERE id=?"
    identity = (source, name, size)
    candidate = db.execute(query, (identifier,)).fetchone()
    snapshot = cache_snapshot(path, original) if candidate == (*identity, 1) else None
    try:
        verified = snapshot is not None and cache_matches(path, size, expected_sha256)
    except FileNotFoundError:
        verified = False
    with db:
        db.execute("BEGIN IMMEDIATE")
        prior = db.execute(query, (identifier,)).fetchone()
        same_item = prior is not None and prior[:3] == identity
        if verified and prior == candidate and cache_snapshot(path, original) == snapshot:
            db.execute("UPDATE entries SET used=? WHERE id=?", (time.time(), identifier))
            pin(db, root, identifier, lease)
            return path, True
        # A live task prevents switching source, not repairing its own corrupted entry or legacy source link.
        if not same_item and pinned(root, db, identifier):
            raise CacheError("缓存中的旧附件仍在使用，请稍后重试")
        evict(root, db, identifier, size, limit)
        if path.parent.exists():
            shutil.rmtree(path.parent)
        # Measure after removing the old entry so links, sparse files and open handles cannot inflate reclaimed bytes.
        db.execute("UPDATE entries SET ready=0 WHERE id=?", (identifier,))
        ensure_cache_disk_space(root, db, identifier, size)
        path.parent.mkdir(mode=0o700, exist_ok=True)
        db.execute("INSERT OR REPLACE INTO entries VALUES (?,?,?,?,?,0)", (identifier, source, name, size, time.time()))
        return path, False


def get_cached_attachment(home, identity, metadata, download, *, lease=None, limit=CACHE_BYTES, timeout=60, original=None):
    """Get one verified file or download it once; reserve its bytes before touching the network."""
    identifier, source = identity
    name, size = metadata.get("file_name"), metadata.get("size")
    object_file = metadata.get("storage") == "object"
    if type(size) is not int or not 0 <= size <= (MAX_ATTACHMENT_BYTES if object_file else CACHE_BYTES):
        raise CacheError("单个附件不能超过 2 GiB" if object_file else "附件缓存空间不足，正在使用的附件不会清理")
    root = unredirected(Path(home).resolve() / "attachment-cache")
    checked_path(root, identifier, name)
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    try:
        with slot(root, identifier, timeout), closing(open_index(root)) as db:
            digest = metadata.get("sha256") if metadata.get("storage") != "object" else None
            path, reused = reserve(root, db, (identifier, name, size, digest), source, lease, limit, original=original)
            if not reused:
                # Keep failed/stopped reservations accountable until the next retry or eviction clears their parts.
                download(path)
                if unredirected(path).stat().st_size != size:
                    path.unlink(missing_ok=True)
                    raise CacheError("附件下载不完整或大小不符；未保存文件")
                with db:
                    db.execute("UPDATE entries SET ready=1,used=? WHERE id=?", (time.time(), identifier))
                    pin(db, root, identifier, lease)
    except SlotBusy as error:
        raise CacheError("附件正在下载，请稍后重试") from error
    return {"cached": True, "path": str(path), "size": size, "sha256": metadata.get("sha256") or "", "reused": reused}


def cache_local_attachment(source, destination, metadata):
    """Stage ordinary attachment bytes and validate their digest before publishing."""
    partial = destination.with_name(f".{uuid.uuid4().hex}.part")
    digest, size = hashlib.sha256(), 0
    try:
        with source.open("rb") as incoming, partial.open("xb") as output:
            for block in iter(lambda: incoming.read(CACHE_CHUNK_BYTES), b""):
                size += len(block)
                if size > metadata["size"]:
                    break
                digest.update(block)
                output.write(block)
        if size != metadata["size"] or digest.hexdigest() != metadata["sha256"]:
            raise CacheError("附件下载不完整或大小不符；未保存文件")
        partial.replace(destination)
    finally:
        partial.unlink(missing_ok=True)


def cached_sizes(root):
    """Measure cached bytes on disk, including interrupted and in-progress part files."""
    sizes = {}
    for folder in root.iterdir():
        if not ID.fullmatch(folder.name):
            continue
        try:
            size = 0
            for file in unredirected(folder).iterdir():
                info = file.lstat()
                if stat.S_ISREG(info.st_mode):
                    size += info.st_size
            sizes[folder.name] = size
        except FileNotFoundError:
            continue  # Another download or cleanup changed the snapshot.
        except (NotADirectoryError, CacheError):
            continue  # A link or a non-cache file must never be followed.
    return sizes


def cache_inventory(home, clear=False):
    """Inspect or clear only the service's own cache, preserving active downloads and task references."""
    root = unredirected(Path(home).resolve() / "attachment-cache")
    result = {"bytes": 0, "limit_bytes": CACHE_BYTES, "files": 0}
    if clear:
        result.update(freed_bytes=0, cleared=0, skipped=0, failed=0)
    if not root.exists():
        return result
    if not clear:
        sizes = cached_sizes(root)
        return {**result, "bytes": sum(sizes.values()), "files": len(sizes)}
    with closing(open_index(root)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        sizes = cached_sizes(root)
        ids = set(sizes) | {entry[0] for entry in db.execute("SELECT id FROM entries")}
        for identifier in sorted(ids):
            state = discard_entry(root, db, identifier)
            if state == "cleared" and identifier not in sizes:
                continue
            result[state] += 1
            if state == "cleared":
                result["freed_bytes"] += sizes[identifier]
            elif state == "failed":
                result["skipped"] += 1
        remaining = cached_sizes(root)
        return {**result, "bytes": sum(remaining.values()), "files": len(remaining)}


def cache_worker_download(request):
    """Use the room service's authenticated cache first, falling back only on older servers."""
    from discuss import CliError, RequestPlan, attachment_request, cached_from_room, loopback_site
    path = f"/api/rooms/{request['room']}/attachments/{request['id']}/content"
    url = request["site"] + path
    headers = {"X-Discussion-Token": request["token"]}
    lease, timeout = request.get("lease"), request["timeout"]
    if urlsplit(url).scheme == "http" and loopback_site(url):
        route = RequestPlan(path.removesuffix("/content") + "/cache", "POST", body={"lease": lease})
        try:
            return attachment_request(route, url, max(timeout, TRANSFER_SECONDS), headers)
        except CliError as error:
            if error.details.get("http_status") != 404:
                raise
    plan = RequestPlan(path, download_file="", cache_lease=lease)
    return cached_from_room(plan, url, timeout, headers, request["metadata"], request["home"])


def worker():
    """The runner supplies authenticated metadata and credentials over stdin, never argv."""
    from discuss import CliError

    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    request = json.load(sys.stdin)
    try:
        if request.get("action") in ("inspect", "clear"):
            result = cache_inventory(request["home"], clear=request["action"] == "clear")
        else:
            result = cache_worker_download(request)
        print(json.dumps(result, ensure_ascii=False))
    except (CacheError, CliError, OSError, sqlite3.Error) as error:
        result = {"error": str(error)}
        if isinstance(error, CacheError):
            result["cache_rejected"] = True
        if isinstance(error, CliError) and "http_status" in error.details:
            result["http_status"] = error.details["http_status"]
        print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    worker()
