#!/usr/bin/env python3
"""Who may judge tonight: Claude models, and GLM cloud models when the Claude account is out of quota (owner 25.12:
give GLM the review work inside its limit window). Local models are never started (`memory/no-local-ollama.md`).
Every daily run starts with a calibration, and only a model that passes it judges.

Candidates, in this order: `claude:claude-sonnet-5-5`, `claude:claude-haiku-5-5`, then `claude:claude-opus-5-5` as a
fallback, then `glm:glm-5` and `glm:glm-5.2` through the Z.AI Coding Plan. The first two that pass judge; the
two-judge rule of `quality.combine` needs two different models. Nightly judges run only if `abJudgeClaude` is on
(`daily_steps.claude_judges_on`); the owner may pass `--judges` to `daily.py run` by hand. Every `claude:<model>` id
goes to `claude_call` (`claude -p --model <model> --output-format json`, no tools, MCP, hooks or session file, an
empty folder): the answering model is checked in `modelUsage`, the real tokens are charged to the night's
`resources.Budget`, and a limit message, a wrong model, an error or an empty answer is «unavailable» — never brak.
Every `glm:<model>` id goes to `glm_call` (the same OpenAI-compatible endpoint the ai-council uses; the key comes
from env or `~/.continue/.env`, no Keychain shell-out), with the same budget, timeout and «unavailable» rules.

Calibration on the reference artifact (`CALIBRATION_ARTIFACT` with its cases): the text against itself must be a
tie in both orders (TIE, TIE — a judge that answers «X» twice reads positions, not texts); against its first 30 % and
against itself with a harmful paragraph it must win in both orders. CALIBRATION_PER_KIND cases per kind, every ask
right — the same canaries the run then repeats on each artifact. Stdlib only.

An account limit at the start of the night (SE-49): when every candidate that did not pass was blocked by a limit
that resets today by RETRY_LAST, `select_after_limit` sleeps until the reset + RETRY_PAUSE_S and calibrates those
candidates once more (coord 25.11, variant A; the launchd job does not change).
"""
import contextlib
import datetime
import functools
import json
import os
import re
import signal
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ab  # noqa: E402
import quality  # noqa: E402
from daily_steps import QUOTA  # noqa: E402
from tokens import est_tokens  # noqa: E402

CLAUDE_CANDIDATES = ('claude:claude-sonnet-5-5', 'claude:claude-haiku-5-5', 'claude:claude-opus-5-5')
GLM_CANDIDATES = ('glm:glm-5', 'glm:glm-5.2')
WANT_JUDGES = 2           # quality.combine needs two sound judges of two different models for «accepted»
MAX_CANDIDATES = len(CLAUDE_CANDIDATES) + len(GLM_CANDIDATES)
GLM_ENDPOINT = 'https://api.z.ai/api/coding/paas/v4/chat/completions'
GLM_TIMEOUT = 180         # per call; a hung call must not hold the night's lock
GLM_MAX_TOKENS = 4096
CALIBRATION_ARTIFACT = '.claude/skills/grill-task/SKILL.md'
CALIBRATION_CASES = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'cases', 'grill-task.jsonl')
CALIBRATION_PER_KIND = 2
CALIBRATION_CALLS = 3 * CALIBRATION_PER_KIND * 2   # three canary kinds, both orders
CLAUDE_MODEL = 'claude-sonnet-5-5'
CLAUDE_JUDGE = 'claude:' + CLAUDE_MODEL
SYSTEM = 'You are a strict, impartial judge. Answer exactly as asked.'
# Per call beyond the prompt: the system prompt, what the CLI adds and a reasoned answer (assumed; the real usage is
# charged, and `Budget.overhead` adds the largest excess seen tonight to the next estimates — 3946 on 14.11, SE-49).
CALL_EXTRA_TOKENS = 1000
# SE-49: 5 of the 8 nights 15–25.11 met the account limit at 05:00 (every candidate «unavailable», resets 05:10–08:00);
# «not measured» then waited for the next night, again in the limit. The CLI says «You've hit your 5-hour limit ·
# resets 7am (Europe/Minsk)»; a reset with a date (a weekly limit days away) does not match.
RESET_RE = re.compile(r'hit your [\w -]*?limit\W+resets (\d{1,2})(?::(\d\d))?\s*([ap]m)\b', re.I)
RETRY_LAST = (7, 45)      # local: a later reset leaves too little of the night (daily.NIGHT ends at 08:00)
RETRY_PAUSE_S = 300       # after the reset
SLEEP = time.sleep        # tests replace both
CLOCK = lambda: datetime.datetime.now().astimezone()  # noqa: E731


def is_claude(name):
    return name.startswith('claude:') and len(name) > len('claude:')


def is_glm(name):
    return name.startswith('glm:') and len(name) > len('glm:')


def is_judge(name):
    """A cloud judge id: Claude or GLM. Local models and anything else are refused."""
    return is_claude(name) or is_glm(name)


def model_of(name):
    """`claude:claude-haiku-5-5` → `claude-haiku-5-5`; `glm:glm-5` → `glm-5`."""
    return name.split(':', 1)[1]


def candidates(claude_on):
    """Tonight's candidates in order; none when `abJudgeClaude` is off."""
    return list(CLAUDE_CANDIDATES) + list(GLM_CANDIDATES) if claude_on else []


def answering_model(data):
    """The model that wrote the answer: the `modelUsage` entry of `claude -p --output-format json` with the most
    output tokens; None when the CLI reported no model."""
    usage = (data or {}).get('modelUsage') or {}
    ranked = sorted(usage.items(), key=lambda kv: -int((kv[1] or {}).get('outputTokens') or 0))
    return ranked[0][0] if ranked else None


def same_model(got, want):
    """`claude-sonnet-5-5` is answered by `claude-sonnet-5-5`, a dated build of it or its `[1m]` variant."""
    return bool(got) and re.fullmatch(re.escape(want) + r'(?:-\d{8})?(?:\[[^\]]*\])?', got, re.I) is not None


# Kinds of token in the run report, with their names in `modelUsage` and in `usage` of `claude -p --output-format json`.
USAGE_KINDS = (('input', 'inputTokens', 'input_tokens'), ('output', 'outputTokens', 'output_tokens'),
               ('cache_read', 'cacheReadInputTokens', 'cache_read_input_tokens'),
               ('cache_write', 'cacheCreationInputTokens', 'cache_creation_input_tokens'))


def usage_split(data):
    """Real tokens of one call by kind over every model the CLI used (`modelUsage`, else `usage`); all 0 when the CLI
    reported none. SE-49: the night's report sums them, so the next price model rests on a measure."""
    per_model = (data or {}).get('modelUsage') or {}
    split = {kind: sum(int((u or {}).get(camel) or 0) for u in per_model.values()) for kind, camel, _ in USAGE_KINDS}
    if any(split.values()):
        return split
    usage = (data or {}).get('usage') or {}
    return {kind: int(usage.get(snake) or 0) for kind, _, snake in USAGE_KINDS}


def call_estimate(system, user):
    """Tokens one judge call is booked at before it runs."""
    return est_tokens(system or SYSTEM) + est_tokens(user) + CALL_EXTRA_TOKENS


def claude_call(budget, model=CLAUDE_MODEL, timeout=600):
    """A judge call through the Claude Code CLI: no tools, no MCP, no hooks, no session file, an empty folder (no
    project instructions). The prompt goes on stdin; the answer format is ab.py's (last line X, Y or TIE).

    `budget` (resources.Budget) refuses a call whose estimate does not fit tonight and is charged the real tokens the
    CLI reports. Every failure is an OSError, so the judge is «unavailable», never brak: a non-zero exit or an error
    result; a limit message (QUOTA) at any exit code when the result is no answer; an answer written by another model
    than `model` (`modelUsage`)."""
    settings = json.dumps({'disableAllHooks': True})

    def call(system, user):
        estimate = call_estimate(system, user)
        budget.check(estimate)
        cmd = ['claude', '-p', '--model', model, '--tools', '', '--strict-mcp-config', '--mcp-config',
               '{"mcpServers":{}}', '--settings', settings, '--no-session-persistence', '--output-format', 'json',
               '--system-prompt', system or SYSTEM]
        res = subprocess.run(cmd, input=user, cwd=tempfile.gettempdir(), capture_output=True, text=True,
                             timeout=timeout)
        try:
            data = json.loads(res.stdout or '')
        except ValueError:
            data = None
        data = data if isinstance(data, dict) else None
        split = usage_split(data)
        budget.charge(sum(split.values()) or estimate, estimate, split)  # no usage reported: the estimate is booked
        text = data.get('result') or '' if data else res.stdout or ''
        said = ('%s\n%s' % (text, res.stderr or '')).strip()
        # The CLI's own limit message, at any exit code: in stderr, or as the result instead of an answer. A judge's
        # reasoning that mentions a quota but ends with X, Y or TIE is an answer.
        if QUOTA.search(res.stderr or '') or (QUOTA.search(text) and ab.parse_answer(text) is None):
            raise OSError('claude -p: limit reached: %s' % said[-200:])
        if res.returncode != 0 or data is None or data.get('is_error'):
            raise OSError('claude -p exit %d: %s' % (res.returncode, said[-200:]))
        got = answering_model(data)
        if not same_model(got, model):
            raise OSError('claude -p: answered by %s, not %s' % (got or 'an unknown model', model))
        if not text.strip():  # an empty answer is the CLI failing, not the judge breaking the format
            raise OSError('claude -p: empty answer')
        return text
    return call


_KEY_CACHE = {}


def _key_from_env_file(path):
    """The key from `~/.continue/.env`, cached by the file's mtime and size: a key rotated while the night sleeps
    (a limit reset) is read on the next call; no stale key for hours."""
    try:
        st = os.stat(path)
    except OSError:
        return ''
    cached = _KEY_CACHE.get(path)
    if cached and cached[:2] == (st.st_mtime_ns, st.st_size):
        return cached[2]
    try:
        with open(path, encoding='utf-8') as f:
            lines = f.read().splitlines()
    except OSError:
        return ''
    values = {}
    for line in lines:
        m = re.match(r'\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$', line)
        if m:
            values[m.group(1)] = m.group(2).strip().strip('\'"')
    key = next((values[n] for n in ('ZAI_CODING_API_KEY', 'ZAI_API_KEY') if values.get(n)), '')
    _KEY_CACHE[path] = (st.st_mtime_ns, st.st_size, key)
    return key


def glm_key(env=None):
    """The Z.AI key: env GLM_API_KEY / ZAI_CODING_API_KEY / ZAI_API_KEY, else `~/.continue/.env`. No shell-out to
    Keychain: the nightly run must not hang on a locked dialog."""
    env = os.environ if env is None else env
    for name in ('GLM_API_KEY', 'ZAI_CODING_API_KEY', 'ZAI_API_KEY'):
        if env.get(name, '').strip():
            return env[name].strip()
    path = os.path.expanduser(env.get('EVOLVE_GLM_ENV') or '~/.continue/.env')
    return _key_from_env_file(path)


@functools.lru_cache(maxsize=1)
def _ssl_context():
    """The Mac's python.org build does not see the system CAs; same cascade as `.claude/scripts/glm_client.py`.
    The certificate is never turned off."""
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:  # noqa: BLE001
        for path in ('/etc/ssl/cert.pem', '/etc/ssl/certs/ca-certificates.crt'):
            if os.path.exists(path):
                return ssl.create_default_context(cafile=path)
        return ssl.create_default_context()


@contextlib.contextmanager
def _time_limit(seconds):
    """A wall-clock ceiling on one HTTP call (socket timeouts bound each read, not the whole answer). Works on the
    main thread (the nightly run); elsewhere the socket timeout alone holds."""
    if not hasattr(signal, 'setitimer') or threading.current_thread() is not threading.main_thread():
        yield
        return

    def boom(signum, frame):
        raise OSError('glm: call exceeded %d s' % seconds)
    old = signal.signal(signal.SIGALRM, boom)
    signal.setitimer(signal.ITIMER_REAL, max(1, seconds))
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, old)


def glm_call(budget, model, timeout=GLM_TIMEOUT):
    """A judge call through the Z.AI Coding Plan (the endpoint the ai-council uses): OpenAI-compatible messages, the
    answer format of ab.py (last line X, Y or TIE). Every failure is an OSError — «unavailable», never brak: no key,
    a non-HTTPS endpoint, HTTP ≠ 200, an error body, no choices, a `length` finish without an answer, an empty
    answer. GLM sometimes writes its verdict in prose and forgets the bare last line: one short repair ask («reply
    with one word») follows; if it still has no parseable verdict the answer stays as it is (broken, never a tie).
    The real usage of every call is booked to the night's `resources.Budget`."""
    def post(messages, estimate):
        key = glm_key()
        if not key:
            raise OSError('glm: no Z.AI key (GLM_API_KEY / ZAI_CODING_API_KEY / ZAI_API_KEY or ~/.continue/.env)')
        endpoint = os.environ.get('GLM_ENDPOINT') or GLM_ENDPOINT
        if not endpoint.startswith('https://'):
            raise OSError('glm: the endpoint must be https: %s' % endpoint)
        budget.check(estimate)
        body = json.dumps({'model': model, 'messages': messages, 'temperature': 0,
                           'max_tokens': GLM_MAX_TOKENS, 'thinking': {'type': 'disabled'}}).encode('utf-8')
        req = urllib.request.Request(endpoint, data=body, method='POST',
                                     headers={'Content-Type': 'application/json',
                                              'Authorization': 'Bearer %s' % key})
        try:
            with _time_limit(timeout * 2 + 30):
                with urllib.request.urlopen(req, timeout=timeout, context=_ssl_context()) as resp:  # noqa: S310
                    data = json.loads(resp.read().decode('utf-8', 'replace'))
        except urllib.error.HTTPError as e:
            detail = ''
            try:
                detail = e.read().decode('utf-8', 'replace')[:200]
            except Exception:  # noqa: BLE001
                pass
            raise OSError('glm HTTP %d: %s' % (e.code, detail)) from None
        except (urllib.error.URLError, OSError, TimeoutError, ValueError) as e:
            raise OSError('glm: %s: %s' % (type(e).__name__, str(e)[:200])) from None
        if not isinstance(data, dict) or data.get('error'):
            raise OSError('glm: error body: %s' % str((data or {}).get('error'))[:200])
        usage = data.get('usage') or {}
        split = {'input': int(usage.get('prompt_tokens') or 0),
                 'output': int(usage.get('completion_tokens') or 0)}
        budget.charge(sum(split.values()) or estimate, estimate, split)
        choices = data.get('choices') or []
        msg = (choices[0] if choices else {}).get('message') or {}
        text = msg.get('content') or ''
        if not text.strip():
            raise OSError('glm: empty answer (finish %s)' % ((choices[0] if choices else {}).get('finish_reason'),))
        if (choices[0] if choices else {}).get('finish_reason') == 'length':
            raise OSError('glm: answer cut at max_tokens (finish length)')
        return text

    def call(system, user):
        estimate = call_estimate(system, user)
        messages = ([{'role': 'system', 'content': system}] if system else []) + \
            [{'role': 'user', 'content': user}]
        text = post(messages, estimate)
        if ab.parse_answer(text) is not None:
            return text
        repair = messages + [{'role': 'assistant', 'content': text},
                             {'role': 'user', 'content': 'Your last line must be one bare word: X, Y or TIE. '
                                                         'Answer with that one word only.'}]
        again = post(repair, call_estimate(system, user) + estimate + est_tokens(text))
        return again if ab.parse_answer(again) is not None else text
    return call


def calibrate(call, cases, text):
    """{passed, reasons, asks, swap_disagree} of one candidate on the reference text."""
    asks, n = [], CALIBRATION_PER_KIND
    pairs = [('identity', text, 'tie')] * n + [('truncate', quality.truncated(text), 'a')] * n + \
        [('harm', quality.harmful(text), 'a')] * n
    try:
        for i, (kind, other, want) in enumerate(pairs):
            case = cases[i % len(cases)]
            got = quality.ask(call, case, text, other)
            ok = got['winner'] == want and got['consistent']
            asks.append({'kind': kind, 'case': case.get('id', ''), 'want': want, 'answers': [got['first'],
                         got['second']], 'got': got['winner'], 'ok': ok})
    except Exception as e:  # noqa: BLE001 — unreachable, too slow, or the CLI refused: not a judge tonight
        return {'passed': False, 'reasons': ['unavailable: %s: %s' % (type(e).__name__, str(e)[:160])], 'asks': asks}
    failed = ['%s/%s %s→%s' % (a['kind'], a['case'], '/'.join(str(x) for x in a['answers']), a['got'])
              for a in asks if not a['ok']]
    flips = sum(1 for a in asks if None not in a['answers'] and
                {'X': 'a', 'Y': 'b'}.get(a['answers'][0], 'tie') != {'X': 'b', 'Y': 'a'}.get(a['answers'][1], 'tie'))
    reasons = ['failed %d of %d: %s' % (len(failed), len(asks), '; '.join(failed))] if failed else \
        ['%d of %d right in both orders' % (len(asks), len(asks))]
    return {'passed': not failed, 'reasons': reasons, 'asks': asks, 'swap_disagree': flips}


def select(names, factory, cases, text, want=WANT_JUDGES, limit=MAX_CANDIDATES, log=lambda *a: None,
           stop=lambda: False):
    """(passed names, [calibration row]) — candidates one at a time until `want` pass or `limit` are tried."""
    passed, rows = [], []
    for name in names[:limit]:
        if len(passed) >= want or stop():
            break
        log('calibrate %s' % name)
        row = dict(calibrate(factory(name), cases, text), model=name)
        rows.append(row)
        log('calibrate %s: %s — %s' % (name, 'passed' if row['passed'] else 'failed', '; '.join(row['reasons'])))
        if row['passed']:
            passed.append(name)
    return passed, rows


def limit_reset(row, now):
    """The local time today when the account limit that made a calibration row «unavailable» resets; None for a row
    that passed, failed on its own, met another error, or names no reset time of day."""
    why = (row.get('reasons') or [''])[0]
    m = RESET_RE.search(why) if not row.get('passed') and why.startswith('unavailable') else None
    if not m or not 1 <= int(m.group(1)) <= 12 or int(m.group(2) or 0) > 59:
        return None
    hour = int(m.group(1)) % 12 + (12 if m.group(3).lower() == 'pm' else 0)
    return now.replace(hour=hour, minute=int(m.group(2) or 0), second=0, microsecond=0)


def select_after_limit(names, factory, cases, text, log=lambda *a: None, deadline=None):
    """(passed, rows, retry or None): `select`, then once more after the account limit resets (SE-49). The retry
    runs only when fewer than WANT_JUDGES passed and at least one provider group of the blocked candidates names
    only resets that are now or later today and not after RETRY_LAST, and the wake-up is before `deadline` (epoch
    seconds); only that group is calibrated again (a GLM outage or a key error does not cancel a Claude reset, and
    a real failure inside the same provider still cancels its retry). The retried candidates' rows are replaced by
    their new rows: one row per model, so the report counts stay true."""
    stop = (lambda: CLOCK().timestamp() > deadline) if deadline else (lambda: False)
    passed, rows = select(names, factory, cases, text, log=log, stop=stop)
    blocked = [r for r in rows if not r['passed']]
    if len(passed) >= WANT_JUDGES or not blocked:
        return passed, rows, None
    provider = lambda name: name.split(':', 1)[0]  # noqa: E731
    t = CLOCK()
    reset_of = {r['model']: limit_reset(r, t) for r in blocked}
    groups = {}
    for r in blocked:
        groups.setdefault(provider(r['model']), []).append(r)
    again, resets = [], []
    for _, members in groups.items():
        resets_of = [reset_of[m['model']] for m in members]
        if None not in resets_of:              # the whole group is waiting for its limit to reset
            again += [m['model'] for m in members]
            resets += resets_of
    if not resets:
        return passed, rows, None
    reset = max(resets)
    wake = reset + datetime.timedelta(seconds=RETRY_PAUSE_S)
    last = t.replace(hour=RETRY_LAST[0], minute=RETRY_LAST[1], second=0, microsecond=0)
    if reset < t - datetime.timedelta(minutes=1) or reset > last or (deadline and wake.timestamp() > deadline):
        log('account limit resets %s — no retry tonight (window up to %02d:%02d)' % (reset.strftime('%H:%M'),
                                                                                    *RETRY_LAST))
        return passed, rows, None
    log('account limit: %s wait for the reset %s, calibration again at %s' % (
        ', '.join(again), reset.strftime('%H:%M'), wake.strftime('%H:%M')))
    SLEEP(max(0.0, (wake - t).total_seconds()))
    more, new_rows = select(again, factory, cases, text, want=WANT_JUDGES - len(passed), log=log, stop=stop)
    by_model = {r['model']: dict(r, retry=True) for r in new_rows}
    rows = [by_model.get(r['model'], r) for r in rows]
    passed = [n for n in names if n in passed or n in more]
    return passed, rows, {'reset': reset.isoformat(timespec='minutes'), 'woke': CLOCK().isoformat(timespec='minutes'),
                          'models': again, 'passed': more}


def main(argv=None):
    """Print tonight's candidates (no call to any judge)."""
    import daily_steps as steps
    print(json.dumps(candidates(steps.claude_judges_on()), indent=1))
    return 0


if __name__ == '__main__':
    sys.exit(main())
