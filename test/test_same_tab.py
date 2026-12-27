"""Offline console replay. No Codex process or network connection is used."""

import io
import json
import sys
import unittest
from itertools import product
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import same_tab as tab


# Exercise the real reader only with a fake kernel and fake rows; setUp
# replaces tab.screen itself for the higher level keyboard replays.
read_screen = tab.screen
MODEL = "pirten/example"
QUESTION = "查询当前git分支"
ERROR = "■ pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）"
EMPTY = "› Ask Codex to do anything"
IDLE = (2, [ERROR, "", EMPTY], ["", "  workbuddy Credits 100/200", "  ? for shortcuts"])
PICKER = [
    "Where should the new conversation run?",
    "",
    "› 1. Use current Git worktree   Keep using the current working directory",
    "  2. Create new Git worktree    Create a separate checkout of this repository in another directory",
    "",
    "  enter select · esc back",
]


def with_sidebar(frame, width=36, title="Group: Project"):
    """Model physical console cells, with a one-cell margin after the divider."""
    x, rows, footer = frame
    lines = [(title if i % 2 else "  Inactive · master").ljust(width) + "│ " + line
             for i, line in enumerate(rows + footer)]
    return x + width + 2 if x >= 0 else -1, lines[:len(rows)], lines[len(rows):]


class TerminalReplay(unittest.TestCase):
    def setUp(self):
        # Fail closed if any test tries to access a real console or owner.
        for name in ("kernel", "rm"):
            guard = patch.object(tab, name, object())
            guard.start()
            self.addCleanup(guard.stop)
        self.time = 0
        self.rollout = Mock()
        self.rollout.stat.return_value.st_size = 1024
        self.rollout.stat.return_value.st_mtime_ns = 7
        self.version = (1024, 7)
        self.locks = Mock()
        self.new = Path("01234567-89ab-7000-8000-000000000002.lock")
        self.sent = []
        self.frame = IDLE
        self.locks.glob.return_value = []
        patches = patch.multiple(
            tab, time=SimpleNamespace(monotonic=lambda: self.time, sleep=self.advance),
            attached=lambda pid: pid == 42, codex_owner=lambda file: 42,
            screen=lambda expected=None: self.frame, send=self.send,
        )
        patches.start()
        self.addCleanup(patches.stop)

    def advance(self, seconds):
        self.time += seconds

    def send(self, pid, text):
        self.assertEqual(pid, 42)
        self.sent.append(text)
        if text != "\r":
            self.frame = (2 + len(text), ["› " + text], ["", MODEL])
        elif self.sent == ["/new", "\r"] and self.picker is not None:
            self.frame = (0, self.picker[:1], self.picker[1:])
        else:
            self.locks.glob.return_value = [self.new]
            self.frame = (2, [EMPTY], ["", MODEL])

    def test_delayed_redraw_then_current_worktree(self):
        self.picker = PICKER
        with patch.object(tab, "screen", side_effect=lambda: IDLE if self.time > 4 else (0, [], [])):
            self.assertEqual(tab.wait_for_composer(42, MODEL, self.rollout, self.version), 0)
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), 0)
        self.assertEqual(self.sent, ["/new", "\r", "\r", "交接内容", "\r"])

    def test_direct_new_has_no_extra_enter(self):
        self.picker = None
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), 0)
        self.assertEqual(self.sent, ["/new", "\r", "交接内容", "\r"])

    def test_classic_layout_full_handoff(self):
        limits = ([ERROR], ["■ 当前会话已达 100 轮上限，", "请新开会话继续"],
                  ["■ 当前会话上下文已接近 250K 上限，", "请直接新开一个会话继续"])
        menus = ([], ["› /new  start a new chat during a conversation", ""],
                 ["› /new  start a new chat", ""])
        footers = (["", MODEL], ["", "? for shortcuts"],
                   ["", "  workbuddy Credits 100/200"], ["", "  workbuddy Credits 100% Extra credits 25%"])
        prompt = "【Pirten 自动接续】请用 UTF-8 读取交接文件，保留修改，继续任务"

        def redraw(expected=None):
            x, rows, footer = self.frame
            if self.frame == IDLE:
                rows = [*limit, "", EMPTY]
            if rows[-1] == EMPTY:
                footer = idle_footer
            elif self.sent == ["/new"]:
                rows = [*limit, *menu, "› /new"]
                footer = []
            elif self.sent and self.sent[-1] == prompt:
                rows = ["› " + prompt[:12], "  " + prompt[12:]]
                footer = []
            return tab.composer_frame(x, rows, footer, visible, expected)

        for limit, menu, idle_footer, visible, picker in product(
                limits, menus, footers, (False, True), (None, PICKER)):
            with self.subTest(limit=limit, menu=menu, footer=idle_footer, visible=visible, picker=bool(picker)):
                self.sent.clear()
                self.frame = IDLE
                self.picker = picker
                self.locks.glob.return_value = []
                with patch.object(tab, "screen", side_effect=redraw):
                    self.assertEqual(tab.wait_for_composer(42, MODEL, self.rollout, self.version), 0)
                    self.assertEqual(tab.switch(42, self.locks, MODEL, prompt), 0)
                self.assertEqual(self.sent, ["/new", "\r"] + (["\r"] if picker else []) + [prompt, "\r"])

    def test_classic_layout_protects_user_input_and_other_commands(self):
        for text, menu, x in [("/new draft", "/new", 6), ("/new", "/newer", 6),
                              ("/new", "/resume", 6), ("/new", "/new", 3)]:
            rows = ["› " + menu + "  start a new chat", "", "› " + text]
            frame = tab.composer_frame(x, rows, [], False, "/new")
            self.assertFalse(tab.composer_matches(frame, MODEL, "/new"))
        for prompt in ("› draft", "› /new", "› Ask Codex to do anything!"):
            frame = tab.composer_frame(2, [ERROR, prompt], ["workbuddy Credits 100/200"], False)
            self.assertFalse(tab.composer_matches(frame, MODEL, check_error=True))
        for footer in (["workbuddy Credits"], ["workbuddy Credits 100/200", "→ other/model"]):
            frame = tab.composer_frame(2, [ERROR, EMPTY], footer, False)
            self.assertFalse(tab.composer_matches(frame, MODEL, check_error=True))
        self.assertEqual(self.sent, [])

    def test_sidebar_through_new_picker_and_handoff(self):
        self.picker = PICKER
        self.frame = (2, ['■ {"message":"pirten: 当前会话已达 100 轮上限，',
                          '请新开会话继续（前面已完成对话不受影响）"}', "", EMPTY],
                      ["", "  → " + MODEL + "  Plan", "  ? for shortcuts"])

        def redraw(expected=None):
            x, rows, footer = self.frame
            if rows == PICKER[:1]:
                x = -1  # picker has no text cursor
            return with_sidebar((x, rows, footer), 36 if not self.sent else 42)

        with patch.object(tab, "screen", side_effect=redraw):
            self.assertEqual(tab.wait_for_composer(42, MODEL, self.rollout, self.version), 0)
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), 0)
        self.assertEqual(self.sent, ["/new", "\r", "\r", "交接内容", "\r"])

    def test_sidebar_wrapped_prompt_and_context_limit(self):
        rows = ["■ 当前会话上下文已接近 250K 上限，", "请直接新开一个会话继续", EMPTY]
        frame = with_sidebar((2, rows, [MODEL]), width=24)
        self.assertTrue(tab.composer_matches(frame, MODEL, check_error=True))
        frame = with_sidebar((6, ["› 请读取交接", "文件继续"], ["", MODEL]))
        self.assertTrue(tab.composer_matches(frame, MODEL, "请读取交接文件继续"))
        self.assertFalse(tab.composer_matches(frame, MODEL, "请读取交接文件"))

    def test_hidden_cursor_full_handoff_when_slash_menu_replaces_shortcut(self):
        limit = "■ pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续"
        menu = "› /new  start a new chat during a conversation"
        meter = "→ workbuddy-ai/kimi-k3.2-flash workbuddy-ai Credits 0% Extra credits 39% Total credits 34%"
        prompt = "【Pirten 自动接续】请用 UTF-8 读取交接文件，并继续原任务"

        def redraw(expected=None):
            x, rows, footer = self.frame
            idle = rows[-1] == EMPTY
            if self.frame == IDLE:
                rows = [limit, "", EMPTY]
            if self.sent == ["/new"]:
                rows = [limit, menu, "", "› /new"]
                footer = ["", meter, ""]
            if self.sent and self.sent[-1] == prompt:
                rows = ["› " + prompt[:15], "  " + prompt[15:]]
                footer = ["", MODEL, ""]
            x, rows, footer = with_sidebar((x, rows, footer))
            if idle:
                footer[-1] = tab.SIDEBAR_HINT.ljust(36) + "│ ? for shortcuts"
            return tab.composer_frame(x, rows, footer, False, expected)

        for self.picker in (None, PICKER):
            self.sent.clear()
            self.frame = IDLE
            self.locks.glob.return_value = []
            with patch.object(tab, "screen", side_effect=redraw):
                self.assertEqual(tab.wait_for_composer(42, MODEL, self.rollout, self.version), 0)
                self.assertEqual(tab.switch(42, self.locks, MODEL, prompt), 0)
            self.assertEqual(self.sent, ["/new", "\r"] + (["\r"] if self.picker else []) + [prompt, "\r"])

    def test_new_confirmation_rejects_draft_menu_change_and_cursor_movement(self):
        menu = "› /new  start a new chat during a conversation"
        for selection, text, x in [(menu, "/new draft", 6), (menu, "/new", 3),
                                    ("› /resume  resume", "/new", 6), (menu, "/newer", 8)]:
            def redraw(expected=None):
                if not self.sent:
                    return IDLE
                frame = with_sidebar((x, [selection, "", "› " + text], ["", MODEL, ""]))
                return tab.composer_frame(*frame, False, expected)
            self.sent.clear()
            with patch.object(tab, "screen", side_effect=redraw):
                self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.NEW_ECHO_TIMEOUT)
            self.assertEqual(self.sent, ["/new"])

    def test_sidebar_titles_cannot_supply_the_error_or_picker(self):
        frame = with_sidebar((2, ["", "", EMPTY], ["", MODEL]), 72, ERROR)
        self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), tab.NO_LIMIT)
        wrong = PICKER.copy()
        wrong[2] = "  1. Use current Git worktree"
        wrong[3] = "› 2. Create new Git worktree"
        self.assertFalse(tab.current_worktree_selected(with_sidebar((-1, wrong, []))))

    def test_focus_or_input_changes_before_new_do_not_send_keys(self):
        x, rows, footer = with_sidebar(IDLE)
        for self.frame, reason in [
            ((3, rows, footer), tab.NOT_FOCUSED),
            ((-1, rows, footer), tab.NOT_FOCUSED),
            ((x + 1, rows, footer), tab.NOT_FOCUSED),
            (with_sidebar((2, [ERROR, "› 我的草稿"], [MODEL])), tab.NOT_EMPTY),
            (with_sidebar((2, [ERROR, EMPTY], ["→ other/model"])), tab.WRONG_MODEL),
        ]:
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), reason)
        self.assertEqual(self.sent, [])

    def test_hidden_cursor_at_actual_sidebar_column(self):
        # 209-column terminal, divider at 36, prompt at 38, caret at 40.
        error = "■ pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续"
        rows = [" " * 36 + "│ " + line for line in (error, "", EMPTY)]
        footer = [" " * 36 + "│", " " * 36 + "│ → " + MODEL,
                  tab.SIDEBAR_HINT.ljust(36) + "│ ? for shortcuts"]
        def status(x, history, bottom, expected=None):
            return tab.composer_status(tab.composer_frame(x, history, bottom, False),
                                       MODEL, expected, check_error=expected is None)

        self.assertEqual(status(40, rows, footer), 0)
        self.assertEqual(status(40, rows, footer[:2] + [" " * 36 + "│ ? for shortcuts"]), tab.NOT_FOCUSED)
        self.assertEqual(status(4, rows, footer), tab.NOT_FOCUSED)
        self.assertEqual(status(41, rows, footer), tab.NOT_FOCUSED)
        self.assertEqual(status(40, rows[:-1] + [" " * 36 + "│ › 草稿"], footer), tab.NOT_EMPTY)
        self.assertEqual(status(40, rows[1:], footer), tab.NO_LIMIT)
        self.assertEqual(status(44, rows[:-1] + [" " * 36 + "│ › /new"], footer, "/new"), 0)
        self.assertEqual(status(44, rows[:-1] + [" " * 36 + "│ › /newX"], footer, "/new"), tab.NOT_EMPTY)
        self.assertEqual(self.sent, [])

    def test_hidden_cursor_without_sidebar_requires_status_and_exact_prompt(self):
        rows = [ERROR, EMPTY]
        frame = tab.composer_frame(2, rows, ["", "→ " + MODEL, "? for shortcuts"], False)
        self.assertTrue(tab.composer_matches(frame, MODEL, check_error=True))
        self.assertFalse(tab.composer_matches(tab.composer_frame(2, rows, [], False), MODEL, check_error=True))
        self.assertFalse(tab.composer_matches(tab.composer_frame(2, rows, ["→ wrong/model"], False), MODEL))
        self.assertEqual(self.sent, [])

    def test_branch_question_is_opt_in_and_handoff_waits_for_completion(self):
        self.picker = None
        with patch.object(tab, "queued_handoff", return_value=0) as queue:
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", question=QUESTION), 0)
        self.assertEqual(self.sent, ["/new", "\r", QUESTION, "\r"])
        queue.assert_called_once_with(42, self.new, MODEL, QUESTION, "交接内容")

    def test_waiting_for_the_branch_stops_on_interruption_or_another_turn(self):
        records = [
            {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "a"}},
            {"type": "response_item", "payload": {"type": "message", "role": "user",
             "content": [{"text": QUESTION}]}},
        ]

        def state():
            file = Mock()
            file.open.return_value = io.BytesIO(b"".join(
                json.dumps(record).encode() + b"\n" for record in records))
            return tab.branch_state(file, self.new.stem, MODEL, QUESTION)

        self.assertEqual(state(), "waiting")
        records.append({"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "a"}})
        self.assertEqual(state(), "ready")
        records.append({"type": "event_msg", "payload": {"type": "task_started", "turn_id": "b"}})
        self.assertEqual(state(), "stop")
        records[-1] = {"type": "event_msg", "payload": {"type": "turn_aborted"}}
        self.assertEqual(state(), "stop")

    def test_helper_resolves_source_without_publishing_log_path(self):
        sid = "01a2b62b-b431-7390-88f3-badf9ba61188"
        prompt = "【Pirten 自动接续 " + sid + "】读取交接摘要"
        with TemporaryDirectory() as root:
            home = Path(root)
            saved = home / "pirten-handoff" / sid / "brief.json"
            saved.parent.mkdir(parents=True)
            saved.write_text(json.dumps({"source": sid, "sourceBytes": 5}), encoding="utf-8")
            stamp = tab.datetime.fromtimestamp(int(sid.replace("-", "")[:12], 16) / 1000)
            folder = home / "sessions" / stamp.strftime("%Y/%m/%d")
            folder.mkdir(parents=True)
            original = folder / ("rollout-first-" + sid + ".jsonl")
            self.assertEqual(tab.main(saved, MODEL, prompt), tab.UNAVAILABLE)
            original.write_bytes(b"hello")
            with patch.object(tab, "kernel", Mock()), patch.object(tab, "prepare_handoff", return_value=0), \
                    patch.object(tab, "switch", return_value=0) as switch:
                self.assertEqual(tab.main(saved, MODEL, prompt), 0)
                switch.assert_called_once()
                original.write_bytes(b"changed")
                self.assertEqual(tab.main(saved, MODEL, prompt), tab.CHANGED)
                (folder / ("rollout-other-" + sid + ".jsonl")).touch()
                self.assertEqual(tab.main(saved, MODEL, prompt), tab.UNAVAILABLE)
                switch.assert_called_once()
            with patch.object(tab, "new_tab", return_value=0) as new_tab:
                self.assertEqual(tab.main(saved, MODEL, prompt, QUESTION, ("codex",)), 0)
                new_tab.assert_called_once_with(("codex",), home / "thread-writer-locks", MODEL, QUESTION, prompt)
            self.assertEqual(self.sent, [])

    def test_branch_queue_skips_only_injected_parts_of_current_codex_header(self):
        records = [
            {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "a"}},
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [
                {"text": "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nlocal rules\n</INSTRUCTIONS>"},
                {"text": "<environment_context>local</environment_context>"},
                {"text": QUESTION}
            ]}},
            {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "a"}}
        ]
        file = Mock()
        for text, expected in ((QUESTION, "ready"), ("继续别的任务", "stop")):
            records[1]["payload"]["content"][-1]["text"] = text
            file.open.return_value = io.BytesIO(b"".join(json.dumps(r).encode() + b"\n" for r in records))
            self.assertEqual(tab.branch_state(file, self.new.stem, MODEL, QUESTION), expected)

    def test_user_input_takes_priority_during_handoff(self):
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", lambda: False), tab.CHANGED)
        self.assertEqual(self.sent, [])
        current = Mock(side_effect=[True, False])
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", current), tab.NEW_ECHO_CHANGED)
        self.assertEqual(self.sent, ["/new"])

    def test_alternate_limit_message(self):
        frame = (2, ["■ 当前会话已达 100 轮上限，请新开会话继续", EMPTY], ["", MODEL])
        self.assertTrue(tab.composer_matches(frame, MODEL, check_error=True))

    def test_wrapped_context_limit_requires_explicit_new_session_instruction(self):
        model = "p2/gpt-6.2-sol"
        rows = ["■ p2: 当前会话上下文已接近 250K 上限，", "请直接新开一个会话继续", EMPTY]
        self.assertTrue(tab.composer_matches((2, rows, [model]), model, check_error=True))
        self.assertFalse(tab.composer_matches((2, [rows[0], EMPTY], [model]), model, check_error=True))

    def test_rotating_footer_and_cursor_below_picker(self):
        frame = (2, [ERROR, "", EMPTY], ["", "  workbuddy 森果莲 Credits 100% Extra credits 25%"])
        self.assertTrue(tab.composer_matches(frame, MODEL, check_error=True))
        self.assertTrue(tab.current_worktree_selected((0, PICKER, [])))
        self.assertFalse(tab.current_worktree_selected((0, PICKER + [EMPTY], [])))

    def test_background_quota_does_not_replace_the_main_turn_model(self):
        meter = "→ workbuddy-ai/aux workbuddy-ai Credits 0% Extra credits 27% Total credits 23%"
        rows = ["■ 当前会话上下文已接近 250K 上限，请直接新开一个会话继续", "", EMPTY]
        idle = (2, rows, ["", meter, "? for shortcuts"])
        for frame in (idle, with_sidebar(idle)):
            self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0)
        for footer in ([meter, "→ other/model"], ["→ workbuddy-ai/aux"], ["→ other/model Credits 0%"]):
            self.assertEqual(tab.composer_status((2, rows, footer), MODEL, check_error=True), tab.WRONG_MODEL)

    def test_row_reader_uses_cell_offsets_even_with_chinese_titles(self):
        titles = ["项目", "已结束", "当前对话", "会话"]
        right = [ERROR, "", EMPTY, MODEL]
        width = 22
        display = [s + " " * (width - 2 * len(s)) + "│ " + text for s, text in zip(titles, right)]

        def read(handle, buf, size, pos, n):
            row = display[pos.y]
            start = pos.x - len(titles[pos.y]) if pos.x else 0
            buf.value = row[start:start + size]
            n._obj.value = len(buf.value)
            return 1

        with patch.object(tab, "kernel", SimpleNamespace(ReadConsoleOutputCharacterW=read)):
            rows = tab.read_rows(None, 0, 0, 140, 3)
        frame = (width + 4, rows[:3], rows[3:])
        self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0)

    def test_cursor_visibility_query_must_have_read_write_access(self):
        fake = Mock()
        fake.CreateFileW.return_value = 42
        fake.GetConsoleScreenBufferInfo.return_value = 1

        def cursor(handle, info):
            if fake.CreateFileW.call_args.args[1] != 0xC0000000:
                raise PermissionError(5, "GetConsoleCursorInfo")
            info._obj.visible = False
            return 1

        fake.GetConsoleCursorInfo.side_effect = cursor
        with patch.object(tab, "kernel", fake), patch.object(tab, "read_rows", return_value=[EMPTY]):
            frame = read_screen()
        self.assertEqual(tab.composer_status(frame, MODEL), tab.NOT_FOCUSED)
        fake.GetConsoleCursorInfo.assert_called_once()
        fake.CloseHandle.assert_called_once()
        fake.WriteConsoleInputW.assert_not_called()

    def test_selected_provider_limit_with_wrapped_notice(self):
        rows = ["■ alternate: 本会话累计调用已达 100 次上限,", "请新开会话继续", EMPTY]
        self.assertTrue(tab.composer_matches((2, rows, ["group/coding"]), "group/coding", check_error=True))
        self.assertFalse(tab.composer_matches((2, rows, ["12zx/example"]), "group/coding", check_error=True))
        self.assertFalse(tab.composer_matches((2, [rows[0], EMPTY], []), MODEL, check_error=True))

    def test_selection_changes_before_confirmation(self):
        changed = PICKER.copy()
        changed[2] = "  1. Use current Git worktree"
        changed[3] = "› 2. Create new Git worktree"
        self.picker = PICKER
        def redraw(expected=None):
            if len(self.sent) == 2 and self.time > 0:
                return (0, changed, [])
            return self.frame
        with patch.object(tab, "screen", side_effect=redraw):
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.NEW_THREAD_TIMEOUT)
        self.assertEqual(self.sent, ["/new", "\r"])

    def test_unknown_picker_and_different_selection_are_left_alone(self):
        for index, replacement in [(0, "Choose a project"), (2, "  1. Use current Git worktree"),
                                   (3, "› 2. Create new Git worktree"), (5, "confirm deletion")]:
            self.frame = IDLE
            self.picker = PICKER.copy()
            self.picker[index] = replacement
            self.sent.clear()
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.NEW_THREAD_TIMEOUT)
            self.assertEqual(self.sent, ["/new", "\r"])

    def test_draft_new_activity_or_other_model_cancels(self):
        for self.frame in [(5, [ERROR, "› 草稿"], []), (2, [EMPTY], []),
                           (2, [ERROR, EMPTY], ["→ other/model"]), IDLE]:
            version = (1024, 6) if self.frame == IDLE else self.version
            self.assertNotEqual(tab.wait_for_composer(42, MODEL, self.rollout, version), 0)
        self.assertEqual(self.sent, [])

    def prepare(self, current=lambda: True, brief=None):
        return tab.prepare_handoff(42, self.locks, MODEL, self.rollout, self.version,
                                   brief or {"source": "old"}, current)

    def test_background_limit_never_types_in_the_foreground_session(self):
        self.locks.glob.return_value = [self.new]
        for label in (MODEL, "other/model"):
            self.frame = with_sidebar((2, ["another conversation", EMPTY], ["", label]))
            self.assertEqual(self.prepare(), tab.BACKGROUND)
        self.assertEqual(self.sent, [])

    def test_background_fallback_rechecks_owner_and_rollout_size(self):
        self.frame = (2, [EMPTY], ["", MODEL])
        self.assertEqual(self.prepare(Mock(side_effect=[True, False])), tab.CHANGED)
        self.rollout.stat.return_value.st_size += 1
        self.assertEqual(self.prepare(), tab.CHANGED)
        self.assertEqual(self.sent, [])

    def test_background_draft_or_sidebar_focus_does_not_open_a_tab(self):
        self.locks.glob.return_value = [self.new]
        for self.frame in [(4, ["› draft"], ["other/model"]), (4, ["› draft"], [MODEL]),
                           (-1, [EMPTY], [MODEL]), (0, [], [])]:
            self.assertIn(self.prepare(), (tab.NOT_EMPTY, tab.NOT_FOCUSED, tab.LAYOUT))
        self.assertEqual(self.sent, [])

    def test_shared_process_uses_isolated_tab_even_when_progress_matches(self):
        self.locks.glob.return_value = [self.new]
        progress = "Last update for the current handoff about the completed work."
        brief = {"source": "old", "progress": [{"text": progress, "source": "old"}]}
        self.assertEqual(self.prepare(brief=brief), tab.BACKGROUND)
        self.frame = (2, [progress[:32], progress[32:], ERROR, EMPTY], [MODEL])
        self.assertEqual(self.prepare(brief=brief), tab.BACKGROUND)
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", brief=brief), tab.BACKGROUND)
        self.assertEqual(self.sent, [])

    def test_another_thread_in_same_process_after_new_never_receives_text(self):
        self.picker = None
        other = Path("01234567-89ab-7000-8000-000000000004.lock")
        self.locks.glob.return_value = [other]

        def change_thread(pid, text):
            self.send(pid, text)
            if self.sent == ["/new", "\r"]:
                self.locks.glob.return_value = [other, self.new]
                self.frame = with_sidebar((2, ["other project", EMPTY], [MODEL]))

        with patch.object(tab, "send", side_effect=change_thread):
            result = tab.switch(42, self.locks, MODEL, "交接内容")
        self.assertNotEqual(result, 0)
        self.assertEqual(self.sent, ["/new", "\r"])

    def test_second_writer_appears_after_paste_cancels_enter(self):
        self.picker = None
        other = Path("01234567-89ab-7000-8000-000000000004.lock")

        def change_thread(pid, text):
            self.send(pid, text)
            if text == QUESTION:
                self.locks.glob.return_value = [self.new, other]

        with patch.object(tab, "send", side_effect=change_thread):
            result = tab.switch(42, self.locks, MODEL, "交接内容", question=QUESTION)
        self.assertEqual(result, tab.HANDOFF_UNCONFIRMED)
        self.assertEqual(self.sent, ["/new", "\r", QUESTION])

    def test_branch_queue_rechecks_exclusive_owner_even_with_a_ready_answer(self):
        other = Path("01234567-89ab-7000-8000-000000000004.lock")
        self.locks.glob.return_value = [self.new, other]
        self.frame = (2, ["branch answer", EMPTY], [MODEL])
        self.assertFalse(tab.submit(42, self.locks, self.new, MODEL, "交接内容", lambda: True))
        self.assertEqual(self.sent, [])
        with patch.object(tab, "codex_owner", side_effect=lambda path: 99 if path == other else 42):
            self.assertTrue(tab.submit(42, self.locks, self.new, MODEL, "交接内容", lambda: True))
        self.assertEqual(self.sent, ["交接内容", "\r"])

    def test_no_repeat_enter_while_picker_still_visible(self):
        def redraw(expected=None):
            if not self.sent:
                return IDLE
            return (6, ["› /new"], []) if len(self.sent) == 1 else (0, PICKER, [])

        with patch.object(tab, "send", side_effect=lambda pid, text: self.sent.append(text)), \
                patch.object(tab, "screen", side_effect=redraw):
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.NEW_THREAD_TIMEOUT)
        self.assertEqual(self.sent, ["/new", "\r", "\r"])


if __name__ == "__main__":
    unittest.main()
