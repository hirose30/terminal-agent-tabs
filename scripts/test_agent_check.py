"""Replay agent-check's screen measurements without invoking Obsidian."""

import runpy
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

Check = runpy.run_path(str(Path(__file__).with_name("agent-check.py")))["Check"]


class EndMeasurement(unittest.TestCase):
    def replay(self, first, last, change=2):
        check = Check(SimpleNamespace(only="C3", slow=False))
        check.sid = "tab"

        def ticks(seconds):
            for i in range(20):
                self.t = i * 0.5
                yield

        def screen():
            if self.t < 1:
                return {"text": "line 299"}
            return {"text": first if self.t < change else last}

        check.read = screen
        check.sessions = lambda: {"tab": {"agentActivity": "working" if self.t < 1.5 else "idle", "title": ""}}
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


if __name__ == "__main__":
    unittest.main()
