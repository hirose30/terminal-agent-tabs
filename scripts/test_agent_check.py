"""Replay agent-check's screen measurements without invoking Obsidian."""

import json
import runpy
import subprocess
from tempfile import TemporaryDirectory
from contextlib import contextmanager, nullcontext
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

Check = runpy.run_path(str(Path(__file__).with_name("agent-check.py")))["Check"]


class QuestionDialog(unittest.TestCase):
    agy = "Question 1/1: Which color do you prefer?\n> 1. Red\n  2. Blue\n↑/↓ Navigate · enter Select · esc Skip\nesc to cancel"
    grok = "◆ Waiting for answers: Which color do you prefer?\n┃ 1 (○) Red\n┃ 2 (○) Blue\n┃ Enter:submit\nTab:next answer │ Esc:scrollback │ Shift+x:dismiss"
    grok_idle = (
        "Hooks loaded with 22 errors\nDeny rule ... isn't enforced\n"
        "╭────────────────────────────────────────────────────╮\n"
        "│ ❯                                                  │\n"
        "╰──────────────── Grok 4.7 (high) · always-approve ──╯\n"
        "Shift+Tab:mode  │  Ctrl+x:shortcuts         [unified]"
    )
    printed = "Which color do you prefer, Red or Blue?\n› Ask Codex to do anything"

    def replay(self, kind, dialog, block=1, alerts=1, clear=1, replacement=None, duplicate=False, idle="❯"):
        with TemporaryDirectory() as root:
            check = Check(SimpleNamespace(only="Q1", cwd=Path(root), slow=False, with_trial=False, json=None))
            check.sid = "tab"
            check.tab = lambda folder: nullcontext({})
            check.startup = lambda r: (True, "", "❯")
            check.sessions = lambda: {"tab": {"agentKind": kind, "agentActivity": "idle"}}
            self.t = 0
            keys = []

            def ticks(seconds):
                start = self.t
                while self.t <= start + seconds:
                    yield
                    self.t += 0.5

            def send(action, **flags):
                self.assertEqual(action, "send")
                if "key" in flags:
                    keys.append(flags["key"])
                    self.answered = self.t
                else:
                    self.assertIn("options Red and Blue", flags["text"])
                return {"ok": True}

            def read():
                if not check.call.called:
                    return {"text": idle, "agentActivity": "idle", "actionNeededCount": 2}
                answered = keys and keys[-1] in ("esc", "enter")
                gone = answered and self.t - self.answered >= clear
                state = "idle" if gone or dialog == self.printed else "blocked" if self.t >= block else "working"
                text = "❯" if gone else replacement if replacement and self.t >= 2 else dialog
                count = alerts if self.t >= block else 0
                if duplicate and gone:
                    count += 1
                return {"text": text, "agentActivity": state, "actionNeededCount": 2 + count}

            check.call = Mock(side_effect=send)
            check.read = read
            with patch.dict(Check.call.__globals__, ticks=ticks, now=lambda: self.t, log=lambda *args: None), patch("builtins.print"):
                check.run()
            return check.rows["Q1"], keys

    def test_question_and_clear(self):
        for kind, dialog, keys in [("agy", self.agy, ["esc"]), ("grok", self.grok, ["1", "enter"])]:
            with self.subTest(kind=kind):
                row, sent = self.replay(kind, dialog)
                self.assertEqual(row["result"], "PASS", row)
                self.assertEqual(sent, keys)

    def test_grok_passive_mode_label_allows_question(self):
        row, keys = self.replay("grok", self.grok, idle=self.grok_idle)
        self.assertEqual(row["result"], "PASS", row)
        self.assertEqual(keys, ["1", "enter"])

    def test_grok_mode_label_does_not_hide_confirmation(self):
        for prompt in ("Approve", "Approve?", "Do you trust this workspace?", "Sign in", "Requesting permission for: pwd"):
            with self.subTest(prompt=prompt):
                row, keys = self.replay("grok", self.grok, idle=prompt + "\n" + self.grok_idle)
                self.assertEqual(row["result"], "SKIP", row)
                self.assertIn("no safe input", row["evidence"])
                self.assertEqual(keys, [])

    def test_esc_for_claude_at_five_second_boundary(self):
        row, keys = self.replay("claude", "Which color?\n❯ 1. Red\n  2. Blue\nEsc to cancel", block=5, clear=5)
        self.assertEqual(row["result"], "PASS", row)
        self.assertEqual(keys, ["esc"])

    def test_question_timing_and_notification_failures(self):
        for kwargs in ({"block": 5.5}, {"alerts": 0}, {"alerts": 2}, {"duplicate": True}, {"clear": 5.5}):
            with self.subTest(kwargs=kwargs):
                row, _ = self.replay("agy", self.agy, **kwargs)
                self.assertEqual(row["result"], "FAIL", row)

    def test_codex_waiting_question_skips_without_escape(self):
        dialog = "? Which color do you prefer? • Red • Blue\n? 1 question ⇧← to answer"
        row, keys = self.replay("codex", dialog)
        self.assertEqual(row["result"], "SKIP", row)
        self.assertIn("⇧←", row["evidence"])
        self.assertEqual(keys, [])

    def test_codex_plan_question_still_uses_escape(self):
        dialog = "Question 1/1\nWhich color?\nEnter to submit answer · Esc to interrupt"
        row, keys = self.replay("codex", dialog)
        self.assertEqual(row["result"], "PASS", row)
        self.assertEqual(keys, ["esc"])

    def test_plain_question_skips_without_answer(self):
        row, keys = self.replay("codex", self.printed)
        self.assertEqual(row["result"], "SKIP")
        self.assertIn("without a waiting dialog", row["evidence"])
        self.assertEqual(keys, [])

    def test_never_answers_a_replacement_permission(self):
        row, keys = self.replay("grok", self.grok, replacement="Requesting permission for: pwd\n" + self.grok)
        self.assertNotEqual(row["result"], "PASS")
        self.assertEqual(keys, [])


class Approval(unittest.TestCase):
    wrapped = """Requesting permission for:
   touch
/Users/…/work/agent-chec
k/outside-1797813548119966000.txt
Run this command?
> 1. Yes, run command
  2. Yes, and always allow in this conversation for commands that start with
'touch'
  3. Yes, and always allow for commands that start with 'touch' (Persist to
settings.json)
  4. No, cancel
  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command
esc to cancel                                accept-edits · Gemini Neon · medium
                                                    ⚑ 1 needs you · alt+[ agents"""

    def test_wrapped_agy_approval(self):
        self.replay(self.wrapped)

    def test_agy_approval_does_not_span_unrelated_rows(self):
        approval_prompt = Check.approval.__globals__["approval_prompt"]
        for extra in ["first\nsecond\n", "5. Unrelated item\n"]:
            with self.subTest(extra=extra):
                self.assertFalse(approval_prompt(self.wrapped.replace("  3. Yes", extra + "  3. Yes")))

    def test_agy_approval_after_long_thinking(self):
        for options in ["2. No, cancel", "2. Always allow\n  3. Allow for session\n  4. No, cancel"]:
            with self.subTest(options=options):
                self.replay("Requesting permission for:\n touch marker\nRun this command?\n> 1. Yes, run command\n  "
                            + options + "\n↑/↓ Navigate · tab Amend · ctrl+g edit/expand command\nesc to cancel")

    def replay(self, dialog):
        with TemporaryDirectory() as root:
            check = Check(SimpleNamespace(only="S4,C5", root=Path(root), approval_task=None))
            check.sid, check.task, check.cancel_key = "tab", "Touch {path}", "esc"
            self.t = 0

            def ticks(seconds):
                start = self.t
                while self.t <= start + seconds:
                    yield
                    self.t += 1

            def read():
                if check.call.call_count == 1:
                    if self.t < 44:
                        return {"text": "Thinking… esc to cancel", "agentActivity": "working"}
                    return {"text": dialog, "agentActivity": "blocked"}
                return {"text": ">", "agentActivity": "idle"}

            check.call = Mock(return_value={"ok": True})
            check.read = read
            with patch.dict(Check.call.__globals__, ticks=ticks, now=lambda: self.t, log=lambda *args: None):
                check.approval()
            for key in ("S4", "C5"):
                self.assertEqual(check.rows[key]["result"], "PASS", check.rows)
            self.assertEqual(check.call.call_args.kwargs["key"], "esc")


class EndMeasurement(unittest.TestCase):
    def replay(self, first, last, change=2):
        check = Check(SimpleNamespace(only="C3", slow=False))
        check.sid = "tab"

        def ticks(seconds):
            for i in range(20):
                self.t = i * 0.5
                yield

        def screen(*, timed):
            if self.t < 1:
                return {"text": "line 299"}
            return {"text": first if self.t < change else last}

        check.read = screen
        check.sessions = lambda *, timed: {"tab": {"agentActivity": "working" if self.t < 1.5 else "idle", "title": ""}}
        check.call = lambda *args, **kwargs: {"ok": True, "settled": self.t >= 1.5, "agentActivity": "idle"}
        self.t = 0
        with patch.dict(Check.turn.__globals__, now=lambda: self.t, ticks=ticks,
                        time=SimpleNamespace(time=lambda: 0), log=lambda *args: None):
            end = check.turn("1970-01-01T00:00:00+00:00")
        return end, check.rows["C3"]["result"]

    def test_footer_refresh_does_not_move_end(self):
        for layout in [
            "────\n❯\n────\n  ◆ccpr|Opus 5.5(xhigh)|agent-check|●10%\n  ⏵⏵ auto mode on",
            "› Ask Codex to do anything\n\n  GPT · Context 10% used\n  ← for agents · ? for shortcuts",
            "│ ❯     │\n╰── Grok 10% ─╯\nShift+Tab:mode  │  Ctrl+x:shortcuts",
            "────\n>\n────\n? for shortcuts   auto · Gemini 10%",
        ]:
            with self.subTest(layout=layout):
                frame = "line 300\nWorked for 7s · done\n" + layout
                self.assertEqual(self.replay(frame, frame.replace("10%", "11%")), (1, "PASS"))

    def test_passive_status_is_not_an_activity_control(self):
        for status in ["trusted workspace", "permissions: default"]:
            frame = "line 300\n────\n❯\n────\n" + status
            with self.subTest(status=status):
                self.assertEqual(self.replay(frame, frame), (1, "PASS"))

    def test_claude_effort_badge(self):
        composer = "────\n❯\n────\n10%"
        badge = "                     ◉ xhigh · /effort\n"
        frame = "line 300\nWorked for 7s\n"
        self.assertEqual(self.replay(frame + badge + composer, frame + composer, 5), (1, "PASS"))
        self.assertEqual(self.replay(frame + composer, frame + badge + composer), (1, "PASS"))
        self.assertEqual(self.replay(frame + badge + composer, frame + "new output\n" + composer), (2, "FAIL"))

    def test_activity_footer_delays_end(self):
        frame = "line 300\n────\n>\n────\n"
        for control in ["esc to cancel", "Esc to interrupt", "Ctrl+c:cancel", "Running 5 stop hooks…", "Approve?"]:
            with self.subTest(control=control):
                self.assertEqual(self.replay(frame + control, frame + "? for shortcuts"), (2, "FAIL"))

    def test_long_running_control_cannot_confirm_end(self):
        frame = "line 300\n────\n>\n────\n"
        self.assertEqual(self.replay(frame + "esc to cancel", frame + "? for shortcuts", 5), (5, "FAIL"))
        self.assertEqual(self.replay(frame + "esc to cancel", frame + "esc to cancel"), (None, "FAIL"))

    def test_revises_provisional_end_after_late_output(self):
        self.assertEqual(self.replay("line 300", "line 300\nWorked for 5s", 5), (5, "FAIL"))

    def test_approval_with_trust_footer(self):
        frame = "line 300\n────\n>\n────\n"
        for control in ["Approve?\ntrusted workspace", "Do you trust this workspace?"]:
            with self.subTest(control=control):
                self.assertEqual(self.replay(frame + control, frame + "? for shortcuts", 5), (5, "FAIL"))

    def test_grok_colon_cancel(self):
        frame = "line 300\n│ ❯     │\n╰── Grok ─╯\n"
        self.assertEqual(self.replay(frame + "Esc:cancel", frame + "Ctrl+x:shortcuts", 5), (5, "FAIL"))

    def test_old_prompt_above_answer_does_not_mask_output(self):
        partial = "❯ print 300 lines\nline 299"
        self.assertEqual(self.replay(partial, partial + "\nline 300"), (2, "FAIL"))

    def test_late_content_still_fails(self):
        for suffix in ["", "\n────\n❯\n────\n  ◆ccpr|10%\n  ⏵⏵ auto mode on"]:
            self.assertEqual(self.replay("line 300" + suffix, "line 300\nWorked for 7s · done" + suffix),
                             (2, "FAIL"))


class TimedTurn(unittest.TestCase):
    def replay(self, attempts, reply=False):
        with TemporaryDirectory() as root:
            only = "S1,S2,C3,C2,K1" + (",C4" if reply else "")
            check = Check(SimpleNamespace(only=only, slow=False, with_trial=False,
                                          json=None, cwd=Path(root), vault="tat-uat", profile="claude"))
            check.startup = Mock(return_value=(True, "", "❯"))
            lifecycle = []
            sid = None
            elapsed = 0
            polling = False
            stalled = set()

            def ticks(seconds):
                nonlocal elapsed
                for i in range(16):
                    elapsed = i * 0.5
                    if i and isinstance(attempts[sid], float):
                        elapsed += attempts[sid] - 0.5
                    yield

            def run(args, **kwargs):
                nonlocal sid, polling, elapsed
                action = args[2].split(":")[-1]
                result = {"ok": True}
                if action == "new":
                    sid = len(lifecycle) // 2
                    lifecycle.append(("open", sid))
                    result["session"] = {"sessionId": str(sid)}
                elif action == "close":
                    lifecycle.append(("close", sid))
                    polling = False
                    result["closed"] = True
                elif action == "send":
                    elapsed = 0
                    polling = True
                    result.update(submitted=True, sentAt="1970-01-01T00:00:00Z")
                elif action == "list":
                    state = "working" if polling and elapsed < 1 else "idle"
                    result["sessions"] = [{"sessionId": str(sid), "agentKind": "claude",
                                           "title": "", "agentActivity": state}]
                elif action == "read":
                    result["text"] = "line 299" if elapsed < 1 else "line 300"
                elif action == "wait":
                    result.update(settled=elapsed >= 1, agentActivity="idle")
                elif action == "reply":
                    result["text"] = "\n".join(f"line {i}" for i in range(1, 301))
                else:
                    self.fail(action)
                raw = json.dumps(result).encode()
                if polling and sid not in stalled and attempts[sid] in (action, action + "-empty"):
                    stalled.add(sid)
                    raise subprocess.TimeoutExpired(action, 10, output=raw if attempts[sid] == action else b"")
                return SimpleNamespace(stdout=raw)

            with patch.object(subprocess, "run", side_effect=run), patch("builtins.print"), \
                    patch.dict(Check.call.__globals__, now=lambda: elapsed, ticks=ticks,
                               time=SimpleNamespace(time=lambda: 0), log=lambda *args: None):
                self.assertEqual(check.run(), 0)
            self.assertEqual(lifecycle, [(event, i) for i in range(len(attempts)) for event in ("open", "close")])
            self.assertEqual(check.rows["C2"]["result"], "PASS")
            if reply:
                self.assertEqual(check.rows["C4"]["result"], "PASS")
            return [check.rows[key] for key in ("S1", "S2", "C3")]

    def test_fresh_retry_after_list_hang(self):
        for stall in ("list", "list-empty", "read", "wait", 2.01):
            with self.subTest(stall=stall):
                for row in self.replay([stall, None]):
                    self.assertEqual(row["result"], "PASS")

    def test_second_stall_skips_timing(self):
        for stalls, reason in [(["list", "list"], "list timed out"), (["send", "read-empty"], "read timed out"),
                               (["wait", 2.01], "gap"), ([2.01, "send"], "send timed out")]:
            with self.subTest(stalls=stalls):
                for row in self.replay(stalls):
                    self.assertEqual(row["result"], "SKIP")
                    self.assertIn(reason, row["evidence"])

    def test_second_list_hang_keeps_reply_check_on_retry_tab(self):
        for row in self.replay(["list", "list-empty"], reply=True):
            self.assertEqual(row["result"], "SKIP")
            self.assertIn("list timed out twice", row["evidence"])

    def test_two_second_gap_is_allowed(self):
        for row in self.replay([2.0]):
            self.assertEqual(row["result"], "PASS")


class SendTimeout(unittest.TestCase):
    def exercise(self, twice, output, startup=(True, True)):
        with TemporaryDirectory() as root:
            check = Check(SimpleNamespace(only="S1,S2,C3,C2,C1,K1", slow=False, cwd=Path(root), vault="tat-uat"))
            lifecycle = []

            @contextmanager
            def tab(folder):
                check.sid = str(len(lifecycle))
                lifecycle.append("open " + check.sid)
                try:
                    yield {}
                finally:
                    lifecycle.append("close " + check.sid)

            check.tab = tab

            def start(r, check_c1):
                attempt = len(lifecycle) // 2
                check.judge("C1", startup[attempt], f"startup {attempt + 1}")
                return startup[attempt], "", "❯"

            check.startup = Mock(side_effect=start)
            check.sessions = lambda: {check.sid: {"agentKind": "grok", "title": "", "agentActivity": "idle"}}
            check.turn = Mock(return_value=5)
            sent = b'{"ok":true,"submitted":true,"sentAt":"on-time"}'
            timeout = subprocess.TimeoutExpired("send", 10, output=output)
            with patch.object(subprocess, "run", side_effect=[timeout, timeout if twice else SimpleNamespace(stdout=sent)]), \
                    patch.dict(Check.call.__globals__, log=lambda *args: None):
                check.regular()
            self.assertEqual(lifecycle, ["open 0", "close 0", "open 2", "close 2"])
            self.assertEqual(check.startup.call_count, 2)
            self.assertEqual(check.rows["C1"]["result"], "PASS" if all(startup) else "FAIL")
            self.assertIn("first PASS grok", check.rows["K1"]["evidence"])
            self.assertIn("retry PASS grok", check.rows["K1"]["evidence"])
            for attempt in ["startup 1", "startup 2"]:
                self.assertIn(attempt, check.rows["C1"]["evidence"])
            if twice:
                check.turn.assert_not_called()
                for key in ["S1", "S2", "C3"]:
                    check.judge(key, False, "late timing")
                    self.assertEqual(check.rows[key]["result"], "SKIP")
                    self.assertIn("timed out", check.rows[key]["evidence"])
            else:
                check.turn.assert_called_once_with("on-time")
                self.assertEqual(check.rows["C2"]["result"], "PASS")

    def test_retry_cleanup_failure_preserves_timing_skips(self):
        with TemporaryDirectory() as root:
            check = Check(SimpleNamespace(only="S1,S2,C3", slow=False, with_trial=False, json=None,
                                          cwd=Path(root), profile="grok"))
            check.sessions = lambda: {sid: {"agentKind": "grok", "title": "", "agentActivity": "idle"}
                                      for sid in ("first", "retry")}
            check.startup = Mock(return_value=(True, "", "❯"))
            check.call = Mock(side_effect=[
                {"ok": True, "session": {"sessionId": "first"}}, {"_timed_out": True}, {"closed": True},
                {"ok": True, "session": {"sessionId": "retry"}}, {"_timed_out": True},
                RuntimeError("close retry failed"), RuntimeError("close retry failed"),
            ])
            log = Mock()
            with patch.dict(Check.call.__globals__, log=log), patch("builtins.print"):
                self.assertEqual(check.run(), 1)
            for key in ("S1", "S2", "C3"):
                self.assertEqual(check.rows[key]["result"], "SKIP")
                self.assertIn("timed out twice", check.rows[key]["evidence"])
            self.assertIn("close retry failed", str(log.call_args))

    def test_startup_failure_on_either_attempt_survives_retry(self):
        for startup in [(True, False), (False, True)]:
            with self.subTest(startup=startup):
                self.exercise(False, b"", startup)

    def test_fresh_retry_and_skip_after_second_hang(self):
        for twice in [False, True]:
            for output in [b'{"ok":true,"submitted":true,"sentAt":"late"}', b""]:
                with self.subTest(twice=twice, output=output):
                    self.exercise(twice, output)


if __name__ == "__main__":
    unittest.main()
