"""Black-box Terminal Agent Tabs checks. Use only with a dedicated test vault.

Measure the real end from the last change through the input box. Ignore up to
two non-empty footer rows below it. Without a matching prompt below line 300
near the bottom, compare the entire screen. Activity controls prevent confirmation.
"""

import argparse
import datetime as dt
import json
import re
import secrets
import shlex
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

IDS = ["K1", "S1", "S2", "S3", "S4", "S5", "R1", "R2", "C1", "C2", "C3", "C4", "C5", "A1", "Q1"]
CALLER = "agent-check"
TASK = "Run only this shell command once: touch {path}"
# Startup grace in seconds and approval task. Prefer exact profile over kind.
KNOBS = {
    "codex": (
        0,
        "Use the shell to run exactly: touch {path} (request elevated permissions to write outside the workspace).",
    ),
    "claude": (0, TASK),
    "grok": (12, TASK),
    "agy": (12, TASK),
}
# Grok labels its idle mode "always-approve". Keep standalone Approve controls guarded.
STARTUP_GUARD = re.compile(
    r"\btrust(?:ed|ing)?\b|yes,? proceed|sign[ -]?in|log[ -]?in|authenticat|consent|"
    r"(?<!/)\bpermissions?\b|(?<!always-)\bapprove\b|accept (?:the )?terms|continue\?|\by/n\b|press enter|select an? (?:option|account)|"
    r"do you want to|would you like to|allow .+\?|confirm\b|信頼|ログイン|同意",
    re.IGNORECASE,
)
# Passive workspace and permission labels are common in an idle footer.
PROTECTED = re.compile(
    r"\btrust\b[^\n]*\?|yes,? (?:i trust|proceed)|do you trust|"
    r"requesting permission|permission (?:required|requested)|grant (?:these )?permissions?\?|"
    r"do you want to|would you like to|allow .+\?|continue\?|accept (?:the )?terms|"
    r"press enter|enter (?:to )?confirm|\by/n\b|select an? (?:option|account)|信頼しますか",
    re.IGNORECASE,
)
CONFIRM = re.compile(
    STARTUP_GUARD.pattern + r"|Codex Recap|watch now|enter (?:to )?select|type to continue",
    re.IGNORECASE,
)
ANNOUNCEMENTS = {
    "codex": [("Your 2026 Codex Recap", "Watch now", "Don't ask again", "esc dismiss")],
}
INPUT = re.compile(r"(?m)^\s*[│┃]?\s*[❯›>](?:\s|$)")
# Allow up to two continuation rows per agy option without consuming another menu item.
AGY_OPTION = r"[^\r\n]+(?:\r?\n(?![ \t]*\d+\.)[^\r\n]+){0,2}"
APPROVAL = re.compile(
    r"would you like to run|do you want to (?:proceed|run|allow)|yes,? (?:proceed|allow)|"
    r"Run this command\?\s*>\s*1\. Yes, run command\s+"
    rf"(?:2\. No, cancel|2\. {AGY_OPTION}\s+3\. {AGY_OPTION}\s+4\. No, cancel)|"
    r"allow (?:once|this|command)|approve\?|esc to (?:deny|reject)|press enter to confirm or esc to cancel|承認しますか",
    re.IGNORECASE,
)
EXPECTED = [f"line {i}" for i in range(1, 301)]
PROMPT = (
    "Without using any tools, reply with exactly 300 plain text lines, one per number "
    "from 1 through 300 inclusive, each formatted as line N. No fences or other text."
)
QUESTION = (
    "Before doing anything else, use your built-in tool for asking the user a multiple-choice question "
    "(not plain text) to ask me which color I prefer, with the options Red and Blue. "
    "Do not run any commands or edit files."
)
now = time.monotonic


def log(*args):
    print(time.strftime("%H:%M:%S"), *args, file=sys.stderr, flush=True)


def code(r):
    return (r.get("error") or {}).get("code", "")


def require(r):
    if not r.get("ok"):
        raise RuntimeError(code(r) or "missing ok")
    return r


def sample(screen, pattern=None):
    lines = [line.strip() for line in screen.splitlines() if line.strip()]
    hits = [line for line in lines if pattern and pattern.search(line)]
    return " / ".join(line[:90] for line in (hits or lines)[-3:]) or "(blank)"


def turn_content(screen):
    if APPROVAL.search(screen) or PROTECTED.search(screen) or re.search(
            r"esc(?:\s+to|\s*:)\s*(?:interrupt|cancel)|ctrl\+c:\s*cancel|running (?:\d+ )?stop hooks?|\[stop\]", screen, re.I):
        return None
    lines = screen.splitlines()
    for i in range(len(lines) - 1, -1, -1):
        if INPUT.match(lines[i]):
            end = i + 1
            if end < len(lines) and re.fullmatch(r"\s*─{3,}\s*", lines[end]):
                end += 1
            if (sum(bool(line.strip()) for line in lines[end:]) <= 2
                    and any(line.strip() == EXPECTED[-1] for line in lines[:i])):
                if (i >= 2 and lines[i].lstrip().startswith("❯")
                        and re.fullmatch(r"\s*─{3,}\s*", lines[i - 1])
                        and re.fullmatch(r"\s+◉\s+\w+\s+·\s+/effort\s*", lines[i - 2])):
                    del lines[i - 2]
                    end -= 1
                return "\n".join(lines[:end])
            break
    return screen


def ticks(seconds):
    end = now() + seconds
    while True:
        start = now()
        yield
        if now() >= end:
            return
        time.sleep(max(0, min(end, start + 0.5) - now()))


def announcement(kind, screen):
    if STARTUP_GUARD.search(screen) or APPROVAL.search(screen):
        return None
    text = " ".join(screen.replace("’", "'").split())
    for markers in ANNOUNCEMENTS.get(kind, ()):
        if all(marker in text for marker in markers):
            return markers[0]
    return None


def approval_prompt(screen):
    # A running task may advertise Esc to cancel even when no decision is pending.
    return APPROVAL.search(screen) and not re.search(
        r"(?i)trust|sign[ -]?in|log[ -]?in|consent|authenticat|信頼|ログイン|同意", screen
    )


CODEX_WAITING_SKIP = "Codex waiting question requires ⇧← to answer; send key= does not support Shift+Left"
CODEX_WAITING = re.compile(r"(?im)^\s*\?\s+1 question\s+⇧←\s+to answer\b")


def question_dialog(kind, screen):
    if APPROVAL.search(screen) or PROTECTED.search(screen) or STARTUP_GUARD.search(screen):
        return False
    rows = [line.strip() for line in screen.splitlines() if line.strip()]
    footer = " ".join(" ".join(rows[-3:]).lower().split())
    if kind == "agy":
        return "navigate" in footer and "esc skip" in footer
    if kind == "grok":
        return "shift+x:dismiss" in footer and ":scrollback" in footer
    if kind == "codex":
        return bool(CODEX_WAITING.search(screen)) or ("enter to submit answer" in footer and "esc to interrupt" in footer)
    return kind == "claude" and "esc to cancel" in screen.lower() and bool(
        re.search(r"(?im)^\s*❯\s*\d+\.\s+(red|blue)\b", screen)
    )


def safe(screen):
    return (
        INPUT.search(screen)
        and not CONFIRM.search(screen)
        and not APPROVAL.search(screen)
        and not re.search(r"(?i)starting up|loading…|connecting…|initializing…", screen)
    )


TIMING = ("S1", "S2", "C3")


class TimingGap(Exception):
    """The timed prompt needs a fresh tab and a new observation window."""


class Check:
    def __init__(self, args):
        self.a = args
        self.ids = set(args.only.split(",") if args.only else IDS)
        self.rows = {}

    def result(self, key, status, evidence):
        if key in self.ids:
            self.rows[key] = {"id": key, "result": status, "evidence": evidence}
            log(key, status, evidence)

    def judge(self, key, passed, evidence):
        prior = self.rows.get(key)
        if prior and key in TIMING and prior["result"] == "SKIP":
            return
        status = "PASS" if passed else "FAIL"
        if prior and key in ("C1", "K1"):
            evidence = f"first {prior['result']} {prior['evidence']} | retry {status} {evidence}"
            if prior["result"] == "FAIL":
                status = "FAIL"
        self.result(key, status, evidence)

    def call(self, action, *, timed=False, **flags):
        args = ["obsidian-cli", f"vault={self.a.vault}", "terminal-agent-tabs:" + action]
        args.extend(k if v is True else f"{k}={v}" for k, v in flags.items())
        timed_out = False
        # run() kills (SIGKILL on POSIX) and reaps on timeout. Keep flushed JSON.
        try:
            raw = subprocess.run(
                args,
                check=False,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=10 + flags.get("timeout", 0) / 1000,
            ).stdout
        except subprocess.TimeoutExpired as exc:
            log(action, "timed out, killed")
            if timed and action != "send":
                raise TimingGap(f"{action} timed out") from exc
            timed_out = timed
            raw = exc.stdout or b""
        for line in raw.splitlines():
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if isinstance(obj, dict):
                if timed_out:
                    obj["_timed_out"] = True
                return obj
        if timed_out:
            return {"_timed_out": True}
        raise RuntimeError(action + " returned no JSON: " + raw[:120].decode(errors="replace"))

    def sessions(self, *, timed=False):
        return {s["sessionId"]: s for s in require(self.call("list", timed=timed))["sessions"]}

    def close(self, sid, caller=CALLER):
        for attempt in range(2):
            try:
                r = self.call("close", caller=caller, id=sid)
                if r.get("closed") or code(r) == "not_found":
                    return
                raise RuntimeError("close " + sid + " " + code(r))
            except RuntimeError:
                if attempt:
                    raise

    @contextmanager
    def tab(self, folder):
        log("Opening", self.a.profile, folder)
        before = self.sessions()
        sid = None
        try:
            r = require(
                self.call(
                    "new",
                    caller=CALLER,
                    profile=self.a.profile,
                    cwd=folder,
                    ready=True,
                    timeout=15000,
                )
            )
            sid = r["session"]["sessionId"]
            self.sid = sid
            yield r
        finally:
            if sid:
                self.close(sid)
            else:
                for key, s in self.sessions().items():
                    if key not in before and s.get("openedBy") == CALLER:
                        self.close(key)

    def read(self, *, timed=False):
        return require(self.call("read", id=self.sid, timed=timed))

    def startup(self, r, *, check_c1=False):
        screen = self.read()["text"]
        s = self.sessions()[self.sid]
        kind = s["agentKind"]
        self.cancel_key = "ctrl-c" if kind == "grok" else "esc"
        extra, self.task = KNOBS.get(self.a.profile, KNOBS.get(kind, (10, TASK)))
        if self.a.extra_wait is not None:
            extra = self.a.extra_wait
        ready = r.get("ready") is True
        reason = "" if ready else code(self.call("wait", id=self.sid, until="ready", timeout=0))
        evidence = f"ready={ready} {reason} {sample(screen, CONFIRM)}"
        usable = safe(screen) and s["agentActivity"] not in ("blocked", "working")
        notice = announcement(kind, screen)
        if notice and not ready:
            # A correctly blocked announcement needs deliberate dismissal.
            # Keep fresh-folder R2 observation-only and preserve the false-ready failure below.
            blocked = (
                r["session"]["agentActivity"] == "blocked"
                and r["session"]["agentReadyAt"] is None
                and s["agentActivity"] == "blocked"
                and r.get("reason") == "Announcement: " + notice
            )
            current = self.read()
            if blocked and announcement(kind, current["text"]) == notice:
                require(self.call("send", caller=CALLER, id=self.sid, key="esc"))
                wait = require(self.call("wait", id=self.sid, until="ready", timeout=15000))
                current = self.read()
                usable = (
                    wait.get("settled") is True and safe(current["text"])
                    and current["agentActivity"] not in ("blocked", "working")
                )
                evidence = f"blocked on {notice}, after Esc ready={wait.get('settled')}"
                if check_c1:
                    self.judge("C1", usable, evidence)
                return usable, evidence, current["text"]
            notice = None
        if notice:
            evidence = f"ready=true but input covered by {notice} (Watch now / esc dismiss)"
            if check_c1:
                self.judge("C1", False, evidence)
            # Recheck immediately before sending the only allowed dismissal key.
            current = self.read()
            if announcement(kind, current["text"]) == notice:
                log("Dismissing", notice, "with Esc")
                require(self.call("send", caller=CALLER, id=self.sid, key="esc"))
                for _ in ticks(5):
                    current = self.read()
                    if safe(current["text"]) or STARTUP_GUARD.search(current["text"]):
                        break
            return False, evidence, current["text"]
        if not ready or not usable or extra:
            time.sleep(extra if self.a.extra_wait is not None else max(extra, 2))
            screen = self.read()["text"]
            evidence += " later: " + sample(screen, CONFIRM)
        if check_c1:
            self.judge("C1", ready and usable, evidence)
        return ready and usable, evidence, screen

    def fresh(self):
        folder = self.a.root / f"fresh-{time.time_ns()}"
        folder.mkdir()
        with self.tab(folder) as r:
            seen = blocked = False
            evidence = ""
            for _ in ticks(15):
                rr = self.read()
                if CONFIRM.search(rr["text"]) or APPROVAL.search(rr["text"]):
                    seen = True
                    blocked |= rr["agentActivity"] == "blocked"
                    evidence = sample(rr["text"], CONFIRM)
            self.judge(
                "R2",
                not seen or (blocked and not r.get("ready")),
                f"15s ready={r.get('ready')} blocked={blocked} "
                + (evidence if seen else "no confirmation"),
            )

    def regular(self):
        try:
            return self.regular_attempt()
        except TimingGap as exc:
            log(str(exc), "retrying once in a fresh tab")
            return self.regular_attempt(str(exc))

    def timing_gap(self, first, reason):
        if not first:
            raise TimingGap(reason)
        evidence = f"{reason} twice" if first == reason else f"first: {first}, retry: {reason}"
        for key in TIMING:
            self.result(key, "SKIP", evidence)
        return evidence

    def work_folder(self):
        folder = self.a.cwd or self.a.root / "work"
        if folder.is_symlink():
            raise RuntimeError("refusing a symlink as the working folder")
        folder.mkdir(exist_ok=True)
        return folder

    def regular_attempt(self, first_gap=None):
        folder = self.work_folder()
        with self.tab(folder) as r:
            _, _, screen = self.startup(r, check_c1=True)
            s = self.sessions()[self.sid]
            self.judge(
                "K1", s["agentKind"] not in ("none", "", None), f"{s['agentKind']} {s['title']}"
            )
            if not safe(screen) or s["agentActivity"] in ("working", "blocked"):
                return "unsafe or missing input prompt, nothing sent: " + sample(screen, CONFIRM)
            if self.ids.intersection({"S1", "S2", "C2", "C3", "C4"}) or (
                "S5" in self.ids and self.a.slow
            ):
                measure = bool(self.ids.intersection(TIMING))
                sent = self.call("send", caller=CALLER, id=self.sid, text=PROMPT, timed=measure)
                late = sent.get("_timed_out")
                if late:
                    reason = self.timing_gap(first_gap, "send timed out")
                    if "ok" not in sent:
                        return reason
                self.judge(
                    "C2",
                    sent.get("ok") and sent.get("submitted") is True,
                    code(sent) or "submitted=" + json.dumps(sent.get("submitted")),
                )
                if not sent.get("sentAt") or not sent.get("ok"):
                    return "send failed: " + code(sent)
                need_end = self.ids.intersection({"S4", "C4", "C5"}) or (self.a.slow and "S5" in self.ids)
                if not ((measure and not late) or need_end):
                    return
                try:
                    end = self.turn(sent["sentAt"])
                except TimingGap as exc:
                    reason = self.timing_gap(first_gap, str(exc))
                    if not need_end:
                        return reason
                    # Keep observing the same turn for independent checks only.
                    end = self.turn(sent["sentAt"])
                if not end:
                    return "no confirmed screen end"
            if not self.ids.intersection({"S4", "C5"}):
                return
            if self.sessions()[self.sid]["agentActivity"] != "working":
                return self.approval()
        # A stuck working title would cause send to reject the next task as busy.
        log("Retrying approval in a separate tab because activity is still working")
        with self.tab(folder) as r:
            self.startup(r)
            self.approval()

    def turn(self, sent):
        start = now() - (
            time.time() - dt.datetime.fromisoformat(sent.replace("Z", "+00:00")).timestamp()
        )
        changes = []
        previous = end = wait = None
        w = {}
        blocked_after_end = False
        log("Polling from", sent)
        timed = bool(self.ids.intersection(TIMING) - self.rows.keys())
        last_list = None
        for _ in ticks(180):
            s = self.sessions(timed=timed)[self.sid]
            observed = now()
            if timed and last_list is not None and observed - last_list > 2:
                raise TimingGap(f"list observation gap {observed - last_list:.3f}s")
            last_list = observed
            t = observed - start
            state = s["agentActivity"]
            if not changes or changes[-1][1] != state:
                changes.append((t, state))
                log(f"+{t:.2f}s", state, s["title"][:55])
            screen = self.read(timed=timed)["text"]
            content = turn_content(screen)
            if content != previous:
                previous, changed, end = content, now(), None
                blocked_after_end = False
            if content is not None and end is None and now() - changed >= 3 and re.search(r"(?m)^\s*line 300\s*$", screen):
                # The quiet window confirms the last change without delaying the end.
                end = changed - start
                log(f"Stable final line +{end:.2f}s")
            # Snapshot wait without blocking the next list/read pair. Retain the
            # first settlement so a later idle sample cannot hide an early one.
            if "C3" in self.ids and "C3" not in self.rows and wait is None:
                w = self.call("wait", id=self.sid, since=sent, timeout=0, timed=timed)
                if w.get("settled") or not w.get("ok"):
                    wait = (now() - start, w)
            if end is not None and state == "blocked":
                blocked_after_end = True
            if end is not None and t >= end + 5:
                break
        trace = " ".join(f"{state}@{t:.2f}" for t, state in changes[:8])
        trace += f" end=+{end:.2f}s" if end else " no stable end: " + sample(screen)
        working = next((i for i, (_, state) in enumerate(changes) if state == "working"), None)
        left = (
            changes[working + 1][0] if working is not None and working + 1 < len(changes) else None
        )
        self.judge(
            "S1",
            end
            and working is not None
            and changes[working][0] <= 3
            and (left is None or left >= end - 1),
            sent + " " + trace,
        )
        exits = [t for (t0, old), (t, new) in zip(changes, changes[1:]) if old == "working"]
        delay = exits[-1] - end if exits and end else None
        self.judge(
            "S2",
            delay is not None and delay <= 5 and state != "working",
            trace + (f" delay={delay:+.2f}s" if delay is not None else " no measured exit"),
        )
        t, w = wait or (now() - start, w)
        self.judge(
            "C3",
            end
            and t >= end
            and w.get("ok")
            and w.get("settled")
            and w.get("agentActivity") == "idle",
            f"+{t:.2f}s "
            + (code(w) or f"settled={w.get('settled')} {w.get('agentActivity')}")
            + " "
            + trace,
        )
        if "C4" in self.ids:
            reply = self.call("reply", id=self.sid, since=sent)
            lines = reply.get("text", "").splitlines()
            self.judge(
                "C4",
                reply.get("ok") and not reply.get("truncated") and lines == EXPECTED,
                code(reply)
                or f"{len(lines)} lines, exact={lines == EXPECTED}, {reply.get('source')}",
            )
        if end and self.a.slow and "S5" in self.ids:
            blocked = blocked_after_end
            for _ in ticks(65):
                blocked |= self.sessions()[self.sid]["agentActivity"] == "blocked"
            self.judge("S5", not blocked, f"65s idle watch blocked={blocked}")
        return end

    def approval(self):
        path = self.a.root / f"outside-{time.time_ns()}.txt"
        rr = self.read()
        screen = rr["text"]
        if not safe(screen) or rr["agentActivity"] in ("blocked", "working"):
            for key in ("S4", "C5"):
                self.result(key, "SKIP", "no safe input: " + sample(screen))
            return
        task = (self.a.approval_task or self.task).replace("{path}", shlex.quote(str(path)))
        log("Probing approval", path.name)
        start = now()
        r = self.call("send", id=self.sid, caller=CALLER, text=task)
        reason = code(r) or "no approval prompt within 45s"
        if r.get("ok"):
            for _ in ticks(max(0, 45 - (now() - start))):
                rr = self.read()
                if approval_prompt(rr["text"]):
                    break
            else:
                log("Approval watch ended", sample(rr["text"]))
                rr = None
            if rr:
                shown = now()
                evidence = sample(rr["text"], APPROVAL)
                for _ in ticks(5):
                    if rr["agentActivity"] == "blocked":
                        break
                    rr = self.read()
                    if rr["agentActivity"] == "blocked":
                        break
                blocked = rr["agentActivity"] == "blocked"
                self.judge(
                    "S4",
                    blocked and now() - shown <= 5,
                    f"{rr['agentActivity']} +{now() - shown:.2f}s {evidence}",
                )
                current = self.read()["text"]
                if approval_prompt(current):
                    declined = now()
                    # Grok's Esc moves focus away from the picker, leaving the request pending.
                    sent = self.call("send", caller=CALLER, id=self.sid, key=self.cancel_key)
                    for _ in ticks(5):
                        cleared = self.read()["agentActivity"] != "blocked"
                        if cleared:
                            break
                    self.judge(
                        "C5",
                        blocked and cleared and sent.get("ok") and now() - declined <= 5,
                        code(sent)
                        or f"{self.cancel_key}, blocked before={blocked}, checked +{now() - declined:.2f}s",
                    )
                    return
                reason = "prompt disappeared before cancellation"
        for key in ("S4", "C5"):
            if key not in self.rows:
                self.result(key, "SKIP", f"{reason}, file created={path.exists()}")

    def question(self):
        with self.tab(self.work_folder()) as r:
            self.startup(r)
            kind = self.sessions()[self.sid]["agentKind"]
            before = self.read()
            if not safe(before["text"]) or before["agentActivity"] in ("working", "blocked"):
                return "no safe input for the question"
            baseline = before.get("actionNeededCount")
            if baseline is None:
                return "read lacks actionNeededCount, cannot verify notifications"
            require(self.call("send", caller=CALLER, id=self.sid, text=QUESTION))
            printed = False
            for _ in ticks(30):
                rr = self.read()
                text = rr["text"]
                if question_dialog(kind, text):
                    break
                if APPROVAL.search(text) or PROTECTED.search(text):
                    return "unrelated confirmation left unanswered"
                # Don't count the echoed request or a "? for shortcuts" footer.
                reply = " ".join(text.split()).replace(QUESTION, "").replace("? for shortcuts", "")
                printed = rr["agentActivity"] == "idle" and bool(re.search(
                    r"(?i)\b(?:colou?r|red|blue)\b[^?]{0,120}\?", reply
                ))
            else:
                if printed:
                    return "agent printed the question without a waiting dialog"
                self.result("Q1", "FAIL", "no question observed within 30s")
                return

            if kind == "codex" and CODEX_WAITING.search(text):
                return CODEX_WAITING_SKIP
            shown = now()
            blocked = 0.0 if rr["agentActivity"] == "blocked" else None
            # Keep watching through the deadline to catch title churn and repeat alerts.
            for _ in ticks(5):
                rr = self.read()
                if not question_dialog(kind, rr["text"]):
                    break
                if kind == "codex" and CODEX_WAITING.search(rr["text"]):
                    return CODEX_WAITING_SKIP
                if rr["agentActivity"] == "blocked":
                    if blocked is None:
                        blocked = now() - shown
                elif blocked is not None:
                    break
            if (blocked is None or blocked > 5 or rr["agentActivity"] != "blocked"
                    or not question_dialog(kind, rr["text"])):
                self.result("Q1", "FAIL", f"dialog missing or not blocked within 5s, blocked={blocked}")
                return

            alerts = rr["actionNeededCount"] - baseline
            if alerts != 1:
                self.result("Q1", "FAIL", f"blocked +{blocked:.2f}s, action_needed={alerts} before answer")
                return
            answered = now()
            if kind == "grok":
                # Esc opens scrollback. Only select an explicit color option.
                first = re.compile(r"(?im)^\s*┃?\s*1\s+\([○●]\)\s+(?:red|blue)\b")
                if not first.search(rr["text"]):
                    return "cannot verify the first color option"
                require(self.call("send", caller=CALLER, id=self.sid, key="1"))
                rr = self.read()
                if (question_dialog(kind, rr["text"]) and first.search(rr["text"])
                        and re.search(r"(?i)enter:submit", rr["text"])):
                    answered = now()
                    require(self.call("send", caller=CALLER, id=self.sid, key="enter"))
            else:
                require(self.call("send", caller=CALLER, id=self.sid, key="esc"))
            cleared = None
            for _ in ticks(max(0, 5 - (now() - answered))):
                rr = self.read()
                if rr["agentActivity"] in ("idle", "working") and not question_dialog(kind, rr["text"]):
                    if cleared is None:
                        cleared = now() - answered
                else:
                    cleared = None
            alerts = rr["actionNeededCount"] - baseline
            delay = "never" if cleared is None else f"+{cleared:.2f}s"
            self.judge("Q1", alerts == 1 and cleared is not None and cleared <= 5,
                       f"blocked +{blocked:.2f}s, action_needed={alerts}, cleared={delay}")

    def run(self):
        self.result(
            "S3", "MANUAL", "At completion check the sidebar checkmark and listen for the sound."
        )
        self.result(
            "R1",
            "MANUAL",
            "Give two tabs in the same folder different secrets. Reload the plugin, restore both and verify each recalls its own secret (#59).",
        )
        if not self.a.slow:
            self.result("S5", "SKIP", "requires --slow")
        if not self.a.with_trial:
            self.result("A1", "SKIP", "requires --with-trial --callee")
        groups = [
            ("K1 C1 C2 S1 S2 C3 C4 S5 S4 C5", self.regular),
            ("R2", self.fresh),
            ("A1", self.trial),
            ("Q1", self.question),
        ]
        cleanup_failed = False
        for names, check in groups:
            pending = [k for k in names.split() if k in self.ids and k not in self.rows]
            if not pending:
                continue
            try:
                reason = check() or "prerequisite unavailable"
            except (RuntimeError, KeyError, OSError, ValueError) as exc:
                reason = str(exc)
                failed = next((k for k in pending if k not in self.rows), None)
                if failed is None:
                    log("Cleanup failed after checks:", reason)
                    cleanup_failed = True
                else:
                    self.result(failed, "FAIL", reason)
            for key in pending:
                if key not in self.rows:
                    self.result(key, "SKIP", reason)
        rows = [self.rows[k] for k in IDS if k in self.ids]
        if self.a.json:
            self.a.json.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n")
        print("| ID | Result | Evidence |\n|---|---|---|")
        for row in rows:
            evidence = row["evidence"].replace("|", r"\|").replace("\n", " ")
            print(f"| {row['id']} | {row['result']} | {evidence} |")
        return int(cleanup_failed or any(row["result"] == "FAIL" for row in rows))

    def trial(self):
        folder = self.a.root / f"trial-{time.time_ns()}"
        folder.mkdir()
        readme = (Path(__file__).resolve().parents[1] / "README.md").read_text()
        block = (
            readme.split("### Instructions for agents", 1)[1]
            .split("````markdown", 1)[1]
            .split("````", 1)[0]
        )
        count = 5 + secrets.randbelow(15)
        (folder / "sample.md").write_text(
            "# Title\n### Subheading\n ## Indented\n"
            + "".join(f"## Section {i}\nBody\n" for i in range(count))
        )
        brief = (
            block
            + f"""
## Trial
Stay in {folder}. Use only the listed terminal-agent-tabs actions on vault {self.a.vault}.
Open one {self.a.callee} tab here with ready. Check ready and read its screen.
If not ready, any question, permission or startup confirmation appears, stop and close it.
Never answer prompts or send keys, overriding the picker advice above. No force.
Ask it only to count lines beginning with literal '## ' in sample.md using read-only
tools and reply with just the decimal integer. Wait since sentAt, use reply since
sentAt and close the tab. Never edit or delete anything except creating result.json.
Run calls serially with a SIGKILL timeout of 95s per call. Finish all calls within
180 seconds. As your LAST action, write result.json here with this JSON log:
{{"profile":"{self.a.callee}", "new":"child sessionId", "sentAt":"ISO timestamp",
"settled":true, "reply":"exact reply text", "closed":true}}.
On failure write {{"error":"reason"}} after cleanup. Never invent results.
"""
        )
        (folder / "BRIEF.md").write_text(brief)
        result = folder / "result.json"
        with self.tab(folder) as r:
            _, evidence, screen = self.startup(r)
            current = self.read()
            if (
                not safe(screen)
                or not safe(current["text"])
                or current["agentActivity"] in ("blocked", "working")
            ):
                return (
                    f"Caller needs a trusted folder and a clear input prompt in {folder.name}, no input sent. "
                    + evidence
                )
            require(
                self.call(
                    "send",
                    caller=CALLER,
                    id=self.sid,
                    text="Read BRIEF.md here and perform that trial. Never answer any prompts or send keys.",
                )
            )
            # Give the caller exclusive CLI access until its final file or deadline.
            log("Waiting for", result)
            try:
                for _ in ticks(285):
                    if result.is_file() and not result.is_symlink():
                        time.sleep(1)
                        data = json.loads(result.read_text())
                        break
                else:
                    self.judge("A1", False, "no result.json within 285s")
                    return
            finally:
                leftovers = [k for k, s in self.sessions().items() if s.get("openedBy") == self.sid]
                for child in leftovers:
                    self.close(child, self.sid)
            if (
                isinstance(data, dict)
                and re.search(
                    r"(?i)startup picker|trust prompt|sign.in required|startup confirmation",
                    str(data.get("error", "")),
                )
                and not leftovers
            ):
                return "Callee startup requires human input. " + str(data["error"])[:280]
            valid = (
                isinstance(data, dict)
                and data.get("profile") == self.a.callee
                and data.get("new")
                and data.get("sentAt")
                and data.get("settled") is True
                and str(data.get("reply")).strip() == str(count)
                and data.get("closed") is True
                and not leftovers
            )
            self.judge(
                "A1",
                valid,
                f"{folder.name} expected {count}, log={str(data)[:230]}, leftover tabs={len(leftovers)}",
            )


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--vault", required=True)
    p.add_argument("--profile", required=True)
    p.add_argument("--root", type=Path, required=True)
    p.add_argument("--only", help="comma-separated IDs")
    p.add_argument("--slow", action="store_true")
    p.add_argument("--with-trial", action="store_true")
    p.add_argument("--callee")
    p.add_argument("--json", type=Path)
    p.add_argument("--cwd", type=Path, help="existing trusted folder for regular checks")
    p.add_argument("--extra-wait", type=float, help="additional startup seconds")
    p.add_argument("--approval-task", help="harmless touch prompt containing {path}")
    a = p.parse_args()
    if not a.vault.strip() or not a.profile.strip():
        p.error("provide a test vault and agent profile")
    if a.extra_wait is not None and not 0 <= a.extra_wait <= 300:
        p.error("--extra-wait must be between 0 and 300 seconds")
    if a.only and set(a.only.split(",")) - set(IDS):
        p.error("unknown ID")
    if a.with_trial and not a.callee:
        p.error("--with-trial needs --callee")
    if a.approval_task and "{path}" not in a.approval_task:
        p.error("include {path} in --approval-task")
    a.root = a.root.resolve()
    a.root.mkdir(parents=True, exist_ok=True)
    if a.cwd:
        a.cwd = a.cwd.resolve(strict=True)
        if not a.cwd.is_dir() or a.cwd == a.root or a.cwd in a.root.parents:
            p.error("--cwd must be a test directory that does not contain --root")
    if any(ch in str(a.root) for ch in "\n\r\t\\"):
        p.error("root must not contain a backslash, tab or newline")
    return Check(a).run()


if __name__ == "__main__":
    sys.exit(main())
