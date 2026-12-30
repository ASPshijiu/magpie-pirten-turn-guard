"""Use only isolated files and in-memory Codex transports."""
import json
import os
import sqlite3
import sys
import unittest
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import idle_review as review

ROOT = "01a22222-aaaa-7000-8000-000000000001"
CHILD = ROOT[:-1] + "2"
OTHER = ROOT[:-1] + "3"
TURN = ROOT[:-1] + "4"
MODEL = "group/route"
TIME = 1798271534000


def history(tid, n=3, questions=1, pair=True, turn=TURN, at=TIME, cwd="local"):
    child = tid != ROOT
    meta = dict(id=tid, originator="codex-tui", model_provider="magpie", session_id=ROOT,
                source={"subagent": {"thread_spawn": {"parent_thread_id": ROOT}}} if child else "cli",
                thread_source="subagent" if child else "user", cwd=cwd)
    events, usage = [], []

    def add(typ, **payload):
        events.append(dict(type=typ, payload=payload,
                           timestamp=datetime.fromtimestamp(at / 1000, timezone.utc).isoformat()))

    def message(text):
        add("response_item", type="message", role="user", content=[dict(text=text)])

    add("session_meta", **meta)
    add("event_msg", type="task_started", turn_id=turn)
    add("turn_context", turn_id=turn, model=MODEL)
    message("<environment_context>")
    message("<subagent_notification>{}</subagent_notification>")
    for i in range(n):
        if i < questions:
            message("请检查这个提交")
        if i == 0:
            add("response_item", type="function_call", call_id="a")
        if i == 1 and pair:
            add("response_item", type="function_call_output", call_id="a")
        rid = tid + turn + str(i)
        add("token_usage_record", thread_id=tid, session_id=ROOT, turn_id=turn, response_id=rid, model=MODEL)
        usage.append(dict(agent="codex", session=ROOT, req=MODEL, provider="pirten", ep="/v1/responses",
                          status=200, kind="collab_spawn" if child else "", response_id=rid, up_parts={"tools": 23}))
    add("event_msg", type="task_complete", turn_id=turn)
    return events, usage


def analyze(tid, events, usage):
    return review.summarize(events, tid, review.usage_index(usage, {"pirten"}))


def lines(records):
    return "".join(json.dumps(row) + "\n" for row in records)


class IdleReview(unittest.TestCase):
    def setUp(self):
        for name in ("AppServer", "subprocess.Popen", "same_tab.kernel", "same_tab.rm"):
            guard = patch("idle_review." + name, side_effect=AssertionError("live transport"))
            guard.start()
            self.addCleanup(guard.stop)
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.home = Path(root.name).resolve()
        self.folder = self.home / "sessions"
        self.folder.mkdir()
        self.db = sqlite3.connect(self.home / "state_5.sqlite")
        self.addCleanup(self.db.close)
        self.db.execute("create table threads(id primary key,rollout_path,updated_at_ms,archived,"
                        "originator,model_provider,source,thread_source)")
        self.settings = TIME - 1, {"pirten"}, ""
        self.sent = []
        self.cache = {}
        self.ledger = self.home / "pirten-handoff" / "reviews"

    def add(self, tid, **kwargs):
        file = self.folder / ("rollout-test-" + tid + ".jsonl")
        events, usage = history(tid, cwd=str(self.home), **kwargs)
        if file.exists():
            events = events[1:]
        with file.open("a", encoding="utf8") as stream:
            stream.write(lines(events))
        at = kwargs.get("at", TIME)
        os.utime(file, (at / 1000, at / 1000))
        with (self.home / "usage.jsonl").open("a", encoding="utf8") as stream:
            stream.write(lines(usage))
        self.db.execute("insert or replace into threads values (?,?,?,0,'codex-tui','magpie',?,?)",
                        (tid, str(file), at, "cli" if tid == ROOT else "child", "user" if tid == ROOT else "subagent"))
        self.db.commit()
        return file

    def run_scan(self, now=TIME + review.IDLE, send=None):
        def submit(file, target, prompt, claim, current):
            self.assertTrue(claim())
            self.sent.append((target.thread, prompt))
            return "submitted"
        def commit(repo, ledger):
            return ("abc"[len(list(ledger.glob("*.commit")))]) * 40
        with patch.object(review, "next_commit", side_effect=commit):
            review.scan(self.home, self.home, self.settings, self.cache, now, send or submit, lambda: True)

    def test_parallel_children_and_main_do_not_share_counts(self):
        logs = [history(ROOT, 15, 2), history(CHILD, 14, 2), history(OTHER, 16, 1)]
        usage = sum((u for _, u in logs), [])
        for tid, (events, _), counts in zip((ROOT, CHILD, OTHER), logs, ((15, 2, False), (14, 2, True), (16, 1, True))):
            t = analyze(tid, events, usage + usage)
            self.assertEqual((t.replies, t.questions, t.needs_review), counts)
        self.assertTrue(analyze(CHILD, *history(CHILD, 16, 2, False)).needs_review)
        self.assertFalse(analyze(CHILD, *history(CHILD, 100, 1)).needs_review)

    def test_mismatches_and_incomplete_turns_never_dispatch(self):
        events, usage = history(CHILD)
        for field, value in [("provider", "other"), ("status", 400), ("req", "other/model"),
                             ("kind", "thread_title"), ("client_ip", "10.0.0.1"), ("session", OTHER)]:
            self.assertIsNone(analyze(CHILD, events, usage[:-1] + [{**usage[-1], field: value}]))
        for kind in ("task_started", "turn_aborted"):
            self.assertIsNone(analyze(CHILD, events + [dict(type="event_msg", payload=dict(type=kind, turn_id=TURN))], usage))
        self.assertIsNone(analyze(CHILD, events[:-1], usage))
        events[-1]["payload"]["error"] = {"message": "stopped"}
        self.assertIsNone(analyze(CHILD, events, usage))

    def test_exact_idle_boundary_global_commit_claim_restart_and_next_turn(self):
        self.add(ROOT)
        self.add(CHILD)
        self.add(OTHER, n=15, questions=2)
        self.run_scan(TIME + review.IDLE - 1)
        self.assertFalse(self.sent)
        self.run_scan()
        self.assertEqual({tid for tid, _ in self.sent}, {ROOT, CHILD})
        self.assertIn(str(self.home), self.sent[0][1])
        self.assertEqual({p.split()[1][:40] for _, p in self.sent}, {"a"*40, "b"*40})
        self.cache.clear()
        self.run_scan()
        self.assertEqual(len(self.sent), 2)
        new_time = TIME + review.IDLE + 10000
        self.add(CHILD, turn=OTHER, at=new_time)
        self.run_scan(new_time + review.IDLE - 1)
        self.assertEqual(len(self.sent), 2)
        self.run_scan(new_time + review.IDLE)
        self.assertEqual(self.sent[-1][0], CHILD)
        self.assertIn("c"*40, self.sent[-1][1])
        self.assertEqual(len(self.sent), 3)
        self.add(CHILD, turn=ROOT, n=9, at=new_time + review.IDLE + 1)
        self.run_scan(new_time + 2*review.IDLE + 1)
        self.assertEqual(len(self.sent), 3)

    def test_activation_archive_override_and_changed_during_claim(self):
        self.add(ROOT)
        self.add(CHILD)
        self.db.execute("update threads set archived=1 where id=?", (ROOT,))
        self.db.commit()
        self.settings = TIME + 1, {"pirten"}, str(self.folder)
        self.run_scan()
        self.assertFalse(self.sent)
        self.settings = TIME - 1, {"pirten"}, str(self.folder)

        def race(file, t, prompt, claim, current):
            self.assertEqual(t.thread, CHILD)
            self.assertIn(str(self.folder), prompt)
            with file.open("ab") as stream:
                stream.write(b"partial")
            self.assertFalse(claim())
            return "changed"
        self.run_scan(send=race)
        self.assertFalse(list(self.ledger.iterdir()))

    def test_child_direct_input_validates_identity_status_and_target(self):
        target = analyze(CHILD, *history(CHILD))
        thread = dict(id=CHILD, sessionId=ROOT, parentThreadId=ROOT, modelProvider="magpie",
                      model=MODEL, status={"type": "idle"}, canAcceptDirectInput=True)
        for shared in (False, True):
            for update in [{"id": ROOT}, {"status": {"type": "active"}}, {"canAcceptDirectInput": False},
                           {"sessionId": OTHER}, {"parentThreadId": OTHER}, {}]:
                rpc = Mock()
                rpc.call.side_effect = [{}, {"thread": {**thread, **update}},
                                        {"data": [{"id": TURN, "status": "completed"}]}, {"turn": {"id": OTHER}}]
                claim = Mock(return_value=True)
                result = review.direct_review(rpc, target, "review", claim, shared)
                methods = [c.args[0] for c in rpc.call.call_args_list]
                self.assertEqual(methods[1], "thread/read" if shared else "thread/resume")
                if update:
                    self.assertNotIn("turn/start", methods)
                    claim.assert_not_called()
                else:
                    self.assertEqual(result, "submitted")
                    args = rpc.call.call_args.args[1]
                    self.assertEqual(args["threadId"], CHILD)
                    self.assertEqual(args["sandboxPolicy"], {"type": "readOnly", "networkAccess": False})
                    rpc.finish.assert_called_once_with(CHILD, OTHER)

    def test_locked_child_never_types_in_its_parent(self):
        target = analyze(CHILD, *history(CHILD))
        with patch.object(review.same_tab, "codex_owner", return_value=42), \
                patch.object(review, "AppServer") as start, patch.object(review, "direct_review") as direct:
            review.deliver(self.home, ["fake"], self.folder, target, "review", lambda: True, lambda: True)
            start.assert_called_once_with(["fake"], True)
            self.assertEqual(direct.call_args.args[1].thread, CHILD)
            review.same_tab.kernel.AttachConsole.assert_not_called()

    def test_same_commit_and_same_turn_cannot_be_assigned_twice(self):
        target = analyze(CHILD, *history(CHILD))
        other = replace(target, thread=OTHER)
        def claim(t, p, take):
            return take()
        with patch.object(review, "next_commit", return_value="a"*40):
            self.assertTrue(review.assign(target, self.home, self.folder, lambda: True, claim))
            self.assertFalse(review.assign(other, self.home, self.folder, lambda: True, claim))
        self.assertEqual(len(list(self.folder.glob("*.turn"))), 1)
        self.assertEqual(len(list(self.folder.glob("*.commit"))), 1)
