#!/usr/bin/env python3
"""Offline contestant workspace; Pi only generates text, never executes host tools."""
import argparse
from datetime import datetime, timezone
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent
EVENT = ROOT / 'records/season-4'
BASE = 'http://127.0.0.1:8180'
PROMPT = (ROOT / 'tools/season4-prompt.md').read_text()
BOX = ROOT / 'tools/season4-sandbox'
BLOOD_SKILL = ROOT / 'tools/blood-skill'
MOONBIT_SKILL = ROOT / 'tools/moonbit-skills'
MOONBIT_SKILL_NAMES = ('moonbit-orientation', 'moonbit-agent-guide')
LANG = dict(c='C', cpp='C++', go='Go', py='Python', rust='Rust', java='Java', ts='TypeScript', js='JavaScript', blood='Blood', mbt='MoonBit')
PI_AGENT = Path(os.environ.get('PI_CODING_AGENT_DIR', Path.home()/'.pi/agent'))
# Providers that exist only as Pi extensions. --no-extensions hides them, so they are
# loaded explicitly with -e. Anthropic and OpenAI API-key models are built into Pi.
PROVIDER_EXTENSIONS = {
    'claude-bridge': ['pi-claude-bridge/src/index.ts'],
    'openai-codex': ['pi-codex-native/src/extension.ts',
                     'pi-codex-native/node_modules/@luan.sh/pi-libtui/src/extension.ts'],
}


def active():
    with urlopen(BASE + '/tournament', timeout=5) as response:
        event = json.load(response)
    if event.get('event') != 'season-4' or event.get('file') != 'games.json':
        raise SystemExit('Expected the Season 4 server on port 8180')
    with (EVENT / 'manifest.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        raise SystemExit('Start the Season 4 --follow runner first (see TOURNAMENT.md)')


def submission_issues(work, language=None):
    size = 0
    source = False
    source_suffixes = set()
    implementation = {'.rs','.c','.cc','.cpp','.py','.ts','.go','.js','.java','.h','.hpp','.blood','.mbt'}
    source_exts = implementation - {'.h', '.hpp'}
    for count, p in enumerate(work.rglob('*'), 1):
        mode = p.lstat().st_mode
        if count > 1000 or not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)) or p.name in (
                '.git', '.pi', '__pycache__', '.blood', '_build', '.mooncakes', '.repos'):
            return ['Remove symlinks, caches, special files and unnecessary outputs (1000 file limit).']
        size += p.lstat().st_size
        if size > 64 * 1024**2:
            return ['Submission too large.']
        if stat.S_ISREG(mode) and p.name != 'verify.py':
            suffix = p.suffix
            if suffix in implementation:
                source_suffixes.add(suffix)
            if suffix in source_exts:
                source = True
    issues = []
    engine = work/'engine'
    if not engine.is_file() or not os.access(engine, os.X_OK):
        issues.append('Provide executable ./engine.')
    if not (work/'PROVENANCE.md').is_file() or not (work/'PROVENANCE.md').stat().st_size:
        issues.append('Missing PROVENANCE.md.')
    if language == 'Blood':
        if '.blood' not in source_suffixes:
            issues.append('Include Blood implementation source (.blood files).')
        if any(suffix != '.blood' for suffix in source_suffixes):
            issues.append('Blood build must not include non-Blood implementation source.')
        if engine.is_file():
            with engine.open('rb') as stream:
                magic = stream.read(4)
            if magic != b'\x7fELF':
                issues.append('Blood ./engine must be the compiled ELF binary from `blood build -o engine`, not a script.')
    elif language == 'MoonBit':
        if '.mbt' not in source_suffixes:
            issues.append('Include MoonBit implementation source (.mbt files).')
        if any(suffix != '.mbt' for suffix in source_suffixes):
            issues.append('MoonBit build must not include non-MoonBit implementation source.')
        if engine.is_file():
            with engine.open('rb') as stream:
                magic = stream.read(4)
            if magic != b'\x7fELF':
                issues.append('MoonBit ./engine must be the compiled ELF binary from `moon build --target native` (copy the built .exe to ./engine), not a script.')
    elif not source:
        issues.append('Include your implementation source.')
    return issues


def validate(work, language=None):
    return next(iter(submission_issues(work, language)), None)


def require_toolchain(language):
    if language == 'Blood' and not shutil.which('blood'):
        raise SystemExit('Install the Blood toolchain (https://github.com/anomalyco/blood) '
                         'so `blood` is on PATH before launching a *-blood engine')
    if language == 'MoonBit' and not shutil.which('moon'):
        raise SystemExit('Install the MoonBit toolchain (https://www.moonbitlang.com/download/) '
                         'so `moon` is on PATH before launching a *-mbt engine')


def skills_for(language):
    if language == 'Blood':
        if not (BLOOD_SKILL / 'SKILL.md').is_file():
            raise SystemExit(f'Blood skill is missing at {BLOOD_SKILL}/SKILL.md')
        return [BLOOD_SKILL]
    if language == 'MoonBit':
        skills = [MOONBIT_SKILL / name for name in MOONBIT_SKILL_NAMES]
        for skill in skills:
            if not (skill / 'SKILL.md').is_file():
                raise SystemExit(f'MoonBit skill is missing at {skill}/SKILL.md')
        return skills
    return []


def readiness(work, turn, message, language=None):
    marker = f'Submission check (turn {turn}/40):'
    if turn not in (11, 30, 35, 38, 40) or marker in message.splitlines():
        return message
    issues = submission_issues(work, language)
    if turn == 11 and not issues:
        return message
    status = ('Fix now: ' + ' '.join(issues) if issues else
              'Packaging checks pass. Submit QUALIFY if ready.')
    deadline = ('Final development turn. Valid builds auto-submit after this action.' if turn == 40
                else f'{40-turn} development turns left after this one.')
    return f'{message}\n{marker}\n{status} {deadline}\n'


def timestamp():
    return datetime.now(timezone.utc).isoformat()


class Audit:
    def __init__(self, name):
        parent = EVENT/'audit'/name
        parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = Path(tempfile.mkdtemp(prefix=time.strftime('%Y%m%dT%H%M%SZ-', time.gmtime()), dir=parent))
        (self.path/'prompt.md').write_text(PROMPT)
        print(f'Organizer audit: {self.path}', flush=True)

    def log(self, event, **details):
        with (self.path/'events.jsonl').open('a') as stream:
            stream.write(json.dumps({'time':timestamp(), 'event':event, **details}) + '\n')


# A qualification lane is two CPUs: the candidate runs alone on the first, while the driver and the
# reference engines run on the second. Each move is timed against 1 s, so no other engine may share
# a candidate's CPU. Sandbox builds are pinned to the CPUs left over.
QUAL_LANES = int(os.environ.get('CHESS_QUAL_LANES', '6'))
LANE_POLL = 5  # seconds between checks for a free lane


def build_cpus():
    start = 2 * QUAL_LANES
    total = os.cpu_count() or 0
    return f'{start}-{total - 1}' if total > start else None


def build_prefix():
    cpus = build_cpus()
    return ['taskset', '-c', cpus] if cpus else []


def acquire_lane(name, audit, turn):
    announced = False
    while True:
        for lane in range(QUAL_LANES):
            handle = (EVENT / 'lanes' / f'{lane}.lock').open('a')
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return lane, handle
            except BlockingIOError:
                handle.close()
        if not announced:
            print(f'{name}: all {QUAL_LANES} qualification lanes busy; waiting...', flush=True)
            audit.log('lane_wait', turn=turn)
            announced = True
        time.sleep(LANE_POLL)


def qualify(work, name, metadata, audit, turn):
    # Shared lock: an old-code qualification holds the shared file exclusively and blocks us.
    shared = (EVENT / 'qualify.lock').open('a')
    try:
        fcntl.flock(shared, fcntl.LOCK_SH)
        lane, handle = acquire_lane(name, audit, turn)
        try:
            return qualify_now(work, name, metadata, audit, turn, lane)
        finally:
            handle.close()
    finally:
        shared.close()


def record_diagnostics(name, audit, turn, lane):
    # Advisory only: no position, move or score goes back to the contestant.
    try:
        result = subprocess.run(['taskset', '-c', str(2 * lane), sys.executable,
                                 'tools/season4-diagnostics.py', name], cwd=ROOT,
                                capture_output=True, text=True, check=True, timeout=60)
        report = json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        report = {'error': str(exc)[:200]}
    audit.log('diagnostics', turn=turn, report=report)
    print('Advisory diagnostics:', {k: v for k, v in report.items() if k != 'probes'}, flush=True)


def qualify_now(work, name, metadata, audit, turn, lane):
    problem = validate(work, metadata.get('language') or LANG.get(name.rsplit('-', 1)[-1]))
    if problem:
        audit.log('validation_failed', turn=turn, reason=problem)
        return problem
    active()
    dest = EVENT / 'entries' / name
    receipt = EVENT / 'passes' / (name + '.json')
    print('Running mandatory qualification (30 games)...', flush=True)
    # No untrusted processes survive the preceding bubblewrap invocation.
    shutil.copytree(work, dest)
    try:
        hashes = {str(p.relative_to(dest)): hashlib.sha256(p.read_bytes()).hexdigest()
                  for p in sorted(dest.rglob('*')) if p.is_file()}
        audit.log('qualification_started', turn=turn, sha256=hashes, lane=lane)
        env = {**os.environ, 'CHESS_QUAL_CANDIDATE_CPU': str(2 * lane)}
        result = subprocess.run(['taskset', '-c', str(2 * lane + 1), 'node', 'ts/server.ts', '--qualify-entry', name],
                                cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=None, timeout=9000)
        if not result.stdout:
            raise SystemExit('Qualification infrastructure error; no report received')
        report = json.loads(result.stdout)
        audit.log('qualification_result', turn=turn, exit_code=result.returncode, report=report)
        print(json.dumps(report), flush=True)
        if not report['passed']:
            receipt.unlink(missing_ok=True)
            metadata['failed_qualification'] = report
            return json.dumps(report)
        if result.returncode or not receipt.exists():
            raise SystemExit('Missing qualification receipt')
        submission = {**metadata, 'submitted_at':timestamp(), 'sha256':hashes}
        (EVENT / 'submissions' / (name+'.json')).write_text(json.dumps(submission, indent=2))
        audit.log('submitted', turn=turn, receipt=json.loads(receipt.read_text()))
    finally:
        if not receipt.exists():
            shutil.rmtree(dest)
    record_diagnostics(name, audit, turn, lane)
    for _ in range(60):
        if name in json.loads((EVENT/'manifest.json').read_text())['engines']:
            audit.log('registered', turn=turn)
            print(f'Entered {name}: {BASE}/leaderboard', flush=True)
            return None
        time.sleep(1)
    raise SystemExit('Pass saved; registration pending. Check the --follow runner.')


def provider_extensions(model, config):
    provider = model.split('/', 1)[0]
    paths = []
    for relative in PROVIDER_EXTENSIONS.get(provider, []):
        path = PI_AGENT / 'npm/node_modules' / relative
        if not path.is_file():
            raise SystemExit(f'{provider} needs {path}; install the Pi package first')
        paths.append(path)
    if provider == 'claude-bridge':
        # Default preset would prepend Claude Code's own system prompt; memory stays off.
        (config / 'claude-bridge.json').write_text(json.dumps(
            {'provider': {'systemPromptPreset': False, 'autoMemoryEnabled': False}}))
    return paths


def extension_manifest(paths):
    return [{'path': str(p.relative_to(PI_AGENT)), 'sha256': hashlib.sha256(p.read_bytes()).hexdigest()}
            for p in paths]


def parse_model(model):
    provider, sep, model_id = model.partition('/')
    if not sep or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', provider) or not model_id or \
            not re.fullmatch(r'\S{1,200}', model_id):
        raise SystemExit('Use provider/model exactly as `pi --list-models` shows it, e.g. zai/glm-5.3-flash')
    return provider, model_id


VENDOR = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]*')


def provider_extension_paths():
    root = PI_AGENT / 'npm/node_modules'
    return [root / rel for rels in PROVIDER_EXTENSIONS.values() for rel in rels if (root / rel).is_file()]


def listed_models(model_id):
    # Every (vendor, model) row Pi lists for this exact ID, across all known provider extensions.
    cmd = ['pi', '--offline', '--no-extensions',
           *[part for path in provider_extension_paths() for part in ('-e', str(path))],
           '--list-models', model_id]
    listing = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    if listing.returncode:
        raise SystemExit(f'pi --list-models failed ({listing.returncode}): {listing.stderr.strip()[-300:]}')
    output = listing.stdout
    rows = []
    for line in output.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] not in ('provider',) and not line.startswith('Warning') and parts[1] == model_id:
            rows.append(parts[0])
    return rows


def select_vendor(model, vendor):
    # Returns (vendor, model ID, how). Several vendors can serve one name (zai, opencode, openrouter),
    # so a bare name is accepted only when exactly one vendor lists it.
    if vendor:
        if not VENDOR.fullmatch(vendor):
            raise SystemExit('Invalid --vendor name')
        return vendor, model, 'flag'
    if '/' in model:
        provider, model_id = parse_model(model)
        return provider, model_id, 'vendor/model'
    rows = sorted(listed_models(model))
    if len(rows) == 1:
        return rows[0], model, 'unique'
    if not rows:
        raise SystemExit(f'No vendor lists {model}. Check: pi --list-models {model}')
    raise SystemExit(f"{model} is served by several vendors: {', '.join(rows)}. Choose one with "
                     f'--vendor NAME, or write NAME/{model}.')


def pi_command(provider, model_id, thinking, config, extensions, mode, skills=()):
    return ['pi', '--agent-dir', str(config), '--offline', '--no-tools', '--no-extensions',
            *[part for path in extensions for part in ('-e', str(path))],
            '--no-mcp', '--no-skills',
            *[part for path in skills for part in ('--skill', str(path))],
            '--no-themes', '--no-prompt-templates', '--no-context-files',
            '--no-approve', '--provider', provider, '--model', model_id, '--thinking', thinking,
            '--system-prompt', PROMPT, *mode]


def resolve_model(provider, model_id, thinking, config, extensions, tmp):
    # Pi's --model matching is fuzzy: `--provider zai --model glm-5.3-flas` resolves to glm-5.3-flash.
    # Ask Pi which model it would run. get_state sends no prompt, so no inference happens.
    cmd = pi_command(provider, model_id, thinking, config, extensions, ['--mode', 'rpc'])
    cmd += ['--session-dir', str(tmp / 'resolve-sessions')]
    errors = tmp / 'resolve-stderr.log'
    with errors.open('w') as stderr_file:
        proc = subprocess.Popen(cmd, cwd=tmp, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=stderr_file, text=True)
    timer = threading.Timer(120, proc.kill)
    timer.start()
    response = None
    try:
        proc.stdin.write(json.dumps({'id': 'resolve', 'type': 'get_state'}) + '\n')
        proc.stdin.flush()
        for line in proc.stdout:
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            if message.get('type') == 'response' and message.get('id') == 'resolve':
                response = message
                break
    finally:
        timer.cancel()
        proc.kill()
        proc.wait()
        for pipe in (proc.stdin, proc.stdout):
            with contextlib.suppress(OSError):
                pipe.close()
    if not response or not response.get('success'):
        tail = errors.read_text()[-500:].strip()
        raise SystemExit(f'Pi did not resolve {provider}/{model_id}: {response or "no response"} {tail}'.rstrip())
    resolved = response['data']['model']
    if resolved.get('provider') != provider or resolved.get('id') != model_id:
        raise SystemExit(f"Refusing {provider}/{model_id}: Pi would run "
                         f"{resolved.get('provider')}/{resolved.get('id')}")
    return {'provider': provider, 'id': model_id, 'api': resolved.get('api'),
            'baseUrl': resolved.get('baseUrl'), 'name': resolved.get('name')}


def verify_session(sessions, identity):
    # Every assistant answer must come from the exact provider and model that was resolved.
    records = [json.loads(line) for log in sorted(sessions.rglob('*.jsonl'))
               for line in log.read_text().splitlines() if line.strip()]
    if not records:
        raise SystemExit('Missing Pi session log; refusing unaudited execution')
    answers = [r['message'] for r in records if r.get('type') == 'message'
               and r.get('message', {}).get('role') == 'assistant']
    seen = [(m.get('provider'), m.get('model')) for m in answers]
    if not answers or any(pair != (identity['provider'], identity['id']) for pair in seen):
        raise SystemExit(f"Model mismatch or no reply recorded: expected "
                         f"{identity['provider']}/{identity['id']}, session shows {seen}")


def retain_provider_state(config, audit):
    # Codex diagnostics and bridge session state live in the per-build agent dir, which is deleted.
    for name in ('logs', 'claude-bridge'):
        if (config / name).is_dir():
            shutil.copytree(config / name, audit.path / 'provider' / name)


def retain_workspace(work, audit):
    # Without this, an abort after many turns deletes the only copy of the engine.
    if work.is_dir():
        shutil.copytree(work, audit.path / 'workspace', dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns('target', 'node_modules', '__pycache__', '*.class', '.blood', '_build', '.mooncakes', '.repos'))


HARNESS = 'session-v1'  # one Pi session per build: Pi keeps the conversation, the launcher sends new messages only


def is_answer(record):
    return record.get('type') == 'message' and record.get('message', {}).get('role') == 'assistant'


def session_answers(session):
    records = [json.loads(line) for line in session.read_text().splitlines() if line.strip()]
    return [r['message'] for r in records if is_answer(r)]


def verify_turn(session, identity, expected):
    answers = session_answers(session)
    seen = [(m.get('provider'), m.get('model')) for m in answers]
    if any(pair != (identity['provider'], identity['id']) for pair in seen):
        raise SystemExit(f"Model mismatch: expected {identity['provider']}/{identity['id']}, session shows {seen}")
    # expected is the previous raw record count plus one. Pi logs failed attempts too.
    new = answers[expected - 1:]
    if (not new or new[-1].get('stopReason') in ('error', 'aborted')
            or any(m.get('stopReason') != 'error' for m in new[:-1])):
        raise SystemExit('Expected exactly one completed Pi reply after any failed attempts')
    return new[-1]


def verify_saved_retry(session, identity, answer):
    records = [json.loads(line) for line in session.read_text().splitlines() if line.strip()]
    last_user = max((i for i, r in enumerate(records) if r.get('message', {}).get('role') == 'user'), default=-1)
    before = sum(is_answer(r) for r in records[:last_user])
    if last_user < 0 or sum(is_answer(r) for r in records[last_user:]) < 2:
        raise SystemExit('No saved retry for the last request')
    reply = verify_turn(session, identity, before + 1)
    text = ''.join(b['text'] for b in reply['content'] if b['type'] == 'text').strip()
    if reply.get('stopReason') != 'stop' or not text or text != answer:
        raise SystemExit('Saved Pi retry does not match the audited reply')


def trim_to_last_answer(session):
    # A timed-out turn can leave its user message unanswered; resuming must not repeat it.
    lines = session.read_text().splitlines(keepends=True)
    answered = [i for i, line in enumerate(lines) if line.strip() and is_answer(json.loads(line))]
    if not answered:
        raise SystemExit('No completed answer in the saved session; cannot resume')
    session.write_text(''.join(lines[:answered[-1] + 1]))


QWEN_END = '\n</parameter>\n</function>\n</tool_call>'
QWEN_SUBMIT = '<tool_call>\n<function=QUALIFY' + QWEN_END


def requests_qualification(answer):
    if answer == QWEN_SUBMIT:
        return True
    if '<tool_call' in answer:
        return False
    # Never treat a command block (even an unfinished one) as a submission.
    return ('```' not in answer and '~~~' not in answer
            and answer.rstrip().split('\n')[-1].strip() == 'QUALIFY')


ATEM_END = '</atem:parameter>\n</atem:invoke>\n</atem:function_calls>'


def command_block(answer):
    # Some quantized models leak the end of a JSON wrapper after the closing fence.
    if answer.endswith('\n```"}'):
        answer = answer[:-2]
        if answer.count('```') != 2:
            return None
    if answer.startswith('<tool_call'):
        if not answer.endswith(QWEN_END):
            return None
        body = answer[:-len(QWEN_END)].removesuffix('\n```')
        match = re.fullmatch(r'<tool_call>\n<function=bash>\n<parameter=(.+)', body, re.S)
        if not match or not match[1].strip() or re.search(
                r'```|~~~|</?(?:tool_call|function|parameter|atem:)\b', match[1]):
            return None
        return match
    if answer.endswith(ATEM_END):
        # Accept only a replacement closing fence, never an XML tool invocation.
        body = answer[:-len(ATEM_END)]
        match = re.fullmatch(r'```(?:bash|sh)[ \t]*\n(.+)', body, re.S)
        if not match or not match[1].strip() or re.search(r'```|~~~|</?atem:', match[1]):
            return None
        return match
    return re.fullmatch(r'```(?:bash|sh)\s*\n(.*)\n```', answer, re.S)


def check_format(answer, audit, turn):
    if requests_qualification(answer) or command_block(answer):
        audit.format_failures = 0
        return
    audit.format_failures = getattr(audit, 'format_failures', 0) + 1
    audit.log('format_rejected', turn=turn, consecutive=audit.format_failures)
    if audit.format_failures >= 5 and turn not in (40, 50):
        raise SystemExit(f'Five consecutive unrecognized replies ending on turn {turn}; check audit before restarting')


def format_feedback(answer):
    if '</atem:' in answer:
        problem = 'Unexpected XML tool-call tags. Remove the tags.'
    elif answer.startswith(('```bash', '```sh')) and not answer.endswith('\n```'):
        problem = 'Missing closing Markdown fence.'
    else:
        problem = 'Expected one Bash block without surrounding text, or QUALIFY alone.'
    return (f'Nothing was executed. {problem} Resend the complete command starting with '
            '```bash on its own line and ending with three backticks (```) on their own line.')


def finish_development(feedback, work, turn, audit, name, metadata):
    language = metadata.get('language') or LANG.get(name.rsplit('-', 1)[-1])
    if turn != 40 or validate(work, language):
        return feedback
    audit.log('qualification_requested', turn=turn, automatic=True)
    return qualify(work, name, metadata, audit, turn)


def execute_answer(answer, work, turn, audit, name, metadata):
    if audit is not None:
        check_format(answer, audit, turn)
    feedback = run_action(answer, work, turn, audit, name, metadata)
    if requests_qualification(answer):
        return feedback
    return finish_development(feedback, work, turn, audit, name, metadata)


def run_action(answer, work, turn, audit, name, metadata):
    # Returns feedback for the model, or None when qualification passed.
    if requests_qualification(answer):
        audit.log('qualification_requested', turn=turn)
        return qualify(work, name, metadata, audit, turn)
    block = command_block(answer)
    if not block:
        return format_feedback(answer)
    log = f'output-{turn:02d}.log'
    command = block[1] + '\n'
    audit.log('sandbox_command', turn=turn, command=command, output=log)
    with tempfile.TemporaryFile() as output:
        try:
            run = subprocess.run([*build_prefix(), BOX, 'build', work, 'bash', '-s'], input=command.encode(),
                                 stdout=output, stderr=subprocess.STDOUT, timeout=180)
            audit.log('sandbox_exit', turn=turn, exit_code=run.returncode)
            output.seek(max(0, output.tell() - 12000))
            feedback = f'exit {run.returncode}: ' + output.read().decode(errors='replace')
        except subprocess.TimeoutExpired:
            audit.log('sandbox_timeout', turn=turn)
            feedback = 'Sandbox command timed out after 180s.'
        finally:
            output.seek(0)
            with (audit.path / log).open('xb') as saved:
                shutil.copyfileobj(output, saved)
    return feedback


def build_turns(start, metadata, audit):
    yield from range(start, 41)
    if not metadata.get('failed_qualification'):
        raise SystemExit('Development limit reached without a failed qualification; no recovery turns')
    audit.log('recovery', turn=max(start, 41), report=metadata['failed_qualification'])
    yield from range(max(start, 41), 51)
    raise SystemExit('Recovery limit reached without qualification (50 turns)')


def header(name, language, turn, metadata):
    text = f'Engine: {name}. Language: {language}. Turn {turn}/'
    if language == 'Blood':
        note = ('\nLanguage and strength requirement: implement a real chess engine entirely in Blood '
                '(.blood sources) with full FEN/board state, legal move simulation, iterative-deepening '
                'alpha-beta search, material plus positional evaluation, and tactical quiescence. A static '
                'SAN-tag or fallback heuristic is not acceptable. Build ./engine as a compiled binary with '
                '`blood build -o engine`; shell launchers and other implementation languages are rejected.\n')
    elif language == 'MoonBit':
        note = ('\nLanguage and strength requirement: implement a real chess engine entirely in MoonBit '
                '(.mbt sources) with full FEN/board state, legal move simulation, iterative-deepening '
                'alpha-beta search, material plus positional evaluation, and tactical quiescence. A static '
                'SAN-tag or fallback heuristic is not acceptable. Build ./engine as a compiled native binary '
                'with `moon build --target native --release --strip`; shell launchers and other implementation '
                'languages are rejected.\n')
    else:
        note = ''
    if turn <= 40:
        return text + '40.\n' + note
    return (text + f'50. Recovery {turn - 40}/10. Only correct reliability, timeout or correctness bugs. '
            'No strength improvements, tuning or new features. Document repairs in PROVENANCE.md. '
            'Submit QUALIFY by turn 50. Last qualification failure:\n'
            + json.dumps(metadata['failed_qualification']) + '\n' + note)


PEG_ERROR = 'The model produced output that does not match the expected peg-native format'


def request_turn(command, cwd, message, audit, turn, session_dir, session=None):
    checkpoint = session.read_bytes() if session else None
    for attempt in range(1, 4):
        result = subprocess.run(command, cwd=cwd, input=message, text=True, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=1800)
        if (result.returncode != 1 or result.stdout.strip() or attempt == 3
                or result.stderr.strip().split('\n')[-1] != PEG_ERROR):
            return result
        # Archive the failed request outside the active session before resending it.
        archive = audit.path / f'peg-error-{turn:02d}-{attempt}'
        archive.mkdir(mode=0o700)
        if session:
            shutil.copyfile(session, archive / session.name)
            session.write_bytes(checkpoint)
        else:
            for path in session_dir.rglob('*.jsonl'):
                dest = archive / path.relative_to(session_dir)
                dest.parent.mkdir(parents=True, exist_ok=True)
                path.rename(dest)
        audit.log('pi_retry', turn=turn, attempt=attempt, reason=PEG_ERROR, archive=archive.name)
        print(f'Pi peg-native error on turn {turn}; retry {attempt}/2', flush=True)


def run_build_session(args, tmp, audit):
    work = tmp/'engine'
    work.mkdir()
    shutil.copyfile(ROOT/'chess/verifier.py', work/'verify.py')
    resume = getattr(args, 'resume', None)
    if resume:
        shutil.copytree(resume['workspace'], work, dirs_exist_ok=True)
    config = tmp/'pi'
    config.mkdir()
    for file in ('auth.json', 'models.json'):
        source = Path(os.environ.get('PI_CODING_AGENT_DIR', Path.home()/'.pi/agent'))/file
        if source.exists():
            (config/file).symlink_to(source.resolve())
    language = LANG.get(args.name.rsplit('-', 1)[-1], 'unspecified')
    require_toolchain(language)
    skills = skills_for(language)
    provider, model_id, selection = select_vendor(args.model, args.vendor)
    extensions = provider_extensions(args.model, config)
    identity = resolve_model(provider, model_id, args.thinking, config, extensions, tmp)
    cli = pi_command(provider, model_id, args.thinking, config, extensions, ['--print'], skills)
    # A stable working directory inside the audit: a resumed session looks for its original one.
    cwd = audit.path/'cwd'
    cwd.mkdir(mode=0o700)
    session_dir = audit.path/'session'
    session_dir.mkdir(mode=0o700)
    metadata = {**{k: v for k, v in vars(args).items() if k not in ('resume', 'allow_retired')}, 'language': language,
                'prompt_sha256': hashlib.sha256(PROMPT.encode()).hexdigest(), 'audit_run': audit.path.name,
                'extensions': extension_manifest(extensions), 'identity': identity, 'selection': selection,
                'harness': HARNESS, 'resumed_from': (resume or {}).get('from')}
    audit.log('started', **metadata)
    subprocess.run([BOX, 'build', work, '/bin/true'], check=True)
    session, start = None, 1
    message = f'Engine: {args.name}. Language: {language}. Turn 1/40.\n'
    if resume:
        start, message = resume['turn'], resume['message']
        if resume['session']:
            session = session_dir/'resumed.jsonl'
            shutil.copyfile(resume['session'], session)
            trim_to_last_answer(session)
        if resume.get('retry') or resume.get('submission') or resume.get('automatic'):
            if resume.get('retry'):
                verify_saved_retry(session, identity, resume['retry'])
                audit.log('model_verified', turn=start, provider=provider, model=model_id)
            audit.log('recovered_submission', turn=start, source=resume['from'])
            if resume.get('automatic'):
                feedback = finish_development('', work, start, audit, args.name, metadata)
            else:
                feedback = execute_answer(resume.get('retry') or resume['submission'], work, start, audit, args.name, metadata)
            if feedback is None:
                return
            start += 1
            if start <= 40 or (start <= 50 and metadata.get('failed_qualification')):
                message = header(args.name, language, start, metadata) + 'Organizer feedback:\n' + feedback
    for turn in build_turns(start, metadata, audit):
        print(f'{args.name}: Pi turn {turn}/{40 if turn <= 40 else 50}', flush=True)
        message = readiness(work, turn, message, language)
        audit.log('pi_request', turn=turn, message=message)
        before = len(session_answers(session)) if session else 0
        command = [*cli, '--session', str(session)] if session else [*cli, '--session-dir', str(session_dir)]
        try:
            pi_run = request_turn(command, cwd, message, audit, turn, session_dir, session)
        except subprocess.TimeoutExpired:
            audit.log('pi_timeout', turn=turn)
            raise SystemExit(f'Pi timed out on turn {turn}')
        if pi_run.returncode:
            audit.log('pi_error', turn=turn, exit_code=pi_run.returncode, stderr=pi_run.stderr[-8000:])
            last = (pi_run.stderr.strip().splitlines() or ['no stderr'])[-1]
            raise SystemExit(f'Pi exited {pi_run.returncode} on turn {turn}: {last} (details in audit)')
        answer = pi_run.stdout.strip()
        audit.log('pi_reply', turn=turn, answer=answer)
        if session is None:
            files = sorted(session_dir.rglob('*.jsonl'))
            if not files:
                raise SystemExit('Missing Pi session log; refusing unaudited execution')
            session = files[0]
        verify_turn(session, identity, before + 1)
        audit.log('model_verified', turn=turn, provider=identity['provider'], model=identity['id'])
        feedback = execute_answer(answer, work, turn, audit, args.name, metadata)
        if feedback is None:
            return
        if turn < 40 or metadata.get('failed_qualification'):
            message = (header(args.name, language, turn + 1, metadata)
                       + f'Organizer feedback on your last action:\n{feedback}\n')


def build(args, tmp):
    audit = Audit(args.name)
    runner = run_build_session if getattr(args, 'harness', HARNESS) == HARNESS else run_build_replay
    try:
        runner(args, tmp, audit)
    except BaseException as exc:
        # Never serialize command lines, credentials or the host environment.
        audit.log('aborted', error=type(exc).__name__,
                  detail=str(exc) if isinstance(exc, SystemExit) else '')
        raise
    finally:
        retain_provider_state(tmp / 'pi', audit)
        retain_workspace(tmp / 'engine', audit)


def run_build_replay(args, tmp, audit):
    # Legacy format (harness replay-v1): one fresh Pi session per turn, history replayed as text.
    work = tmp/'engine'
    work.mkdir()
    shutil.copyfile(ROOT/'chess/verifier.py',work/'verify.py')
    resume = getattr(args, 'resume', None)
    if resume:
        # Restore exactly what the aborted run had written.
        shutil.copytree(resume['workspace'], work, dirs_exist_ok=True)
    # Trusted Pi process is never started in the model-writable tree. Only the
    # model/auth configuration is available, not packages, sessions or settings.
    config = tmp/'pi'
    config.mkdir()
    for file in ('auth.json','models.json'):
        source = Path(os.environ.get('PI_CODING_AGENT_DIR', Path.home()/'.pi/agent'))/file
        if source.exists():
            (config/file).symlink_to(source.resolve())
    language = LANG.get(args.name.rsplit('-',1)[-1], 'unspecified')
    require_toolchain(language)
    skills = skills_for(language)
    provider, model_id, selection = select_vendor(args.model, args.vendor)
    extensions = provider_extensions(args.model, config)
    identity = resolve_model(provider, model_id, args.thinking, config, extensions, tmp)
    cli = pi_command(provider, model_id, args.thinking, config, extensions, ['--print'], skills)
    metadata = {**{k: v for k, v in vars(args).items() if k not in ('resume', 'allow_retired')}, 'language':language, 'prompt_sha256':hashlib.sha256(PROMPT.encode()).hexdigest(),
                'audit_run':audit.path.name, 'extensions':extension_manifest(extensions), 'identity':identity,
                'selection':selection, 'resumed_from':(resume or {}).get('from')}
    audit.log('started', **metadata)
    # Verify isolation is available before spending inference tokens. Never fall back to host execution.
    subprocess.run([BOX,'build',work,'/bin/true'],check=True)
    history = (resume or {}).get('history', '')
    for turn in build_turns((resume or {}).get('turn', 1), metadata, audit):
        print(f'{args.name}: Pi turn {turn}/{40 if turn <= 40 else 50}', flush=True)
        context = header(args.name, language, turn, metadata) + history[-70000:]
        sessions = audit.path/'sessions'/f'{turn:02d}'
        sessions.mkdir(parents=True, mode=0o700)
        context = readiness(work, turn, context, language)
        audit.log('pi_request', turn=turn, context=context)
        try:
            pi_run = request_turn([*cli, '--session-dir', str(sessions)], tmp, context, audit, turn, sessions)
        except subprocess.TimeoutExpired:
            audit.log('pi_timeout', turn=turn)
            raise SystemExit(f'Pi timed out on turn {turn}')
        if pi_run.returncode:
            audit.log('pi_error', turn=turn, exit_code=pi_run.returncode, stderr=pi_run.stderr[-8000:])
            last = (pi_run.stderr.strip().splitlines() or ['no stderr'])[-1]
            raise SystemExit(f'Pi exited {pi_run.returncode} on turn {turn}: {last} (details in audit)')
        answer = pi_run.stdout.strip()
        audit.log('pi_reply', turn=turn, answer=answer)
        verify_session(sessions, identity)
        audit.log('model_verified', turn=turn, provider=identity['provider'], model=identity['id'])
        check_format(answer, audit, turn)
        if requests_qualification(answer):
            audit.log('qualification_requested', turn=turn)
            feedback = qualify(work,args.name,metadata,audit,turn)
            if feedback is None:
                return
        else:
            block = command_block(answer)
            if not block:
                feedback = format_feedback(answer)
            else:
                log = f'output-{turn:02d}.log'
                command = block[1] + '\n'
                audit.log('sandbox_command', turn=turn, command=command, output=log)
                with tempfile.TemporaryFile() as output:
                    try:
                        run = subprocess.run([*build_prefix(),BOX,'build',work,'bash','-s'],input=command.encode(),
                                             stdout=output,stderr=subprocess.STDOUT,timeout=180)
                        audit.log('sandbox_exit', turn=turn, exit_code=run.returncode)
                        output.seek(max(0,output.tell()-12000))
                        feedback = f'exit {run.returncode}: '+output.read().decode(errors='replace')
                    except subprocess.TimeoutExpired:
                        audit.log('sandbox_timeout', turn=turn)
                        feedback = 'Sandbox command timed out after 180s.'
                    finally:
                        output.seek(0)
                        with (audit.path/log).open('xb') as saved:
                            shutil.copyfileobj(output, saved)
            feedback = finish_development(feedback, work, turn, audit, args.name, metadata)
            if feedback is None:
                return
        history += f'\nPrevious assistant action:\n{answer}\nOrganizer feedback:\n{feedback}\n'


def load_resume(audit_path):
    # The unanswered Pi request is the turn that was interrupted; its logged context is the
    # exact history the model saw, so the resumed run continues identically.
    audit = Path(audit_path)
    events = [json.loads(line) for line in (audit / 'events.jsonl').read_text().splitlines()]
    started = next((e for e in events if e['event'] == 'started'), None)
    if started is None:
        raise SystemExit(f'{audit} is not a launcher audit folder')
    if not (audit / 'workspace').is_dir():
        raise SystemExit('The workspace was not retained for this run; it cannot be resumed')
    answered = {e['turn'] for e in events if e['event'] == 'pi_reply'}
    pending = [e for e in events if e['event'] == 'pi_request' and e['turn'] not in answered]
    failure = started.get('failed_qualification')
    for event in events:
        if event['event'] == 'qualification_result' and event['report'].get('passed') is False:
            failure = event['report']
    legacy = not pending and events[-1].get('detail') == 'Turn limit reached without qualification'
    submission = retry = None
    automatic = False
    if (not pending and events[-1]['event'] == 'aborted'
            and events[-1].get('detail', '').startswith('Model mismatch or no reply recorded:')
            and events[-2]['event'] == 'pi_reply' and events[-3]['event'] == 'pi_request'
            and events[-2]['turn'] == events[-3]['turn']):
        request = events[-3]
        retry = events[-2]['answer']
        files = list((audit / 'session').glob('*.jsonl'))
        if len(files) != 1:
            raise SystemExit('Expected one saved Pi session for retry recovery')
        verify_saved_retry(files[0], started['identity'], retry)
    elif (not pending and len(events) >= 3 and events[-1]['event'] == 'aborted'
            and 'limit reached' in events[-1].get('detail', '').lower()
            and events[-2]['event'] == 'model_verified' and events[-3]['event'] == 'pi_reply'
            and events[-2]['turn'] == events[-3]['turn'] == max(answered, default=0)
            and requests_qualification(events[-3]['answer'])):
        submission = events[-3]['answer']
        request = {'turn': events[-3]['turn'], 'message': '', 'context': ''}
    elif (not pending and events[-1]['event'] == 'aborted'
          and (legacy or events[-1].get('detail', '').startswith('Development limit reached'))
          and max(answered, default=0) == 40
          and any(e['event'] == 'model_verified' and e['turn'] == 40 for e in events)
          and not any(e['event'].startswith('qualification_') and e.get('turn') == 40 for e in events)
          and not validate(audit / 'workspace', started.get('language') or LANG.get(started['name'].rsplit('-', 1)[-1]))):
        automatic = True
        request = {'turn': 40}
    elif legacy and failure and max(answered, default=0) == 40:
        last = next(e for e in reversed(events) if e['event'] == 'pi_request')
        request = {'turn': 41, 'context': last.get('context', '') + '\nDevelopment finished.\n',
                   'message': header(started['name'], started['language'], 41, {'failed_qualification': failure})}
    elif pending:
        request = pending[-1]
    else:
        raise SystemExit('Nothing to resume: ' + events[-1].get('detail', 'every Pi request was answered'))
    for sibling in audit.parent.glob('*/events.jsonl'):
        with sibling.open() as stream:
            first = json.loads(next(stream, '{}'))
            if first.get('resumed_from') == audit.name and any(json.loads(line)['event'] in ('pi_request', 'recovered_submission') for line in stream):
                raise SystemExit(f'Already resumed; use the newer audit: {sibling.parent}')
    harness = started.get('harness', 'replay-v1')
    args = argparse.Namespace(model=started['model'], thinking=started['thinking'],
                              name=started['name'], vendor=started.get('vendor'), harness=harness)
    if failure:
        args.failed_qualification = failure
    if not args.vendor and '/' not in args.model:
        args.vendor = started.get('identity', {}).get('provider')
    workspace = str(audit / 'workspace')
    if submission or retry or automatic:
        args.harness = HARNESS
        files = sorted((audit / 'session').rglob('*.jsonl'))
        return args, {'turn': request['turn'], 'from': audit.name, 'workspace': workspace,
                      'session': str(files[0]) if files else None, 'message': '', 'submission': submission, 'retry': retry, 'automatic': automatic}
    if harness == HARNESS:
        files = sorted((audit / 'session').rglob('*.jsonl'))
        # A failed first call may not have created a session, even at turn 41.
        first = not answered and (not files or not session_answers(files[0]))
        if not files and not first:
            raise SystemExit('No Pi session file was saved; this turn cannot be resumed')
        resume = {'turn': request['turn'], 'from': audit.name, 'workspace': workspace,
                  'session': None if first else str(files[0]), 'message': request['message']}
        return args, resume
    if harness != 'replay-v1':
        raise SystemExit(f'Unknown audit harness: {harness}')
    args.harness = HARNESS
    args.migrated_from = harness
    # Seed Pi once with exactly the legacy request, not a new history per turn.
    message = request['context']
    if legacy:
        message = request['message'] + message.partition('\n')[2][-70000:]
    resume = {'turn': request['turn'], 'from': audit.name, 'workspace': workspace,
              'session': None, 'message': message}
    return args, resume


def config_fingerprint(metadata):
    values = [metadata.get(k) for k in ('model', 'vendor', 'thinking', 'language', 'prompt_sha256')]
    if all(v is None for v in values):
        return None
    raw = json.dumps(values, separators=(',', ':'), ensure_ascii=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def retired_conflict(name, args):
    registry_file = EVENT / 'registry.json'
    if not registry_file.exists():
        return None
    try:
        registry = json.loads(registry_file.read_text())
    except (OSError, ValueError) as exc:
        raise SystemExit(f'Invalid engine registry {registry_file}: {exc}')
    metadata = {
        'model': getattr(args, 'model', None),
        'vendor': getattr(args, 'vendor', None),
        'thinking': getattr(args, 'thinking', None),
        'language': LANG.get(name.rsplit('-', 1)[-1], 'unspecified'),
        'prompt_sha256': hashlib.sha256(PROMPT.encode()).hexdigest(),
    }
    fingerprint = config_fingerprint(metadata)
    if not fingerprint:
        return None
    for other, record in (registry.get('engines') or {}).items():
        if other == name or record.get('status') not in ('retired', 'rejected'):
            continue
        recorded = record.get('config_fingerprint')
        if not recorded:
            try:
                submission = json.loads((EVENT / 'submissions' / (other + '.json')).read_text())
                recorded = config_fingerprint(submission)
            except (OSError, ValueError):
                continue
        if recorded == fingerprint:
            return other, record.get('status')
    return None


def reserve_name(name):
    # Held by an flock on this process's open file, so a crashed launcher frees the name.
    handle = (EVENT / 'reserved' / (name + '.lock')).open('a')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        raise SystemExit(f'{name} is already being built by another launcher')
    if (EVENT / 'entries' / name).exists() or (EVENT / 'passes' / (name + '.json')).exists():
        handle.close()
        raise SystemExit('Already entered; refusing to replace an existing build')
    return handle


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--resume', metavar='AUDIT_DIR', help='continue an aborted build from its audit folder')
    parser.add_argument('--allow-retired', action='store_true',
                        help='allow a new build with the same configuration as a retired or rejected engine')
    parser.add_argument('model', nargs='?', help='vendor/model (e.g. zai/glm-5.3-flash), or a bare model name listed by exactly one vendor')
    parser.add_argument('--vendor', help='Vendor to use when the name exists at several vendors, e.g. zai or opencode')
    parser.add_argument('thinking', nargs='?', choices='off minimal low medium high xhigh max'.split())
    parser.add_argument('name', nargs='?', help='Unique name, optional language suffix e.g. my-engine-rust')
    args = parser.parse_args()
    if args.resume:
        if args.model or args.thinking or args.name or args.vendor or args.allow_retired:
            parser.error('--resume takes only AUDIT_DIR')
        args, resume = load_resume(args.resume)
        args.resume = resume
    else:
        if not (args.model and args.thinking and args.name):
            parser.error('model, thinking and name are required')
        args.resume = None
        args.harness = HARNESS
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,79}',args.name) or args.name in {'bad','random','minimax','greedy','dumbass_engine','sandbox_demo'}:
        parser.error('Invalid or reserved name')
    if not args.resume and not args.allow_retired:
        conflict = retired_conflict(args.name, args)
        if conflict:
            other, status = conflict
            parser.error(f'Configuration duplicates {status or "inactive"} engine {other}; '
                         'change the model, vendor, effort, language, or prompt, or pass --allow-retired')
    os.umask(0o077)
    active()
    for folder in ['entries','passes','submissions','reserved','lanes']:
        (EVENT/folder).mkdir(exist_ok=True)
    if 2 * QUAL_LANES > (os.cpu_count() or 0):
        raise SystemExit(f'CHESS_QUAL_LANES={QUAL_LANES} needs {2 * QUAL_LANES} CPUs; this host has {os.cpu_count()}')
    reservation = reserve_name(args.name)  # kept open for this process's lifetime
    if args.resume:
        # Recheck the audit chain under the name lock before spending turns.
        args, resume = load_resume(EVENT / 'audit' / args.name / args.resume['from'])
        args.resume = resume
    with tempfile.TemporaryDirectory(prefix='season4-') as tmp:
        build(args, Path(tmp))
    reservation.close()


if __name__ == '__main__':
    main()
