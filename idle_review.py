"""Local, read-only Codex history checks for the opt-in idle review scheduler."""
import json
import os
import queue
import re
import sqlite3
import subprocess
import sys
import threading
import time
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import same_tab

IDLE = 30 * 60 * 1000
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}")
SHA = re.compile(r"(?:[a-f0-9]{40}|[a-f0-9]{64})")
CONTEXT = re.compile(r"^(?:# AGENTS\.md instructions|Sent by Codex from task |"
                     r"<(?:environment_context|turn_aborted|subagent_notification|codex_delegation|"
                     r"permissions instructions|collaboration_mode|system_reminder|send_user_message))")
HIDDEN = getattr(subprocess, "CREATE_NO_WINDOW", 0)


@dataclass(frozen=True)
class Target:
    thread: str
    session: str
    parent: str
    turn: str
    model: str
    provider: str
    replies: int
    questions: int
    tools: bool
    pair: bool
    finished: int
    cwd: str
    cli: bool

    @property
    def needs_review(self):
        return self.replies < 100 and (
            self.replies < 15 or self.questions < 2 or not self.tools or not self.pair)


def records(file):
    with file.open("rb") as stream:
        for line in stream:
            if not line.endswith(b"\n"):
                raise ValueError("incomplete-record")
            if line.strip():
                yield json.loads(line)


def usage_index(rows, providers):
    """A gateway session can serve several parallel threads. Only join by response ID."""
    index = {}
    for row in rows:
        if (row.get("agent") != "codex" or row.get("provider") not in providers
                or row.get("kind") not in (None, "", "collab_spawn")
                or row.get("status") != 200 or (row.get("ep") or "").split(" → ")[0] != "/v1/responses"
                or row.get("client_ip") not in (None, "", "127.0.0.1", "::1", "::ffff:127.0.0.1")
                or (row.get("native_session") and row.get("native_session") != row.get("session"))):
            continue
        response = row.get("response_id")
        if not response:
            continue
        item = (row.get("session"), row["provider"], row.get("req") or
                row["provider"] + "/" + row.get("model", ""), bool((row.get("up_parts") or {}).get("tools")))
        index[response] = item if index.get(response, item) == item else None
    return index


def question(content):
    if isinstance(content, str):
        content = [{"text": content}]
    return any(text and not CONTEXT.match(text) for part in content
               if (text := (part.get("text") or "").strip()))


def summarize(events, thread, index):
    """Keep counters, never the text of messages, commands or tool output."""
    meta = turn = started = complete = latest = None
    calls, counts, seen = {}, {}, set()
    pending, returned = set(), set()
    asked = False
    for event in events:
        typ, p = event["type"], event["payload"]
        kind = p.get("type")
        if typ == "session_meta":
            if (p.get("id") != thread or p.get("originator") not in ("codex-tui", "Codex Desktop")
                    or p.get("model_provider") != "magpie"):
                return
            src = p.get("source")
            cli = p["originator"] == "codex-tui"
            if src == ("cli" if cli else "vscode") and p.get("thread_source") in (None, "user"):
                parent = None
            elif isinstance(src, dict) and p.get("thread_source") == "subagent":
                parent = src.get("subagent", {}).get("thread_spawn", {}).get("parent_thread_id")
                if (not UUID.fullmatch(parent or "") or parent == thread
                        or p.get("parent_thread_id", parent) != parent):
                    return
            else:
                return
            session = p.get("session_id") or thread
            if not UUID.fullmatch(session) or (not parent and session != thread):
                return
            meta = p
        elif typ == "event_msg" and kind == "task_started":
            started = p["turn_id"]
            turn = complete = latest = None
            pending.clear()
            returned.clear()
            asked = False
        elif typ == "turn_context":
            turn = p
            complete = None
        elif typ == "event_msg" and kind == "turn_aborted":
            started = complete = None
        elif typ == "event_msg" and kind == "task_complete":
            if p.get("error") or p.get("turn_id") != started:
                complete = None
            else:
                complete = event["timestamp"]
        elif typ == "response_item":
            complete = None
            if kind == "message" and p.get("role") == "user":
                asked |= question(p.get("content", []))
            elif p.get("call_id") and kind in ("function_call", "custom_tool_call"):
                pending.add(p["call_id"])
            elif p.get("call_id") and kind in ("function_call_output", "custom_tool_call_output"):
                returned.add(p["call_id"])
        elif typ == "token_usage_record":
            complete = latest = None
            rid = p.get("response_id")
            row = index.get(rid)
            if (meta and row and row[0] in (session, thread) and p.get("thread_id") == thread
                    and p.get("session_id") in (session, thread) and p.get("turn_id") == started
                    and row[2] == p.get("model")):
                latest = row
                provider = row[1]
                if rid not in seen:
                    seen.add(rid)
                    stats = counts.setdefault(provider, [0, 0, False, False])
                    stats[0] += 1
                    stats[1] += int(asked)
                    stats[2] |= row[3]
                    stats[3] |= any(calls.get(cid) == provider for cid in returned)
                    calls.update(dict.fromkeys(pending, provider))
            pending.clear()
            returned.clear()
            asked = False
    if (not meta or not turn or not latest or not complete or not UUID.fullmatch(started or "")
            or turn.get("turn_id") != started or latest[2] != turn.get("model")
            or not re.fullmatch(r"[\w.-]+(?:/[\w.-]+)+", latest[2])):
        return
    finished = int(datetime.fromisoformat(complete.replace("Z", "+00:00")).timestamp() * 1000)
    return Target(thread, session, parent, started, latest[2], latest[1], *counts[latest[1]], finished,
                  turn.get("cwd") or meta["cwd"], cli)


def version(file):
    info = file.stat()
    return info.st_size, info.st_mtime_ns


def candidates(home, since):
    # Only use the Codex index to locate live, unarchived threads. Recheck
    # identity, completion, provider and timestamps against the actual files.
    db = home / "state_5.sqlite"
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=2)) as conn:
        rows = conn.execute("""SELECT id, rollout_path FROM threads
            WHERE archived=0 AND updated_at_ms>=? AND originator IN ('codex-tui','Codex Desktop')
            AND model_provider='magpie' AND (source IN ('cli','vscode') OR thread_source='subagent')
            ORDER BY updated_at_ms""", (since,)).fetchall()
    root = (home / "sessions").resolve()
    for tid, name in rows:
        if not UUID.fullmatch(tid) or not name:
            continue
        file = Path(name).resolve()
        if root in file.parents and file.name.endswith("-" + tid + ".jsonl") and file.is_file():
            yield tid, file


def next_commit(repo, ledger):
    used = {file.stem for file in ledger.glob("*.commit")}
    result = subprocess.run(["git", "--no-optional-locks", "-C", str(repo), "rev-list",
                             "--date-order", "--max-count=" + str(len(used) + 1), "HEAD"],
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_TERMINAL_PROMPT": "0"},
                            timeout=10, check=True, creationflags=HIDDEN)
    return next((sha for sha in result.stdout.decode("ascii").splitlines()
                 if SHA.fullmatch(sha) and sha not in used), None)


def review_prompt(repo, sha):
    return (f"review {sha}，仓库「{repo}」。只读本地 Git 提交及相关源码，遵守该仓库 AGENTS.md。"
            "只报告真实可触发的问题，给出文件、行号、触发条件和影响。没有发现就直说。"
            "不改文件，不联网，不探测，不提交或推送，不部署，不派子代理。")


def assign(target, repo, ledger, current, deliver):
    # Two independent, persistent claims: one review per completed turn and
    # one assignment of each commit, even across different worktrees/hosts.
    receipt = ledger / (target.thread + "-" + target.turn + ".turn")
    if receipt.exists():
        return "already-sent"
    sha = next_commit(repo, ledger)
    if not sha:
        return "no-commit"
    mark = ledger / (sha + ".commit")
    claimed = False

    def claim():
        nonlocal claimed
        if claimed or not current():
            return False
        try:
            with receipt.open("x", encoding="ascii") as out:
                out.write(sha)
        except FileExistsError:
            return False
        try:
            with mark.open("x", encoding="ascii") as out:
                out.write(receipt.stem)
        except FileExistsError:
            receipt.unlink()
            return False
        if not current():
            mark.unlink()
            receipt.unlink()
            return False
        # Do not automatically resend after an ambiguous write or a crash.
        claimed = True
        return True

    return deliver(target, review_prompt(repo, sha), claim)


def direct_review(rpc, target, prompt, claim, shared=False):
    """Never steer a running turn or fall back to the parent or a new thread."""
    tid = target.thread
    rpc.call("initialize", {"clientInfo": {"name": "pirten_guard", "version": "1"},
                            "capabilities": {"experimentalApi": True, "requestAttestation": False}})
    rpc.notify("initialized", {})
    if shared:
        thread = rpc.call("thread/read", {"threadId": tid})["thread"]
    else:
        result = rpc.call("thread/resume", {"threadId": tid, "excludeTurns": True,
                                            "model": target.model, "modelProvider": "magpie"})
        thread = result["thread"]
    if (thread.get("id") != tid or thread.get("sessionId") != target.session
            or thread.get("parentThreadId") != target.parent or thread.get("modelProvider") != "magpie"
            or thread.get("model") != target.model or thread.get("status", {}).get("type") != "idle"
            or thread.get("canAcceptDirectInput") is not True):
        return "not-writable"
    turns = rpc.call("thread/turns/list", {"threadId": tid, "limit": 1, "sortDirection": "desc"})["data"]
    if (not turns or turns[0]["id"] != target.turn or turns[0]["status"] != "completed"
            or turns[0].get("error") or not claim()):
        return "changed"
    result = rpc.call("turn/start", {
        "threadId": tid, "input": [{"type": "text", "text": prompt, "text_elements": []}],
        "approvalPolicy": "never", "sandboxPolicy": {"type": "readOnly", "networkAccess": False},
        "model": target.model,
    })
    rpc.finish(tid, result["turn"]["id"])
    return "submitted"


class AppServer:
    """Local Codex stdio only. No HTTP client, no direct model calls."""
    def __init__(self, codex, shared):
        args = [*codex, "app-server"] + (["proxy"] if shared else ["--stdio"])
        self.process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, creationflags=HIDDEN)
        self.messages = queue.Queue()
        self.sequence = 0
        self.owned = True
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        try:
            for line in self.process.stdout:
                msg = json.loads(line)
                if "id" in msg or msg.get("method") == "turn/completed":
                    self.messages.put(msg)
        except (OSError, ValueError):
            pass
        finally:
            self.messages.put(None)

    def notify(self, method, params, **extra):
        data = json.dumps(dict(method=method, params=params, **extra)) + "\n"
        self.process.stdin.write(data.encode())
        self.process.stdin.flush()

    def call(self, method, params):
        self.sequence += 1
        self.notify(method, params, id=self.sequence)
        deadline = time.monotonic() + 20
        while True:
            msg = self.messages.get(timeout=max(0, deadline - time.monotonic()))
            if msg is None or "error" in msg or "method" in msg and "id" in msg:
                raise ValueError("codex-unavailable")
            if msg.get("id") == self.sequence:
                return msg["result"]

    def finish(self, tid, turn):
        # Keep the stdio server alive until the real turn finishes, without
        # blocking the scheduler or retaining any assistant text.
        def wait():
            try:
                while (msg := self.messages.get()) is not None:
                    p = msg.get("params", {})
                    if p.get("threadId") == tid and p.get("turn", {}).get("id") == turn:
                        break
                    if "id" in msg and "method" in msg:
                        break
            finally:
                self.close()
        threading.Thread(target=wait).start()
        self.owned = False

    def close(self):
        self.process.stdin.close()
        try:
            self.process.wait(5)
        except subprocess.TimeoutExpired:
            self.process.terminate()


def deliver(home, codex, file, target, prompt, claim, current):
    locks = home / "thread-writer-locks"
    lock = locks / (target.thread + ".lock")
    pid = same_tab.codex_owner(lock)
    # The visible CLI can only be used for an exclusively owned main thread.
    if pid and target.cli and not target.parent and same_tab.codex_owner(file) == pid:
        same_tab.kernel.FreeConsole()
        if not same_tab.kernel.AttachConsole(pid):
            return "busy"
        try:
            def ready():
                return current() and same_tab.codex_owner(file) == pid
            if same_tab.input_status(pid, locks, lock, target.model, ready) or not claim():
                return "busy"
            sent = same_tab.submit(pid, locks, lock, target.model, prompt, ready)
            return "submitted" if sent else "unconfirmed"
        finally:
            same_tab.kernel.FreeConsole()
    rpc = AppServer(codex, bool(pid))
    try:
        return direct_review(rpc, target, prompt, claim, bool(pid))
    finally:
        if rpc.owned:
            rpc.close()


def config(folder):
    plugins = json.loads((folder / "plugins.json").read_text(encoding="utf-8-sig"))
    for plugin in plugins["plugins"]:
        spec = plugin.get("spec", "")
        if (Path(spec) != Path(__file__).resolve().parent and
                not spec.lower().startswith("github:jliushi/magpie-pirten-turn-guard")):
            continue
        opts = plugin.get("options") or {}
        providers = opts.get("providers", [opts.get("provider")])
        since = opts.get("reviewSince")
        if (plugin.get("disabled") or opts.get("idleReview") is not True or not isinstance(since, int)
                or since <= 0 or not providers or not all(isinstance(x, str) and x for x in providers)):
            return
        return since, set(providers), (opts.get("reviewRepo") or "").strip()


def log(tid, status):
    print(tid[-8:], status, flush=True)


def scan(home, folder, settings, cache, now, send, active):
    since, providers, override = settings
    ledger = home / "pirten-handoff" / "reviews"
    ledger.mkdir(parents=True, exist_ok=True)
    index = None
    for tid, file in candidates(home, since):
        try:
            stamp = version(file)
            if stamp == cache.get(tid) or now - stamp[1] // 1000000 < IDLE:
                continue
            if index is None:
                index = usage_index(records(folder / "usage.jsonl"), providers)
            target = summarize(records(file), tid, index)
            if version(file) != stamp:
                continue
            if not target or target.finished < since or not target.needs_review:
                cache[tid] = stamp
                continue
            if now - target.finished < IDLE:
                continue
            repo = Path(override or target.cwd)
            if (not repo.is_absolute() or str(repo).startswith("\\\\") or not repo.is_dir()
                    or any(c in str(repo) for c in "\r\n\t\0")):
                log(tid, "invalid-repo")
                continue

            def current():
                return (active() and file.is_file() and version(file) == stamp
                        and (tid, file) in candidates(home, since))

            def submit(t, prompt, claim):
                return send(file, t, prompt, claim, current)

            if not current():
                continue
            status = assign(target, repo, ledger, current, submit)
            if status in ("submitted", "already-sent", "unconfirmed"):
                cache[tid] = stamp
            log(tid, status)
        except (OSError, ValueError, KeyError, TypeError, AttributeError, queue.Empty,
                sqlite3.Error, subprocess.SubprocessError) as exc:
            log(tid, type(exc).__name__)


def main():
    home = Path(os.getenv("CODEX_HOME") or Path.home() / ".codex").resolve()
    folder = Path.home() / ".config" / "magpie"
    codex = sys.argv[1:]
    if not codex:
        return
    cache = {}
    previous = None

    def send(*args):
        return deliver(home, codex, *args)

    # The hook owns the pipe. A stopped/reloaded plugin cannot leave an
    # independent scheduler behind. Re-read the saved switch before writing.
    for line in sys.stdin:
        try:
            settings = config(folder)
            if not settings or line.strip() != str(settings[0]):
                return
            if settings != previous:
                previous = settings
                cache.clear()
            scan(home, folder, settings, cache, int(time.time() * 1000), send,
                 lambda: config(folder) == settings)
        except (OSError, ValueError, TypeError, KeyError, sqlite3.Error) as exc:
            log("worker", type(exc).__name__)
        print("ready", flush=True)


if __name__ == "__main__":
    main()
