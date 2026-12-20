#!/usr/bin/env python3
"""
Hook relay for Claude Code, Grok and agy → Obsidian plugin.
Reads JSON from stdin,
adds the hook type, and appends to a JSONL file.

Usage: python3 hook-relay.py <hook_type> <output_file> [--tat-session <id>]

--tat-session embeds the plugin-side session id as tat_session_id, so the
plugin can link the event to its tab deterministically even when Claude's
own session_id differs (e.g. resumed sessions fork to a new id). Omitting
it keeps the legacy output format.
"""

import sys
import json
import os
import time
import re


def grok_answer(data):
    text = data.get("lastAssistantMessage", data.get("last_assistant_message"))
    # Grok clips Stop messages after 32768 characters. The unified TUI
    # includes a JSONL transcript with the complete final assistant row.
    clipped = re.search(r"… \[\+\d+ chars\]$", text or "")
    if text and not clipped:
        return text
    filename = data.get("transcriptPath") or data.get("transcript_path")
    session = data.get("sessionId") or data.get("session_id")
    if not filename or not session or os.path.basename(filename) != session + ".jsonl":
        return text
    try:
        with open(filename, "rb") as transcript:
            transcript.seek(max(0, os.fstat(transcript.fileno()).st_size - 8 * 1024 * 1024))
            row = json.loads(transcript.read().rstrip().rsplit(b"\n", 1)[-1])
        content = row["message"]["content"]
        if row["role"] == "assistant" and all(part["type"] == "text" for part in content):
            full = "".join(part["text"] for part in content)
            if not clipped or full.startswith(text[:clipped.start()].rstrip()):
                return full
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return text


def grok_event(data):
    # Do not copy user prompts, tool arguments or error details into the log.
    event = data.get("hook_event_name")
    if not event:
        event = "".join(word.title() for word in data.get("hookEventName", "").split("_"))
    if data.get("subagentType") or data.get("agent_type"):
        return None
    result = {"hook_event_name": event, "session_id": data.get("sessionId") or data.get("session_id")}
    expected = os.getenv("TAT_GROK_ID")
    if expected and expected != result["session_id"]:
        return None
    if event == "Stop":
        if data.get("reason", "end_turn") != "end_turn" or os.getenv("TAT_GROK_STOP") == "0":
            return None
        result["lastAssistantMessage"] = grok_answer(data)
    elif event == "Notification":
        kind = data.get("notificationType") or data.get("notification_type")
        if kind != "permission_prompt" or os.getenv("TAT_GROK_NOTIFY") == "0":
            return None
        result["notificationType"] = kind
    return result


def main():
    logged_at = int(time.time() * 1000)
    tat_session_id = None
    positional = []
    args = sys.argv[1:]
    i = 0
    while i < len(args):
        if args[i] == "--tat-session":
            if i + 1 < len(args):
                tat_session_id = args[i + 1]
            i += 2
            continue
        positional.append(args[i])
        i += 1

    if len(positional) < 2:
        sys.exit(1)

    hook_type = positional[0]
    output_file = positional[1]

    try:
        data = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        data = {}

    if not isinstance(data, dict):
        data = {"raw": data}

    if hook_type in ("grok", "agy") and not tat_session_id:
        return
    if hook_type == "agy":
        # Keep prompts, account metadata and tool inputs out of the shared log.
        fields = ("hookEventName", "conversationId", "rootConversationId",
                  "transcriptPath", "terminationReason", "initialNumSteps")
        data = {key: data[key] for key in fields if key in data}
    elif hook_type == "grok":
        data = grok_event(data)
        if not data:
            return
    data["hook"] = hook_type
    data["tat_logged_at"] = logged_at
    if tat_session_id:
        data["tat_session_id"] = tat_session_id

    # Ensure directory exists
    output_dir = os.path.dirname(output_file)
    if output_dir:
        os.makedirs(output_dir, exist_ok=True)

    with open(output_file, "a") as f:
        f.write(json.dumps(data) + "\n")


if __name__ == "__main__":
    main()
