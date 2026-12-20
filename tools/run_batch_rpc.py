#!/usr/bin/env python3
"""Run inline jobs sequentially against a single dedicated `pi --mode rpc` subprocess.

Streams runner progress and the spawned Pi's live activity to the terminal,
saving per-job assistant text, raw events, stderr log, and a summary.
"""

import json
import os
import re
import subprocess
import sys
import threading
import time

# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

ISOLATE_EACH = True          # True: new_session between prompts; False: one shared session
SESSION_PERSIST = False      # True: --session-dir ./batch-sessions; False: --no-session
MODEL_OVERRIDE = None        # e.g. ("anthropic", "claude-sonnet-4-5") or None for default model
SHOW_THINKING = True         # stream thinking_delta chunks live on screen
RESULTS_DIR = "./results"

RAW_JOBS = """\
## <thinking_level>|<prompt>
high|implement a C based chess playing engine, playing at GM level. read ENGINES.md. The name is qwen4-ub-iq4_xs-high-c
high|implement a C++ based chess playing engine, playing at GM level. read ENGINES.md. The name is qwen4-ub-iq4_xs-high-cpp
high|implement a Java based chess playing engine, playing at GM level. read ENGINES.md. The name is qwen4-ub-iq4_xs-high-java
"""

# --------------------------------------------------------------------------
# Job parsing & validation
# --------------------------------------------------------------------------

def parse_jobs(raw):
    jobs = []
    for lineno, line in enumerate(raw.splitlines(), 1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if "|" not in stripped:
            sys.exit(f"job line {lineno} lacks '|': {stripped!r}")
        level, prompt = stripped.split("|", 1)
        level = level.strip().lower()
        prompt = prompt.strip()
        if not level:
            sys.exit(f"job line {lineno} has an empty thinking level")
        if not prompt:
            sys.exit(f"job line {lineno} has an empty prompt")
        jobs.append((level, prompt))
    if not jobs:
        sys.exit("no jobs parsed from RAW_JOBS")
    return jobs


def job_stem(idx, level, prompt):
    m = re.search(r"The name is (\S+)", prompt)
    if m:
        safe = re.sub(r"[^A-Za-z0-9._-]+", "-", m.group(1)).strip("-")
        return f"{idx:02d}-{level}-{safe}"
    return f"{idx:02d}-{level}"

# --------------------------------------------------------------------------
# Terminal output helpers (stderr thread and main thread share the lock)
# --------------------------------------------------------------------------

SCREEN_LOCK = threading.Lock()

def say(text="", end="\n"):
    with SCREEN_LOCK:
        sys.stdout.write(str(text) + end)
        sys.stdout.flush()

# --------------------------------------------------------------------------
# RPC plumbing
# --------------------------------------------------------------------------

class RpcRunner:
    def __init__(self, proc):
        self.proc = proc
        self.pending = {}       # id -> queue-free waiter dict
        self.stderr_log = None

    def send(self, cmd):
        line = json.dumps(cmd) + "\n"
        self.proc.stdin.write(line.encode("utf-8"))
        self.proc.stdin.flush()
        return cmd.get("id")

    def readline_bytes(self):
        return self.proc.stdout.readline()

    def eof_error(self, tail):
        code = self.proc.poll()
        raise RuntimeError(
            f"unexpected EOF on pi stdout; subprocess exit code={code}; "
            f"stderr tail:\n{tail}"
        )

def stderr_drain(proc, log_path):
    try:
        with open(log_path, "a", encoding="utf-8", errors="replace") as log:
            for raw in proc.stderr:
                line = raw.rstrip("\n")
                log.write(line + "\n")
                log.flush()
                say(f"[pi:stderr] {line}")
    except Exception:
        pass

# --------------------------------------------------------------------------
# Rendering of live events
# --------------------------------------------------------------------------

def compact_args(args, limit=160):
    try:
        s = json.dumps(args, ensure_ascii=False)
    except Exception:
        s = str(args)
    if len(s) > limit:
        s = s[:limit] + "…"
    return s

class JobRenderer:
    """Renders one job's event stream; tracks mid-stream state for headers."""

    def __init__(self, events_path):
        self.events = open(events_path, "a", encoding="utf-8")
        self.mid_stream = False        # inside thinking or text streaming
        self.thinking_open = False
        self.text_open = False

    def close(self):
        self.events.close()

    def _newline_if_mid(self):
        if self.mid_stream:
            say()
            self.mid_stream = False
            self.thinking_open = False
            self.text_open = False

    def handle(self, ev):
        self.events.write(json.dumps(ev, ensure_ascii=False) + "\n")
        self.events.flush()
        t = ev.get("type")
        if t == "message_update":
            ame = ev.get("assistantMessageEvent") or {}
            kind = ame.get("type")
            if kind == "thinking_delta":
                if SHOW_THINKING:
                    if not self.thinking_open:
                        self._newline_if_mid()
                        say("[think] ", end="")
                        self.thinking_open = True
                        self.text_open = False
                        self.mid_stream = True
                    say(ame.get("delta", ""), end="")
            elif kind == "text_delta":
                if not self.text_open:
                    self._newline_if_mid()
                    say("[assistant] ", end="")
                    self.text_open = True
                    self.thinking_open = False
                    self.mid_stream = True
                say(ame.get("delta", ""), end="")
        elif t == "tool_execution_start":
            self._newline_if_mid()
            say(f"[tool:start] {ev.get('toolName')} {compact_args(ev.get('args') or {})}")
        elif t == "tool_execution_end":
            self._newline_if_mid()
            dur = ev.get("durationMs")
            dur_s = f" ({dur}ms)" if dur is not None else ""
            status = "ERROR" if ev.get("isError") else "ok"
            say(f"[tool:end] {ev.get('toolName')} {status}{dur_s}")
        elif t == "extension_error":
            self._newline_if_mid()
            say(f"[pi:ext-error] {ev.get('event')} ({ev.get('extensionPath')}): {ev.get('error')}")
        elif t == "extension_ui_request":
            self._newline_if_mid()
            kind = ev.get("method") or ev.get("type")
            if kind in ("notify", "setStatus", "setWidget", "setTitle"):
                say(f"[ui:{kind}] {json.dumps(ev.get('params') or {}, ensure_ascii=False)[:200]}")
        elif t == "error":
            self._newline_if_mid()
            say(f"[pi:error] {json.dumps(ev, ensure_ascii=False)[:400]}")

# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------

def main():
    jobs = parse_jobs(RAW_JOBS)
    stems = [job_stem(i + 1, lvl, p) for i, (lvl, p) in enumerate(jobs)]
    n = len(jobs)

    os.makedirs(RESULTS_DIR, exist_ok=True)
    stderr_log = os.path.join(RESULTS_DIR, "rpc-stderr.log")
    open(stderr_log, "w").close()  # truncate

    # Preflight: verify pi exists and supports --mode rpc
    help_out = subprocess.run(["pi", "--help"], capture_output=True, text=True)
    if help_out.returncode != 0 or "--mode" not in help_out.stdout:
        sys.exit("preflight failed: `pi --help` does not confirm --mode support")

    cmd = ["pi", "--mode", "rpc"]
    if SESSION_PERSIST:
        cmd += ["--session-dir", "./batch-sessions"]
    else:
        cmd += ["--no-session"]
    if MODEL_OVERRIDE:
        cmd += ["--provider", MODEL_OVERRIDE[0], "--model", MODEL_OVERRIDE[1]]

    say(f"$ {' '.join(cmd)}")
    proc = subprocess.Popen(
        cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )

    err_thread = threading.Thread(
        target=stderr_drain, args=(proc, stderr_log), daemon=True
    )
    err_thread.start()

    runner = RpcRunner(proc)
    next_id = [0]

    def send(cmd_dict):
        next_id[0] += 1
        rid = f"cmd-{next_id[0]}"
        cmd_dict["id"] = rid
        runner.send(cmd_dict)
        return rid

    def read_line():
        raw = runner.readline_bytes()
        if raw == b"":
            tail = ""
            try:
                with open(stderr_log, "r", encoding="utf-8", errors="replace") as f:
                    tail = "".join(f.readlines()[-20:])
            except OSError:
                pass
            raise runner.eof_error(tail)
        return json.loads(raw.decode("utf-8").rstrip("\r"))

    def wait_response(rid):
        """Read until the response whose id matches rid arrives."""
        while True:
            rec = read_line()
            if rec.get("type") == "response" and rec.get("id") == rid:
                return rec

    def send_and_wait(cmd_dict):
        rid = send(cmd_dict)
        return wait_response(rid)

    summary = []
    try:
        # Validate thinking levels up front
        resp = send_and_wait({"type": "get_available_thinking_levels"})
        if not resp.get("success"):
            sys.exit(f"get_available_thinking_levels failed: {resp}")
        levels = (resp.get("data") or {}).get("levels") or []
        needed = {lvl for lvl, _ in jobs}
        bad = needed - set(levels)
        if bad:
            sys.exit(f"invalid thinking level(s) {sorted(bad)}; supported: {levels}")
        say(f"thinking levels available: {levels}")

        for i, (level, prompt) in enumerate(jobs, 1):
            stem = stems[i - 1]
            say()
            say(f"=== [{i}/{n}] {stem} | thinking={level} ===")
            preview = prompt if len(prompt) <= 120 else prompt[:120] + "…"
            say(f"prompt: {preview}")

            events_path = os.path.join(RESULTS_DIR, f"{stem}.events.jsonl")
            open(events_path, "w").close()
            renderer = JobRenderer(events_path)

            status = "ok"
            turn_starts = 0
            aborted = False
            disposition = None
            post_error = None

            try:
                if ISOLATE_EACH and i > 1:
                    resp = send_and_wait({"type": "new_session"})
                    if not resp.get("success"):
                        status = "error"
                        say(f"new_session failed: {resp}")
                    elif (resp.get("data") or {}).get("cancelled") is True:
                        status = "aborted"
                        say("new_session cancelled")
                    else:
                        say("new_session ok")

                if status == "ok":
                    resp = send_and_wait({"type": "set_thinking_level", "level": level})
                    if not resp.get("success"):
                        status = "error"
                        say(f"set_thinking_level failed: {resp}")
                    else:
                        say(f"set_thinking_level({level}) ok")
                        state = send_and_wait({"type": "get_state"})
                        cur = (state.get("data") or {}).get("thinkingLevel")
                        if cur != level:
                            status = "error"
                            say(f"get_state mismatch: thinkingLevel={cur!r}, expected {level!r}")

                if status == "ok":
                    t0 = time.monotonic()
                    rid = send({"type": "prompt", "message": prompt})
                    settled = False
                    got_response = False
                    while True:
                        rec = read_line()
                        renderer.handle(rec)
                        rt = rec.get("type")
                        if rt == "turn_start":
                            turn_starts += 1
                        elif rt == "message_end":
                            m = rec.get("message") or {}
                            if m.get("role") == "assistant" and m.get("stopReason") not in (None, "stop", "toolUse"):
                                post_error = post_error or m.get("stopReason")
                        elif rt == "error":
                            post_error = post_error or rec.get("error") or rec
                        elif rt == "agent_settled":
                            settled = True
                            aborted = bool(rec.get("aborted"))
                            if aborted and status == "ok":
                                status = "aborted"
                        elif rt == "response" and rec.get("id") == rid:
                            got_response = True
                            if not rec.get("success"):
                                status = "error"
                                say(f"prompt response error: {rec.get('error')}")
                                break
                            disposition = (rec.get("data") or {}).get("disposition")
                            if disposition == "handled":
                                say("disposition=handled (no run started)")
                                break
                            # else: keep consuming until agent_settled
                            if settled:
                                break
                            # continue loop until settled arrives
                        if got_response and settled and disposition != "handled":
                            break

                    elapsed = time.monotonic() - t0

                    if status == "ok" and post_error:
                        status = "error"
                        say(f"post-acceptance provider error: {post_error}")

                    # Final assistant text
                    resp = send_and_wait({"type": "get_last_assistant_text"})
                    text = (resp.get("data") or {}).get("text")
                    if not text:
                        if status == "ok":
                            status = "ok (empty assistant text)"
                        text = ""
                    md_path = os.path.join(RESULTS_DIR, f"{stem}.md")
                    with open(md_path, "w", encoding="utf-8") as f:
                        f.write(text)

                    # Session stats
                    resp = send_and_wait({"type": "get_session_stats"})
                    stats = (resp.get("data") or {}) if resp.get("success") else {}
                else:
                    elapsed = 0.0
                    md_path = os.path.join(RESULTS_DIR, f"{stem}.md")
                    stats = {}
            finally:
                renderer.close()

            say(
                f"--- [{i}/{n}] {stem}: status={status} turn_starts={turn_starts} "
                f"elapsed={elapsed:.1f}s stats={json.dumps(stats, ensure_ascii=False)[:300]}"
            )
            summary.append({
                "index": i,
                "stem": stem,
                "thinking_level": level,
                "status": status,
                "turn_start": turn_starts,
                "elapsed_s": round(elapsed, 1),
                "output": md_path,
                "events": events_path,
                "disposition": disposition,
                "session_stats": stats,
            })
            with open(os.path.join(RESULTS_DIR, "summary.json"), "w", encoding="utf-8") as f:
                json.dump(summary, f, indent=2, ensure_ascii=False)

    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        err_thread.join(timeout=2)

    say()
    say("=== BATCH SUMMARY ===")
    hdr = f"{'idx':>3}  {'stem':<40} {'level':<6} {'status':<24} {'turns':>5} {'secs':>7}  output"
    say(hdr)
    for row in summary:
        say(
            f"{row['index']:>3}  {row['stem']:<40} {row['thinking_level']:<6} "
            f"{row['status']:<24} {row['turn_start']:>5} {row['elapsed_s']:>7.1f}  {row['output']}"
        )

if __name__ == "__main__":
    main()
