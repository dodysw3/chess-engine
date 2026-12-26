"""Season 4 launcher tests. A fake `pi` on PATH stands in for Pi: no model calls.

Requires bubblewrap (the launcher refuses to run without the sandbox).
Run: python3 -m unittest tests/test_contestant.py
"""
import argparse
import contextlib
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import contestant as c  # noqa: E402

REAL_QUALIFY = c.qualify  # setUp stubs c.qualify for the other tests

FAKE_PI = '''#!/usr/bin/env python3
import json, os, sys
argv = sys.argv
if os.environ.get("FAKE_PI_ARGV"):
    with open(os.environ["FAKE_PI_ARGV"], "a") as log:
        log.write(json.dumps(argv) + "\\n")
if "--list-models" in argv:
    print(os.environ.get("FAKE_LIST", ""))
    sys.exit(0)
provider = argv[argv.index("--provider") + 1]
model = argv[argv.index("--model") + 1]
if "--mode" in argv and argv[argv.index("--mode") + 1] == "rpc":
    for line in sys.stdin:
        request = json.loads(line)
        if request.get("type") == "get_state":
            resolved = {"provider": os.environ.get("FAKE_RESOLVED_PROVIDER", provider),
                        "id": os.environ.get("FAKE_RESOLVED_ID", model)}
            print(json.dumps({"id": request["id"], "type": "response", "command": "get_state",
                              "success": True, "data": {"model": resolved}}), flush=True)
    sys.exit(0)
if os.environ.get("FAKE_PI_FAIL") == "1" or (os.environ.get("FAKE_PI_FAIL_RESUME") == "1" and "--session" in argv):
    print("402: balance is empty", file=sys.stderr)
    sys.exit(1)
if "--session" in argv:
    target = argv[argv.index("--session") + 1]
else:
    d = argv[argv.index("--session-dir") + 1]
    os.makedirs(d, exist_ok=True)
    target = os.path.join(d, "session.jsonl")
peg = os.environ.get('FAKE_PEG')
marker = target + '.failed'
if peg == 'always' or (peg == 'once' and '--session' in argv and not os.path.exists(marker)):
    open(marker, 'w').close()
    open(target, 'a').write('invalid failed turn\\n')
    sys.exit('The model produced output that does not match the expected peg-native format')
if os.environ.get("FAKE_PI_NO_SESSION") != "1":
    answer = {"role": "assistant", "provider": os.environ.get("FAKE_SESSION_PROVIDER", provider),
              "model": os.environ.get("FAKE_SESSION_ID", model)}
    open(target, "a").write(json.dumps({"type": "message", "message": answer}) + "\\n")
cfg = argv[argv.index("--agent-dir") + 1]
os.makedirs(os.path.join(cfg, "logs"), exist_ok=True)
open(os.path.join(cfg, "logs", "fake.log"), "w").write("ok")
prompt = sys.stdin.read()
reply = "QUALIFY" if "Organizer feedback" in prompt else "```bash\\necho ran-in-sandbox\\n```"
print(reply)
'''

BLOOD_PACKAGE = '''Package {
    name: "blood_engine"
    version: "0.1.0"
    entry: "blood_engine.main"
}
'''

BLOOD_ENGINE = r'''namespace blood_engine

pub const NO_INDEX: u64 = 18446744073709551615

/// Pick the first SAN move from the request's `legal_moves` array.
pub fn first_legal(line: str) -> Option<str> {
    let needle = "\"legal_moves\":[\""
    let start = line.find(needle) ?? NO_INDEX
    if start == NO_INDEX {
        .None
    } else {
        let rest = line[start + needle.len()..line.len()]
        let end = rest.find("\"") ?? NO_INDEX
        if end == NO_INDEX {
            .None
        } else {
            .Some(rest[0..end].clone())
        }
    }
}

pub fn respond(line: str) -> Option<str> {
    if first_legal(line) is .Some(mv) {
        .Some("{\"type\":\"move\",\"san\":\"$mv\"}\n")
    } else {
        .None
    }
}

pub fn main() -> u8 needs { std.sys.Stdio } {
    try {
        let line = std.bytes.Bytes.new()
        while true {
            let chunk = std.bytes.Bytes.new()
            let n = std.sys.Stdio.read_in(mut chunk)?
            if n == 0 { break }
            let view = chunk.view_of()
            for i in 0..view.len() {
                if view[i] == '\n' {
                    if respond(std.text.from_utf8_slice(line.view_of())?) is .Some(out) {
                        std.sys.Stdio.write_out(out)?
                    }
                    line.clear()
                } else {
                    line.push_byte(view[i])
                }
            }
        }
        0
    } catch {
        std.sys.IoError { .. } => 1,
        std.Malformed { .. } => 1,
    }
}

test "first legal move" {
    assert first_legal("{\"type\":\"choose\",\"legal_moves\":[\"e4\",\"Nf3\"]}") == .Some("e4")
}

test "response format" {
    assert respond("{\"legal_moves\":[\"Qh5\"]}") == .Some("{\"type\":\"move\",\"san\":\"Qh5\"}\n")
}

test "no legal moves" {
    assert first_legal("{\"legal_moves\":[]}") == .None
}
'''


MOONBIT_MOD = '''name = "tournament/mbt_center"

version = "0.1.0"

preferred_target = "native"
'''

MOONBIT_PKG = '''import {
  "moonbitlang/core/async",
  "moonbitlang/core/async/stdio",
}

pkgtype(kind: "executable")

options(
  "allow-experimental-packages": true,
)
'''

MOONBIT_ENGINE = r'''///|
/// Prefer an opening center move; otherwise play the first legal move.
fn best_move(line : String) -> String? {
  let needle = "\"legal_moves\":[\""
  guard line.find(needle) is Some(start) else { return None }
  let rest = line.exact_view(start=start + needle.length())
  guard rest.find("\"") is Some(first_end) else { return None }
  let first = rest.exact_view(end=first_end).to_owned()
  guard rest.find("]") is Some(close) else { return None }
  let moves = rest.exact_view(end=close)
  for preferred in ["e4", "d4", "Nf3", "c4"] {
    if first == preferred || moves.contains("\"\{preferred}\"") {
      return Some(preferred)
    }
  }
  Some(first)
}

///|
fn respond(line : String) -> String? {
  if best_move(line) is Some(mv) {
    Some("{\"type\":\"move\",\"san\":\"\{mv}\"}\n")
  } else {
    None
  }
}

///|
async fn run() -> Unit {
  while @stdio.stdin.text.read_line() is Some(line) {
    if respond(line) is Some(out) {
      @stdio.stdout.text.write(out)
    }
  }
}

///|
fn main {
  @async.with_task_group(group => group.spawn_bg(run))
}

///|
test "prefers a center move" {
  assert_eq(best_move("{\"legal_moves\":[\"e4\",\"Nf3\",\"d4\"]}"), Some("e4"))
}

///|
test "falls back to the first legal move" {
  assert_eq(best_move("{\"legal_moves\":[\"a3\",\"h3\"]}"), Some("a3"))
}

///|
test "responds to a choose request" {
  let request = "{\"type\":\"choose\",\"fen\":\"x\",\"turn\":\"white\",\"legal_moves\":[\"Nf3\",\"e4\"],\"ply\":0,\"error\":null}"
  assert_eq(respond(request), Some("{\"type\":\"move\",\"san\":\"e4\"}\n"))
}

///|
test "ignores malformed input" {
  assert_eq(best_move("not json"), None)
}
'''


class ContestantAudit(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        pi = bin_dir / "pi"
        pi.write_text(FAKE_PI)
        pi.chmod(0o755)
        (self.tmp / "agent").mkdir()
        self.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ['PATH']}")
        self.setenv("PI_CODING_AGENT_DIR", str(self.tmp / "agent"))
        self.setenv("FAKE_PI_NO_SESSION", "0")
        self.qualified_turns = []
        self.patch(c, "EVENT", self.tmp / "event")
        self.patch(c, "qualify", lambda work, name, metadata, audit, turn: self.qualified_turns.append(turn))

    def setenv(self, key, value):
        self.addCleanup(self._restore_env, key, os.environ.get(key))
        os.environ[key] = value

    @staticmethod
    def _restore_env(key, value):
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value

    def patch(self, obj, name, value):
        self.addCleanup(setattr, obj, name, getattr(obj, name))
        setattr(obj, name, value)

    def run_build(self, name="stub-py", model="stub/test", vendor=None, harness=None, allow_retired=False):
        root = Path(tempfile.mkdtemp(dir=self.tmp))
        args = argparse.Namespace(model=model, thinking="off", name=name, vendor=vendor,
                                  allow_retired=allow_retired)
        if harness:
            args.harness = harness
        c.build(args, root)

    def audit_of(self, name):
        audit = next((c.EVENT / "audit" / name).iterdir())
        return audit, [json.loads(line) for line in (audit / "events.jsonl").read_text().splitlines()]

    def test_peg_retry_restores_session(self):
        self.setenv('FAKE_PEG', 'once')
        self.run_build()
        audit, events = self.audit_of('stub-py')
        self.assertEqual([e['turn'] for e in events if e['event'] == 'pi_retry'], [2])
        self.assertEqual(self.qualified_turns, [2])
        self.assertIn('invalid failed turn', (audit/'peg-error-02-1/session.jsonl').read_text())

    def test_peg_retries_are_bounded(self):
        self.setenv('FAKE_PEG', 'always')
        with self.assertRaisesRegex(SystemExit, 'peg-native'):
            self.run_build()
        _, events = self.audit_of('stub-py')
        self.assertEqual([e['turn'] for e in events if e['event'] == 'pi_retry'], [1, 1])

    def test_every_turn_is_logged_and_retained(self):
        self.run_build()
        audit, events = self.audit_of("stub-py")
        self.assertEqual([e["event"] for e in events], [
            "started", "pi_request", "pi_reply", "model_verified", "sandbox_command", "sandbox_exit",
            "pi_request", "pi_reply", "model_verified", "qualification_requested"])
        self.assertEqual((events[0]["identity"]["provider"], events[0]["identity"]["id"]), ("stub", "test"))
        self.assertEqual((audit / "output-01.log").read_text().strip(), "ran-in-sandbox")
        self.assertEqual(len(list((audit / "session").rglob("*.jsonl"))), 1)
        # Both turns were answered inside the same session file: Pi, not the launcher, kept the history.
        self.assertEqual(sum(1 for f in (audit / "session").rglob("*.jsonl") for line in f.read_text().splitlines()
                             if '"assistant"' in line), 2)
        self.assertEqual(events[0]["harness"], c.HARNESS)
        self.assertEqual((audit / "prompt.md").read_text(), c.PROMPT)
        self.assertEqual((audit / "provider" / "logs" / "fake.log").read_text(), "ok")
        self.assertEqual(self.qualified_turns, [2])

    def test_missing_session_log_stops_before_execution(self):
        self.setenv("FAKE_PI_NO_SESSION", "1")
        with self.assertRaises(SystemExit):
            self.run_build("stub-nolog-py")
        _, events = self.audit_of("stub-nolog-py")
        names = [e["event"] for e in events]
        self.assertIn("pi_reply", names)
        self.assertNotIn("sandbox_command", names)
        self.assertEqual(names[-1], "aborted")
        self.assertIn("Missing Pi session log", events[-1]["detail"])
        self.assertEqual(self.qualified_turns, [])

    def test_pi_failure_is_reported_with_its_stderr(self):
        self.setenv("FAKE_PI_FAIL", "1")
        with self.assertRaisesRegex(SystemExit, "Pi exited 1 on turn 1: 402: balance is empty"):
            self.run_build("stub-pifail-py")
        audit, events = self.audit_of("stub-pifail-py")
        self.assertEqual([e["event"] for e in events[-2:]], ["pi_error", "aborted"])
        self.assertIn("402", events[-2]["stderr"])
        self.assertTrue((audit / "workspace" / "verify.py").exists())
        self.assertIn("Pi exited", events[-1]["detail"])

    def test_aborted_build_resumes_at_the_unanswered_turn(self):
        self.setenv("FAKE_PI_FAIL", "1")
        with self.assertRaises(SystemExit):
            self.run_build("stub-resume-py")
        original, original_events = self.audit_of("stub-resume-py")
        original_message = [e for e in original_events if e["event"] == "pi_request"][0]["message"]
        self.setenv("FAKE_PI_FAIL", "0")
        args, resume = c.load_resume(str(original))
        self.assertEqual((args.model, args.thinking, args.name), ("stub/test", "off", "stub-resume-py"))
        self.assertEqual(resume["turn"], 1)
        args.resume = resume
        c.build(args, Path(tempfile.mkdtemp(dir=self.tmp)))
        resumed = next(d for d in (c.EVENT / "audit" / "stub-resume-py").iterdir() if d != original)
        events = [json.loads(line) for line in (resumed / "events.jsonl").read_text().splitlines()]
        self.assertEqual(events[0]["event"], "started")
        self.assertEqual(events[0]["resumed_from"], original.name)
        self.assertEqual([e["message"] for e in events if e["event"] == "pi_request"][0], original_message)
        self.assertEqual((resumed / "output-01.log").read_text().strip(), "ran-in-sandbox")
        self.assertEqual(self.qualified_turns, [2])

    def test_mid_session_resume_continues_the_same_conversation(self):
        self.setenv("FAKE_PI_FAIL_RESUME", "1")
        with self.assertRaises(SystemExit):
            self.run_build("stub-midsession-py")
        original, _ = self.audit_of("stub-midsession-py")
        original_session = next((original / "session").rglob("*.jsonl"))
        self.assertEqual(original_session.read_text().count('"assistant"'), 1)
        self.setenv("FAKE_PI_FAIL_RESUME", "0")
        args, resume = c.load_resume(str(original))
        self.assertEqual(resume["turn"], 2)
        args.resume = resume
        c.build(args, Path(tempfile.mkdtemp(dir=self.tmp)))
        resumed = next(d for d in (c.EVENT / "audit" / "stub-midsession-py").iterdir() if d != original)
        self.assertEqual(sorted(p.name for p in (resumed / "session").iterdir()), ["resumed.jsonl"])
        self.assertEqual((resumed / "session" / "resumed.jsonl").read_text().count('"assistant"'), 2)
        self.assertEqual(original_session.read_text().count('"assistant"'), 1)
        self.assertEqual(self.qualified_turns, [2])

    def test_recover_final_submission(self):
        for s in ['not QUALIFY', 'QUALIFY\nmore', '```bash\necho hi\n```\nQUALIFY']:
            self.assertFalse(c.requests_qualification(s))
        audit = c.Audit('submit-py')
        (audit.path / 'workspace').mkdir()
        audit.log('started', name='submit-py', model='stub/test', thinking='off', harness=c.HARNESS)
        audit.log('pi_reply', turn=40, answer='Ready.\n\nQUALIFY')
        audit.log('model_verified', turn=40)
        audit.log('aborted', detail='Development limit reached without a failed qualification')
        args, args.resume = c.load_resume(audit.path)
        c.build(args, Path(tempfile.mkdtemp(dir=self.tmp)))
        self.assertEqual(self.qualified_turns, [40])
        with self.assertRaisesRegex(SystemExit, 'Already resumed'):
            c.load_resume(audit.path)

    def test_auto_submit_exhausted_build(self):
        audit = c.Audit('auto-py')
        work = audit.path / 'workspace'
        work.mkdir()
        audit.log('started', name='auto-py', model='stub/test', thinking='off', harness=c.HARNESS)
        audit.log('pi_reply', turn=40, answer='```bash\npwd\n```')
        audit.log('model_verified', turn=40)
        audit.log('sandbox_exit', turn=40, exit_code=0)
        audit.log('aborted', detail='Development limit reached without a failed qualification')
        with self.assertRaisesRegex(SystemExit, 'Nothing to resume'):
            c.load_resume(audit.path)
        for file in ('engine', 'main.py', 'PROVENANCE.md'):
            (work / file).write_text('test')
        (work / 'engine').chmod(0o700)
        args, args.resume = c.load_resume(audit.path)
        self.assertTrue(args.resume['automatic'])
        c.build(args, Path(tempfile.mkdtemp(dir=self.tmp)))
        self.assertEqual(self.qualified_turns, [40])
        with self.assertRaisesRegex(SystemExit, 'Already resumed'):
            c.load_resume(audit.path)

    def test_qwen_wrappers_and_format_limit(self):
        start = '<tool_call>\n<function=bash>\n<parameter='
        end = '\n</parameter>\n</function>\n</tool_call>'
        submit = '<tool_call>\n<function=QUALIFY' + end
        self.assertTrue(c.requests_qualification(submit))
        for suffix in ('', '\n```'):
            self.assertEqual(c.command_block(start + 'pwd' + suffix + end)[1], 'pwd')
        for bad in (start + end, start + 'pwd', start + 'pwd' + end + submit,
                    submit + 'more', start + 'pwd\nQUALIFY', start + '<parameter=x>' + end):
            self.assertFalse(c.requests_qualification(bad))
            self.assertIsNone(c.command_block(bad))
        audit = c.Audit('format-js')
        for turn in range(1, 5):
            c.check_format('bad', audit, turn)
        c.check_format(start + 'pwd' + end, audit, 5)
        for turn in range(6, 10):
            c.check_format('bad', audit, turn)
        with self.assertRaisesRegex(SystemExit, 'Five consecutive'):
            c.check_format('bad', audit, 10)

    def test_exact_alternative_fence(self):
        end = '</atem:parameter>\n</atem:invoke>\n</atem:function_calls>'
        body = "cat > main.rs <<'EOF'\nfn main() {}\nEOF"
        reply = '```bash\n' + body + end
        self.assertEqual(c.command_block(reply)[1], body)
        for invalid in ('prose\n' + reply, reply + 'extra', reply + end,
                        '```sh\n' + end, '```bash\npwd\n```' + end,
                        '```bash\n<atem:invoke>pwd' + end, '```bash\npwd\n' + reply):
            self.assertIsNone(c.command_block(invalid))

    def test_stray_json_suffix_after_closing_fence(self):
        self.assertEqual(c.command_block('```bash\npwd\n```"}')[1], 'pwd')
        for bad in ('```bash\npwd```"}', '```bash\npwd\n```"} more', 'prose\n```bash\npwd\n```"}',
                    '```bash\npwd\n```\n```bash\nls\n```"}'):
            self.assertIsNone(c.command_block(bad))

    def test_malformed_commands_get_specific_feedback_without_execution(self):
        for suffix, reason in [('</atem:parameter>\n</atem:invoke>', 'XML'),
                               ('', 'Missing closing Markdown fence')]:
            feedback = c.execute_answer('```bash\npwd' + suffix, None, 1, None, 'example', {})
            self.assertIn(reason, feedback)
            self.assertIn('Nothing was executed', feedback)

    def test_retry_checks_identity_and_saved_text(self):
        session = self.tmp / 'retry.jsonl' if isinstance(self.tmp, Path) else Path(self.tmp) / 'retry.jsonl'
        identity = {'provider': 'stub', 'id': 'test'}
        answer = dict(role='assistant', provider='stub', model='test', stopReason='stop',
                      content=[{'type': 'text', 'text': 'QUALIFY'}])
        def save(first):
            session.write_text(''.join(json.dumps({'type': 'message', 'message': m}) + '\n'
                                       for m in [{'role': 'user'}, first, answer]))
        save(dict(answer, stopReason='error'))
        c.verify_saved_retry(session, identity, 'QUALIFY')
        with self.assertRaisesRegex(SystemExit, 'does not match'):
            c.verify_saved_retry(session, identity, 'different')
        save(dict(answer, stopReason='error', model='other'))
        with self.assertRaisesRegex(SystemExit, 'Model mismatch'):
            c.verify_turn(session, identity, 1)
        save(answer)
        with self.assertRaisesRegex(SystemExit, 'exactly one'):
            c.verify_turn(session, identity, 1)

    def test_readiness_deadlines(self):
        work = self.tmp / 'workspace'
        work.mkdir()
        (work / 'verify.py').touch()
        for turn in (11, 30, 35, 38, 40):
            msg = c.readiness(work, turn, 'feedback')
            for item in ('./engine', 'PROVENANCE.md', 'implementation source'):
                self.assertIn(item, msg)
            self.assertEqual(c.readiness(work, turn, msg), msg)
        self.assertIn('Final development turn', msg)
        for turn in (10, 29, 39, 41):
            self.assertEqual(c.readiness(work, turn, 'feedback'), 'feedback')
        for file in ('engine', 'engine.py', 'PROVENANCE.md'):
            (work / file).write_text('test')
        self.assertIn('executable', c.readiness(work, 35, ''))
        (work / 'engine').chmod(0o700)
        self.assertEqual(c.readiness(work, 11, 'feedback'), 'feedback')
        self.assertIn('Packaging checks pass', c.readiness(work, 38, ''))

    def test_recovery_budget(self):
        audit = c.Audit('budget-py')
        with self.assertRaisesRegex(SystemExit, 'no recovery'):
            next(c.build_turns(41, {}, audit))
        metadata = {'failed_qualification': {'passed': False, 'reason': 'timeout'}}
        turns = c.build_turns(40, metadata, audit)
        self.assertEqual([next(turns) for _ in range(11)], list(range(40, 51)))
        with self.assertRaisesRegex(SystemExit, 'Recovery limit'):
            next(turns)
        self.assertIn('No strength improvements', c.header('budget-py', 'Python', 41, metadata))

    def test_old_failed_build_can_enter_recovery_once(self):
        audit = c.Audit('old-py')
        (audit.path / 'workspace').mkdir()
        audit.log('started', name='old-py', model='stub/test', thinking='off', language='Python')
        audit.log('pi_request', turn=40, context='Turn 40/40.\nOrganizer feedback')
        audit.log('pi_reply', turn=40, answer='QUALIFY')
        audit.log('qualification_result', turn=40, report={'passed': False, 'reason': 'timeout'})
        audit.log('aborted', detail='Turn limit reached without qualification')
        args, args.resume = c.load_resume(audit.path)
        c.build(args, Path(tempfile.mkdtemp(dir=self.tmp)))
        self.assertEqual(self.qualified_turns, [41])
        with self.assertRaisesRegex(SystemExit, 'Already resumed'):
            c.load_resume(audit.path)

    def test_migrate_pending_replay_once(self):
        audit = c.Audit('legacy-py')
        (audit.path / 'workspace').mkdir()
        audit.log('started', name='legacy-py', model='stub/test', thinking='off', harness='replay-v1')
        context = 'Turn 17/40.\nold history marker'
        audit.log('pi_request', turn=17, context=context)
        args, args.resume = c.load_resume(audit.path)
        self.assertEqual(args.harness, 'session-v1')
        c.build(args, Path(tempfile.mkdtemp(dir=self.tmp)))
        migrated = next(d for d in audit.path.parent.iterdir() if d != audit.path)
        requests = [json.loads(line)['message'] for line in (migrated / 'events.jsonl').read_text().splitlines()
                    if json.loads(line)['event'] == 'pi_request']
        self.assertEqual(requests[0], context)
        self.assertNotIn('old history marker', requests[1])
        self.assertEqual(self.qualified_turns, [18])

    def test_replay_builds_still_run(self):
        self.run_build("stub-replay-py", harness="replay-v1")
        _, events = self.audit_of("stub-replay-py")
        self.assertIn("model_verified", [e["event"] for e in events])
        self.assertEqual(self.qualified_turns, [2])

    def test_session_model_mismatch_blocks_execution(self):
        self.setenv("FAKE_SESSION_PROVIDER", "opencode")
        with self.assertRaises(SystemExit):
            self.run_build("stub-mismatch-py")
        _, events = self.audit_of("stub-mismatch-py")
        self.assertNotIn("sandbox_command", [e["event"] for e in events])
        self.assertIn("Model mismatch", events[-1]["detail"])
        self.assertEqual(self.qualified_turns, [])

    def test_resolution_must_match_provider_and_id_exactly(self):
        config = self.tmp / "resolve-config"
        config.mkdir()
        # Pi's fuzzy matching: a typo resolves to a different model ID.
        self.setenv("FAKE_RESOLVED_ID", "glm-5.3-flash")
        with self.assertRaisesRegex(SystemExit, "Pi would run zai/glm-5.3-flash"):
            c.resolve_model("zai", "glm-5.3-flas", "low", config, [], self.tmp)
        os.environ.pop("FAKE_RESOLVED_ID")
        # Same model name from another vendor.
        self.setenv("FAKE_RESOLVED_PROVIDER", "opencode")
        with self.assertRaisesRegex(SystemExit, "Pi would run opencode/glm-5.3-flash"):
            c.resolve_model("zai", "glm-5.3-flash", "low", config, [], self.tmp)
        os.environ.pop("FAKE_RESOLVED_PROVIDER")
        identity = c.resolve_model("zai", "glm-5.3-flash", "low", config, [], self.tmp)
        self.assertEqual((identity["provider"], identity["id"]), ("zai", "glm-5.3-flash"))

    def test_model_names_are_parsed_strictly(self):
        self.assertEqual(c.parse_model("zai/glm-5.3-flash"), ("zai", "glm-5.3-flash"))
        self.assertEqual(c.parse_model("openrouter/z-ai/glm-5.3-flash:batch"),
                         ("openrouter", "z-ai/glm-5.3-flash:batch"))
        for bad in ["glm-5.3-flash", "/glm-5.3-flash", "zai/", "zai/glm 5.3"]:
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                c.parse_model(bad)

    def test_vendor_is_explicit_when_names_conflict(self):
        self.setenv("FAKE_LIST", "provider model context\nzai glm-5.3-flash 1M\n"
                    "opencode glm-5.3-flash 1M\nopenrouter z-ai/glm-5.3-flash 1.0M\n")
        with self.assertRaisesRegex(SystemExit, "several vendors: opencode, zai"):
            c.select_vendor("glm-5.3-flash", None)
        self.assertEqual(c.select_vendor("glm-5.3-flash", "zai"), ("zai", "glm-5.3-flash", "flag"))
        self.assertEqual(c.select_vendor("zai/glm-5.3-flash", None), ("zai", "glm-5.3-flash", "vendor/model"))
        # With --vendor the whole argument is the model ID, including its slash.
        self.assertEqual(c.select_vendor("z-ai/glm-5.3-flash", "openrouter"),
                         ("openrouter", "z-ai/glm-5.3-flash", "flag"))
        with self.assertRaisesRegex(SystemExit, "Invalid --vendor"):
            c.select_vendor("glm-5.3-flash", "zai/x")
        self.setenv("FAKE_LIST", "provider model context\nopenrouter z-ai/glm-5.3-flash 1.0M\n")
        with self.assertRaisesRegex(SystemExit, "No vendor lists glm-5.3-flash"):
            c.select_vendor("glm-5.3-flash", None)
        self.setenv("FAKE_LIST", "provider model context\nzai glm-5.3-flash 1M\n")
        self.assertEqual(c.select_vendor("glm-5.3-flash", None), ("zai", "glm-5.3-flash", "unique"))

    def test_conflicting_bare_name_is_refused_and_audited(self):
        self.setenv("FAKE_LIST", "provider model context\nzai glm-5.3-flash 1M\n"
                    "opencode glm-5.3-flash 1M\n")
        with self.assertRaises(SystemExit):
            self.run_build("glm-conflict-py", model="glm-5.3-flash")
        _, events = self.audit_of("glm-conflict-py")
        self.assertIn("several vendors", events[-1]["detail"])

    def test_explicit_vendor_runs_and_is_recorded(self):
        self.run_build("stub-vendor-py", model="test", vendor="stub")
        _, events = self.audit_of("stub-vendor-py")
        self.assertEqual(events[0]["selection"], "flag")
        self.assertEqual((events[0]["identity"]["provider"], events[0]["identity"]["id"]), ("stub", "test"))
        self.assertEqual(events[-1]["event"], "qualification_requested")

    def fake_packages(self):
        root = self.tmp / "agent"
        files = ["pi-claude-bridge/src/index.ts", "pi-codex-native/src/extension.ts",
                 "pi-codex-native/node_modules/@luan.sh/pi-libtui/src/extension.ts"]
        for rel in files:
            (root / "npm/node_modules" / rel).parent.mkdir(parents=True, exist_ok=True)
            (root / "npm/node_modules" / rel).write_text("// fixture")
        self.patch(c, "PI_AGENT", root)
        return root / "npm/node_modules"

    def test_claude_and_openai_load_their_extensions_explicitly(self):
        packages = self.fake_packages()
        config = self.tmp / "cfg"
        config.mkdir()
        claude = c.provider_extensions("claude-bridge/claude-haiku-5-5", config)
        self.assertEqual(claude, [packages / "pi-claude-bridge/src/index.ts"])
        self.assertEqual(json.loads((config / "claude-bridge.json").read_text()),
                         {"provider": {"systemPromptPreset": False, "autoMemoryEnabled": False}})
        self.assertEqual(len(c.provider_extensions("openai-codex/gpt-5.6-luna", config)), 2)
        self.assertEqual(c.provider_extensions("stub/test", config), [])
        cmd = c.pi_command("claude-bridge", "claude-haiku-5-5", "high", config, claude, ["--print"])
        self.assertEqual(cmd[cmd.index("-e") + 1], str(claude[0]))
        self.assertEqual(cmd[cmd.index("--provider") + 1], "claude-bridge")
        self.assertEqual(cmd[cmd.index("--model") + 1], "claude-haiku-5-5")
        for flag in ("--no-tools", "--no-extensions", "--system-prompt"):
            self.assertIn(flag, cmd)
        self.assertEqual(c.extension_manifest(claude)[0]["path"],
                         "npm/node_modules/pi-claude-bridge/src/index.ts")

    def test_same_name_is_reserved_once_and_other_names_run_in_parallel(self):
        (c.EVENT / 'reserved').mkdir(parents=True, exist_ok=True)
        first = c.reserve_name('dup-py')
        with self.assertRaisesRegex(SystemExit, 'already being built'):
            c.reserve_name('dup-py')
        other = c.reserve_name('other-py')
        first.close()
        other.close()
        c.reserve_name('dup-py').close()  # free again once the first launcher exits

    def test_retired_configuration_requires_override_and_flag_is_not_audited(self):
        (c.EVENT / "submissions").mkdir(parents=True, exist_ok=True)
        prompt_hash = hashlib.sha256(c.PROMPT.encode()).hexdigest()
        meta = {"model": "stub/test", "vendor": None, "thinking": "high", "language": "Python",
                "prompt_sha256": prompt_hash, "harness": "different-history"}
        (c.EVENT / "submissions" / "old-py.json").write_text(json.dumps(meta))
        fingerprint = c.config_fingerprint(meta)
        (c.EVENT / "registry.json").write_text(json.dumps({"version": 1, "engines": {
            "old-py": {"status": "retired", "reason": "weak benchmark", "updated_at": 1,
                       "config_fingerprint": fingerprint, "history": []},
        }}))
        args = argparse.Namespace(model="stub/test", thinking="high", name="new-py", vendor=None)
        self.assertEqual(c.retired_conflict("new-py", args), ("old-py", "retired"))
        self.assertIsNone(c.retired_conflict("old-py", args))  # same name is already reserved/rejected elsewhere
        self.assertIsNone(c.retired_conflict("new-go", args))  # language changes identity
        self.assertIsNone(c.retired_conflict("new-py", argparse.Namespace(
            model="stub/test", thinking="low", name="new-py", vendor=None)))
        changed = json.loads((c.EVENT / "registry.json").read_text())
        changed["engines"]["old-py"]["status"] = "rejected"
        (c.EVENT / "registry.json").write_text(json.dumps(changed))
        self.assertEqual(c.retired_conflict("new-py", args), ("old-py", "rejected"))

        built = []
        self.patch(c, "active", lambda: None)
        self.patch(c, "QUAL_LANES", 0)
        real_build = c.build
        self.patch(c, "build", lambda a, tmp: built.append(a))
        with contextlib.redirect_stderr(io.StringIO()) as stderr:
            with self.assertRaises(SystemExit) as stopped:
                self.patch(sys, "argv", ["contestant.py", "stub/test", "high", "new-py"])
                c.main()
        self.assertEqual(stopped.exception.code, 2)
        self.assertEqual(built, [])
        self.assertIn("--allow-retired", stderr.getvalue())
        self.assertIn("old-py", stderr.getvalue())
        self.patch(sys, "argv", ["contestant.py", "stub/test", "high", "new-py", "--allow-retired"])
        c.main()
        self.assertEqual(len(built), 1)
        self.assertTrue(built[0].allow_retired)
        self.patch(c, "build", real_build)

        self.run_build("flag-audit-py", allow_retired=True)
        _, events = self.audit_of("flag-audit-py")
        self.assertNotIn("allow_retired", events[0])
        self.assertEqual(events[0]["language"], "Python")

    def test_registered_names_cannot_be_reused(self):
        (c.EVENT / 'reserved').mkdir(parents=True, exist_ok=True)
        (c.EVENT / 'passes').mkdir(parents=True, exist_ok=True)
        (c.EVENT / 'passes' / 'done-py.json').write_text('{}')
        with self.assertRaisesRegex(SystemExit, 'Already entered'):
            c.reserve_name('done-py')

    def test_qualifications_wait_for_legacy_runs(self):
        import fcntl
        import threading
        c.EVENT.mkdir(parents=True, exist_ok=True)
        (c.EVENT / 'lanes').mkdir(exist_ok=True)
        holder = (c.EVENT / 'qualify.lock').open('a')
        fcntl.flock(holder, fcntl.LOCK_EX)
        ran = []
        self.patch(c, 'qualify_now', lambda *args: ran.append(args[1]))

        class Audit:
            def log(self, *args, **kwargs):
                pass

        worker = threading.Thread(target=REAL_QUALIFY, args=(None, 'queued-py', {}, Audit(), 1))
        worker.start()
        worker.join(0.5)
        self.assertTrue(worker.is_alive())
        self.assertEqual(ran, [])
        holder.close()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(ran, ['queued-py'])

    def test_qualification_waits_for_a_free_lane(self):
        import fcntl
        import threading
        (c.EVENT / 'lanes').mkdir(parents=True, exist_ok=True)
        self.patch(c, 'QUAL_LANES', 1)
        self.patch(c, 'LANE_POLL', 0.05)
        ran = []
        self.patch(c, 'qualify_now', lambda *args: ran.append((args[1], args[5])))

        class Audit:
            def log(self, *args, **kwargs):
                pass

        busy = (c.EVENT / 'lanes' / '0.lock').open('a')
        fcntl.flock(busy, fcntl.LOCK_EX)
        worker = threading.Thread(target=REAL_QUALIFY, args=(None, 'lane-py', {}, Audit(), 1))
        worker.start()
        worker.join(0.3)
        self.assertTrue(worker.is_alive())
        self.assertEqual(ran, [])
        busy.close()
        worker.join(5)
        self.assertEqual(ran, [('lane-py', 0)])

    def test_build_cpus_leave_the_lanes_alone(self):
        from unittest import mock
        self.patch(c, 'QUAL_LANES', 6)
        with mock.patch('os.cpu_count', return_value=20):
            self.assertEqual(c.build_cpus(), '12-19')
            self.assertEqual(c.build_prefix(), ['taskset', '-c', '12-19'])
        with mock.patch('os.cpu_count', return_value=12):
            self.assertIsNone(c.build_cpus())

    def test_pinned_candidate_stays_on_its_cpu(self):
        import subprocess
        engine_dir = self.tmp / 'pinned'
        engine_dir.mkdir()
        (engine_dir / 'engine').write_text('#!/bin/sh\ngrep Cpus_allowed_list /proc/self/status\n')
        (engine_dir / 'engine').chmod(0o755)
        out = subprocess.run(['taskset', '-c', '4', c.BOX, 'play', str(engine_dir), './engine'],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(out.stdout.split()[-1], '4', out.stderr)

    def test_missing_provider_package_is_reported(self):
        self.patch(c, "PI_AGENT", self.tmp / "empty")
        with self.assertRaises(SystemExit):
            c.provider_extensions("claude-bridge/claude-haiku-5-5", self.tmp)

    def test_blood_suffix_selects_language_and_source(self):
        if not shutil.which("blood"):
            self.skipTest("Blood toolchain not installed")
        self.run_build("stub-blood")
        _, events = self.audit_of("stub-blood")
        started = next(e for e in events if e["event"] == "started")
        self.assertEqual(started["language"], "Blood")
        work = self.tmp / "blood-submission"
        work.mkdir()
        (work / "verify.py").touch()
        (work / "main.blood").write_text("namespace x\n")
        (work / "PROVENANCE.md").write_text("notes\n")
        (work / "engine").write_bytes(b"\x7fELF" + b"\0" * 60)
        (work / "engine").chmod(0o755)
        self.assertEqual(c.submission_issues(work, "Blood"), [])
        self.assertEqual(c.submission_issues(work), [])
        # A shell launcher or non-Blood source does not satisfy a -blood build.
        (work / "engine").write_text("#!/bin/sh\nexec python3 engine.py\n")
        (work / "engine").chmod(0o755)
        self.assertIn("compiled ELF binary", " ".join(c.submission_issues(work, "Blood")))
        self.assertIn("compiled ELF binary", c.readiness(work, 11, "feedback", "Blood"))
        (work / "engine").write_bytes(b"\x7fELF" + b"\0" * 60)
        (work / "engine").chmod(0o755)
        (work / "engine.py").write_text("print('hi')\n")
        self.assertIn("non-Blood implementation source", " ".join(c.submission_issues(work, "Blood")))
        (work / "engine.py").unlink()
        (work / "main.blood").unlink()
        self.assertIn(".blood files", " ".join(c.submission_issues(work, "Blood")))
        self.assertIn("implementation source", " ".join(c.submission_issues(work)))
        (work / "main.blood").write_text("namespace x\n")
        (work / ".blood").mkdir()
        self.assertIn("Remove symlinks", c.submission_issues(work, "Blood")[0])

    def test_blood_prompt_requires_real_search_and_engine(self):
        self.assertIn("Blood engine strength requirement", c.PROMPT)
        for phrase in ("iterative-deepening", "alpha-beta", "quiescence", "static SAN-tag"):
            self.assertIn(phrase, c.PROMPT)
        note = c.header("strong-blood", "Blood", 11, {})
        self.assertIn("full FEN/board state", note)
        self.assertIn("alpha-beta search", note)
        self.assertIn("SAN-tag", note)

    def test_blood_toolchain_is_required(self):
        from unittest import mock
        with mock.patch.object(c.shutil, "which", return_value=None):
            with self.assertRaisesRegex(SystemExit, "Blood"):
                c.require_toolchain("Blood")
        c.require_toolchain("Python")

    def test_blood_skill_is_required(self):
        from unittest import mock
        with mock.patch.object(c, "BLOOD_SKILL", self.tmp / "missing-skill"):
            with self.assertRaisesRegex(SystemExit, "Blood skill"):
                c.skills_for("Blood")
        self.assertEqual(c.skills_for("Python"), [])
        self.assertEqual(c.skills_for("Blood"), [c.BLOOD_SKILL])

    @unittest.skipUnless(shutil.which("blood"), "Blood toolchain not installed")
    def test_blood_build_launches_pi_with_blood_skill(self):
        log = self.tmp / "argv.jsonl"
        self.setenv("FAKE_PI_ARGV", str(log))
        self.run_build("stub-blood")
        commands = [json.loads(line) for line in log.read_text().splitlines() if line.strip()]
        turns = [argv for argv in commands if "--print" in argv]
        self.assertTrue(turns)
        for argv in turns:
            self.assertIn("--no-skills", argv)
            self.assertEqual(argv[argv.index("--skill") + 1], str(c.BLOOD_SKILL))
        log.unlink()
        self.run_build("plain-py")
        commands = [json.loads(line) for line in log.read_text().splitlines() if line.strip()]
        turns = [argv for argv in commands if "--print" in argv]
        self.assertTrue(turns)
        for argv in turns:
            self.assertNotIn("--skill", argv)

    @unittest.skipUnless(shutil.which("blood"), "Blood toolchain not installed")
    def test_blood_engine_builds_and_runs_in_sandbox(self):
        work = self.tmp / "blood-engine"
        work.mkdir()
        (work / "package.blood").write_text(BLOOD_PACKAGE)
        (work / "main.blood").write_text(BLOOD_ENGINE)
        script = ("set -e\n"
                  "test -f /skills/blood/SKILL.md\n"
                  "blood --version\n"
                  "blood check\nblood test\nblood lint\n"
                  "blood build -o engine\n")
        build = subprocess.run([c.BOX, "build", str(work), "bash", "-s"], input=script,
                               capture_output=True, text=True, timeout=180)
        self.assertEqual(build.returncode, 0, build.stderr)
        self.assertIn("ok: check", build.stdout)
        self.assertIn("0 lint findings", build.stdout)
        (work / "PROVENANCE.md").write_text("sandbox fixture\n")
        self.assertEqual(c.submission_issues(work), [])
        self.assertEqual(c.submission_issues(work, "Blood"), [])
        request = ('{"type":"choose","fen":"x","turn":"white",'
                   '"legal_moves":["e4","Nf3"],"ply":0,"error":null}\n')
        play = subprocess.run([c.BOX, "play", str(work), "./engine"], input=request,
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(play.returncode, 0, play.stderr)
        self.assertEqual(json.loads(play.stdout), {"type": "move", "san": "e4"})
        hidden = subprocess.run([c.BOX, "play", str(work), "bash", "-s"],
                                input="command -v blood && exit 1\ntest ! -e /skills/blood\n",
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(hidden.returncode, 0, hidden.stderr)

    def test_mbt_suffix_selects_language_and_source(self):
        if not shutil.which("moon"):
            self.skipTest("MoonBit toolchain not installed")
        self.run_build("stub-mbt")
        _, events = self.audit_of("stub-mbt")
        started = next(e for e in events if e["event"] == "started")
        self.assertEqual(started["language"], "MoonBit")
        work = self.tmp / "moonbit-submission"
        work.mkdir()
        (work / "verify.py").touch()
        (work / "moon.mod").write_text(MOONBIT_MOD)
        (work / "moon.pkg").write_text(MOONBIT_PKG)
        (work / "main.mbt").write_text("fn main {}\n")
        (work / "PROVENANCE.md").write_text("notes\n")
        (work / "engine").write_bytes(b"\x7fELF" + b"\0" * 60)
        (work / "engine").chmod(0o755)
        self.assertEqual(c.submission_issues(work, "MoonBit"), [])
        self.assertEqual(c.submission_issues(work), [])
        # A shell launcher or non-MoonBit source does not satisfy a -mbt build.
        (work / "engine").write_text("#!/bin/sh\nexec python3 engine.py\n")
        (work / "engine").chmod(0o755)
        self.assertIn("compiled ELF binary", " ".join(c.submission_issues(work, "MoonBit")))
        self.assertIn("compiled ELF binary", c.readiness(work, 11, "feedback", "MoonBit"))
        (work / "engine").write_bytes(b"\x7fELF" + b"\0" * 60)
        (work / "engine").chmod(0o755)
        (work / "engine.py").write_text("print('hi')\n")
        self.assertIn("non-MoonBit implementation source", " ".join(c.submission_issues(work, "MoonBit")))
        (work / "engine.py").unlink()
        (work / "main.mbt").unlink()
        self.assertIn(".mbt files", " ".join(c.submission_issues(work, "MoonBit")))
        self.assertIn("implementation source", " ".join(c.submission_issues(work)))
        (work / "main.mbt").write_text("fn main {}\n")
        (work / "_build").mkdir()
        self.assertIn("Remove symlinks", c.submission_issues(work, "MoonBit")[0])

    def test_moonbit_prompt_requires_real_search_and_engine(self):
        self.assertIn("MoonBit engine strength requirement", c.PROMPT)
        for phrase in ("iterative-deepening", "alpha-beta", "quiescence", "@async.now()"):
            self.assertIn(phrase, c.PROMPT)
        for phrase in ("/skills/moonbit-skills/moonbit-orientation/SKILL.md",
                       "/skills/moonbit-skills/moonbit-agent-guide/SKILL.md",
                       "moon.pkg", "moon build --target native"):
            self.assertIn(phrase, c.PROMPT)
        note = c.header("strong-mbt", "MoonBit", 11, {})
        self.assertIn("full FEN/board state", note)
        self.assertIn("alpha-beta search", note)
        self.assertIn("SAN-tag", note)
        self.assertIn("moon build --target native", note)

    def test_moonbit_toolchain_is_required(self):
        from unittest import mock
        with mock.patch.object(c.shutil, "which", return_value=None):
            with self.assertRaisesRegex(SystemExit, "MoonBit"):
                c.require_toolchain("MoonBit")
        c.require_toolchain("Python")

    def test_moonbit_skill_is_required(self):
        from unittest import mock
        with mock.patch.object(c, "MOONBIT_SKILL", self.tmp / "missing-skill"):
            with self.assertRaisesRegex(SystemExit, "MoonBit skill"):
                c.skills_for("MoonBit")
        self.assertEqual(c.skills_for("Python"), [])
        expected = [c.MOONBIT_SKILL / "moonbit-orientation",
                    c.MOONBIT_SKILL / "moonbit-agent-guide"]
        self.assertEqual(c.skills_for("MoonBit"), expected)
        self.assertTrue(all((skill / "SKILL.md").is_file() for skill in expected))

    @unittest.skipUnless(shutil.which("moon"), "MoonBit toolchain not installed")
    def test_moonbit_build_launches_pi_with_moonbit_skill(self):
        log = self.tmp / "argv.jsonl"
        self.setenv("FAKE_PI_ARGV", str(log))
        self.run_build("stub-mbt")
        commands = [json.loads(line) for line in log.read_text().splitlines() if line.strip()]
        turns = [argv for argv in commands if "--print" in argv]
        self.assertTrue(turns)
        expected = [str(skill) for skill in c.skills_for("MoonBit")]
        for argv in turns:
            self.assertIn("--no-skills", argv)
            skills = [argv[i + 1] for i, arg in enumerate(argv) if arg == "--skill"]
            self.assertEqual(skills, expected)
        log.unlink()
        self.run_build("plain-py")
        commands = [json.loads(line) for line in log.read_text().splitlines() if line.strip()]
        turns = [argv for argv in commands if "--print" in argv]
        self.assertTrue(turns)
        for argv in turns:
            self.assertNotIn("--skill", argv)

    @unittest.skipUnless(shutil.which("moon"), "MoonBit toolchain not installed")
    def test_moonbit_engine_builds_and_runs_in_sandbox(self):
        work = self.tmp / "moonbit-engine"
        work.mkdir()
        (work / "moon.mod").write_text(MOONBIT_MOD)
        (work / "moon.pkg").write_text(MOONBIT_PKG)
        (work / "main.mbt").write_text(MOONBIT_ENGINE)
        script = ("set -e\n"
                  "test -f /skills/moonbit-skills/moonbit-orientation/SKILL.md\n"
                  "test -f /skills/moonbit-skills/moonbit-agent-guide/SKILL.md\n"
                  "moon version --all\n"
                  "moon fmt\nmoon check --target native --deny-warn\n"
                  "moon test --target native\n"
                  "moon build --target native --release --strip\n"
                  "cp _build/native/release/build/mbt_center.exe engine\n"
                  "rm -rf _build .mooncakes .repos\n")
        build = subprocess.run([c.BOX, "build", str(work), "bash", "-s"], input=script,
                               capture_output=True, text=True, timeout=180)
        self.assertEqual(build.returncode, 0, build.stderr)
        self.assertIn("Total tests: 4, passed: 4", build.stdout)
        self.assertIn("mbt_center.exe", build.stdout)
        (work / "PROVENANCE.md").write_text("sandbox fixture\n")
        self.assertEqual(c.submission_issues(work), [])
        self.assertEqual(c.submission_issues(work, "MoonBit"), [])
        request = ('{"type":"choose","fen":"x","turn":"white",'
                   '"legal_moves":["e4","Nf3"],"ply":0,"error":null}\n')
        play = subprocess.run([c.BOX, "play", str(work), "./engine"], input=request,
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(play.returncode, 0, play.stderr)
        self.assertEqual(json.loads(play.stdout), {"type": "move", "san": "e4"})
        hidden = subprocess.run([c.BOX, "play", str(work), "bash", "-s"],
                                input="command -v moon && exit 1\ntest ! -e /skills/moonbit-skills\ntest ! -e /moon\n",
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(hidden.returncode, 0, hidden.stderr)


if __name__ == "__main__":
    unittest.main()
