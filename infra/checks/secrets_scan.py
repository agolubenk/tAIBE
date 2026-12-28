"""Secrets in tracked files: provider key formats, private keys, JWTs, credentials in URLs, high-entropy base64 and
literal credentials.

A line can carry the marker `checks: allow-secret` (a test fixture, a documented fake). Values that look like
placeholders (`example`, `changeme`, `xxx`, `${…}`, `<…>`, `***`) are skipped. The patterns follow the common
public formats of each provider; the same family of patterns redacts text in `boards/packages/redact` (TypeScript)
— that one cleans what leaves the product, this one stops what enters git. Both sets read one corpus,
`boards/packages/redact/fixtures/secrets-corpus.json`: every kind in it must be caught by both (TB-136).
"""
import math
import re

from common import Finding

# A provider key also starts after `_` or `-` (TOKEN_glpat-…, x_sk-ant-…): `\b` does not fire after `_`, so these
# rules start where no letter or digit precedes, as the live rules of `boards/packages/redact` do (OPS-71). A start
# after `_` stays linear: a body has no `_`, no end check or a fixed length, and in `xox…-` the `-` gives `\b` a place
# to stop. `github_pat_` keeps `\b`: its body is word characters only, so before `é` the end fails at every length,
# and a start after every `_` of a long `github_pat_github_pat_…` rescans it to the end (16 s on 256 000 characters).
START = r'(?<![A-Za-z0-9])'

PATTERNS = [
    ('aws-access-key', re.compile(START + r'(?:AKIA|ASIA)[0-9A-Z]{16}\b')),
    ('github-token', re.compile(r'(?:' + START + r'gh[pousr]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{60,})\b')),
    ('gitlab-token', re.compile(START + r'glpat-[A-Za-z0-9_-]{20,}')),
    ('slack-token', re.compile(START + r'xox[abposr]-[A-Za-z0-9-]{10,}\b')),
    # PEM ends in "KEY-----", a PGP key block in "KEY BLOCK-----".
    ('private-key', re.compile(r'-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----')),
    ('anthropic-key', re.compile(START + r'sk-ant-[A-Za-z0-9_-]{20,}')),
    ('openrouter-key', re.compile(START + r'sk-or-v1-[a-f0-9]{40,}')),
    # As `sk-` of redact: the body takes `_` and `-` (sk-proj-…, Claude lens #349). The body is the end check's class,
    # so the first start takes the whole run. A key the two rules above report is not reported twice.
    ('openai-key', re.compile(START + r'sk-(?!ant-|or-v1-[a-f0-9]{40})[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])')),
    ('google-api-key', re.compile(START + r'AIza[0-9A-Za-z_-]{35}\b')),
    # Also inside a Bot API URL (.../bot<token>/...): only a digit may not precede it.
    ('telegram-bot-token', re.compile(r'(?<![0-9])\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])')),
    ('stripe-key', re.compile(START + r'[sr]k_live_[A-Za-z0-9]{20,}\b')),
    # The board's own API keys since TB-136 (`defaultPrefix` in boards/apps/api/src/auth.ts): tbk_ + 64 letters.
    ('t-boards-key', re.compile(START + r'tbk_[A-Za-z0-9]{32,}\b')),
    ('jwt', re.compile(r'\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}')),
    # A scheme has at most 32 characters: an open one scanned from every word of a long `a.a.a…` line.
    ('url-credentials', re.compile(r'\b[a-z][a-z0-9+.-]{0,31}://[^/\s:@"\'`]+:([^@\s/"\'`]{6,})@[^\s"\'`]+', re.I)),
    ('bearer-token', re.compile(r'(?i)\bAuthorization["\']?[ \t]*:[ \t]*["\']?Bearer[ \t]+([^\s"\'`]{12,})')),
]
# TB-199, as redact after #375/#378 and the TB-199 PR: the separator is `=`, `:`, `:=` (Go, Pascal) or `=>` (PHP,
# Ruby, Perl); `==` and `===` compare.
# A name right after `${` takes a value too (${DB_PASSWORD="<v>"}, ${NAME:=<v>}); `${NAME:?…}` and the like are
# skipped in scan_line (TB-200). The value ends at `}` as at `,` and `;` (TB-214): it took the `}` of an unquoted
# ${NAME:=<v>}, and CODE_CHARS dropped it.
SEPARATOR = r'(?::=|=>|=(?!=)|:)'
# A credential name in any case, also as the end of a longer name (x-api-key, "api_key" in JSON); quotes optional.
ASSIGNED = re.compile(r'(?i)\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token'
                      r'|private[_-]?key)\b["\']?[ \t]*' + SEPARATOR + r'[ \t]*["\'`]?([^"\'`\s,;}]{12,})')
# Environment style, uppercase only: any NAME ending in API_KEY, TOKEN, SECRET or PASSWORD (T_BOARDS_API_KEY=,
# GITHUB_TOKEN:). `\b` does not fire after `_`, so ASSIGNED misses these names. The name starts where a run of
# [A-Z0-9_] starts, also after a lowercase prefix (foo_API_KEY, app_CLIENT_SECRET), and has at most 64 characters
# before the suffix: an open [A-Z0-9_]* that may start after every `_` made a long run of `_` quadratic (64 000
# characters: 12 s, TB-136 security lens).
ENV_ASSIGNED = re.compile(r'(?<![A-Z0-9_])([A-Z0-9_]{0,64}(?:API_KEY|TOKEN|SECRET|PASSWORD))'
                          r'["\']?[ \t]*' + SEPARATOR + r'[ \t]*["\'`]?([^"\'`\s,;}]{12,})')
# TB-266: a credential name with a prefix in any case, the pair of `NAME_PATTERNS` in redact (names.ts). ASSIGNED and
# ENV_ASSIGNED missed client_secret, db_password, stripe_api_key, github_token (lowercase, `\b` does not fire after
# `_`), clientSecret, dbPassword (camelCase), SECRET_KEY and AWS_SECRET_ACCESS_KEY (nothing may follow SECRET). A name
# ends in a credential word that starts a word of the name: after a letter or a digit and `_` or `-`, in any case
# (client_secret, X-Client-Secret); as a hump after a letter or a digit (clientSecret); secret_key, secret_access_key,
# secret_key_base, secretKey, SecretKey also with nothing before them. A bare `secret` or `token` is not taken here.
# At most 64 characters come before the credential word (redact has no bound): each start tries at most 64 positions.
# NAMED runs after the other two, so a value they report keeps its message. Such names are mostly code and UI text: on
# the three corpora the plain rule gave 35 new errors, none a secret. As in names.ts, a value is not taken if it starts
# with `!`, is a dotted name (digits and `?.` included: settings.GOOGLE_OAUTH2_CLIENT_SECRET), is capitalized words
# (then `?`, `!` or `:` if any) in any context (a locale label, a type), is a lowerCamel name of words with a credential
# hump (navigateToFirstLoginPassword), is a path, or is in quotes that do not close before a space (a phrase).
NAME_WORD = r'(?:secret|token|password|passwd|pwd|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)'
NAME_HUMP = r'(?:Secret|Token|Password|Passwd|Pwd|ApiKey|PrivateKey)'
NAME_END = r'(?:["\'`\s,;})]|$)'  # `)` too: a value ends before it (SE-205)
NAME_OPEN = r'(?:"(?=[^"\s]*")|\'(?=[^\'\s]*\')|`(?=[^`\s]*`)|(?!["\'`]))'
# A lowerCamel name of words with a credential hump is a variable, a random key is not words. The shape is checked
# first, then the hump: each scan reads the value once.
NAME_VARIABLE = (r'(?=[a-z]+(?:[A-Z][a-z]+)*[0-9]*' + NAME_END
                 + r')[a-z]+(?:[A-Z][a-z]+)*?(?:Secret|Token|Passw(?:or)?d|Pwd|Key)')
NAME_CODE = (r'(?!!|[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+' + NAME_END + r'|(?:[A-Z][a-z]+)+[?!:]*' + NAME_END
             + r'|' + NAME_VARIABLE + r'|(?:\.{1,2}|~)?/(?:[a-z0-9._-]+/)+)')
NAMED = re.compile(r'(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,64}(?:(?i:(?<=[A-Za-z0-9][_-])' + NAME_WORD
                   + r'|(?:(?<=[A-Za-z0-9][_-])|(?<![A-Za-z0-9_-]))secret[_-](?:access[_-])?key(?:[_-]base)?)'
                   r'|(?<=[A-Za-z0-9])' + NAME_HUMP
                   + r'|(?:(?<=[A-Za-z0-9])S|(?<![A-Za-z0-9_-])[Ss])ecret(?:Access)?Key(?:Base)?))'
                   r'["\']?[ \t]*' + SEPARATOR + r'[ \t]*' + NAME_OPEN + NAME_CODE + r'([^"\'`\s,;}]{12,})')
# Each name of ASSIGNED, ENV_ASSIGNED and NAMED holds one of these words in any case. A line without them is not
# searched: 1 line in 18 of tAIBE has one (1 in 36 and 73 in HR_Helper-v2 and hr_hf_helper), and NAMED alone took
# 3.3 s on the lines of tAIBE, 1.2 s behind this check. `casefold` and not `lower`: `(?i)s` also matches `ſ`, and only
# `casefold` makes it `s` (each letter of the words checked against every character).
NAME_GATE = ('secret', 'token', 'passw', 'pwd', 'key')
# Long runs of the base64 alphabet mixing upper, lower and digits with high entropy: encoded key material. The same
# thresholds as the base64 rule in redact; hex digests are single-case and never reach it.
BASE64 = re.compile(r'[A-Za-z0-9+/]{64,}={0,2}')
# A PascalCase name (routeTree.gen.ts: LayoutAuthenticated…Char123…Route) is not key material. Each character has
# one way to match, so a long run never backtracks.
IDENTIFIER = re.compile(r'[a-z]*(?:[A-Z][a-z]+|[A-Z](?![a-z])|[0-9])+')
# A data: URI is media and an SRI hash (integrity="sha384-…") is public: neither is key material.
NOT_KEY_PREFIXES = ('base64,', 'sha256-', 'sha384-', 'sha512-')
PATH_WORD = re.compile(r'[a-z]{3,}')
# OPS-90: a route or a file path (/tb/reauth/password, ./secrets/db_password) is not a value — the same shape the
# code filter of NAMED drops (NAME_CODE). ASSIGNED and ENV_ASSIGNED have no such filter: a bare `password:` with a
# route path was reported as a secret.
PATH = re.compile(r'^(?:\.{1,2}|~)?/[a-z0-9._-]+(?:/[a-z0-9._-]+)+(?:[:@][a-z0-9.,=_-]+)?$')
PRINTABLE = re.compile(r'^[\x21-\x7e]+$')
CODE_CHARS = re.compile(r'[(){}\[\];,<>\\]')
DOTTED_NAME = re.compile(r'^[A-Za-z_$]+(?:\.[A-Za-z_$]+)+$')
JOINED_WORDS = re.compile(r'^[A-Za-z]+(?:[_-][A-Za-z]+)+$')
# TB-217, as CAMEL_NAME of redact: a hump is a word, a capital and 2+ lowercase letters, then digits if any (jwtSecret,
# accessTokenValue). With `[A-Z][a-z0-9]*` a random key of letters and digits that starts with a lowercase run read as
# a name: 14 350 of 20 000 keys of 20 characters stayed open, now 4 (the rest of the misses is the entropy floor). On
# `git ls-files` of tAIBE, HR_Helper-v2 and hr_hf_helper the rule adds one finding, a fake key in a test (a warning).
CAMEL_WORD = re.compile(r'^[a-z]+(?:[A-Z][a-z]{2,}[0-9]*)*$')
# A type name: capitalized words, no digit (apiKey: ApiKeyUsageRow,). Since the value ends at `,` and `;` (#283 B2),
# the comma no longer drops it. Unlike redact, the scanner drops it in any context for key and token names: with the
# context rule of redact (TB-193) a locale label ("accessToken": "<one German word>",) and a type line with no `;`
# (apiKey: <type>) became two new errors in HR_Helper-v2 (measured on 15.11).
TYPE_NAME = re.compile(r'^(?:[A-Z][a-z]+)+$')
# TB-193 B, TB-195: a password or a secret is chosen by a person and may be words, capitalized
# (CorrectHorseBatteryStaple) or lowercase (correcthorsebatterystaple). For these names lowercase words do not drop the
# value, and a type name drops it only in a type context (TB-200, below); a camelCase name with a capital inside
# (jwtSecret) and `undefined` stay code. The passwordAssignment of redact has no filter, its passphrase rule drops the
# same code.
PASSWORD_NAME = re.compile(r'(?i)(?:password|passwd|pwd|secret)$')
HUMPED_WORD = re.compile(r'^[a-z]+(?:[A-Z][a-z]{2,}[0-9]*)+$')
# TB-200: for these names a type name is a type only in an annotation: after a bare `:` and before `,`, `;` or `)`
# (password: PasswordCredential;), the context rule of redact (TB-193) narrowed by the separator. After `=` the same
# shape is a passphrase (Password=<words>;Database=app, DB_PASSWORD=<words>; ./run). The value pattern keeps `)` in
# the value; `judged` cuts one final `)`, and in an annotation it is the character after the value (SE-205).
TYPE_CONTEXT = (',', ';', ')')
# TB-200: Laravel validation rules, lowercase words joined by `|`, each with an optional `:argument`
# ('password' => 'required|string|min:8|confirmed'). TB-214: a list counts as rules only if one of its rules is in
# RULE_WORDS and each argument of 12+ characters is a lowercase name (same:password_confirmation). With any argument
# and any words, `API_KEY=<word>:<20 random characters>|<word>` was dropped: 0 of 2000 found (backend lens on #408).
RULE_NAME = re.compile(r'[a-z_]+')
RULE_WORDS = frozenset(('required', 'nullable', 'sometimes', 'bail', 'string', 'confirmed'))
RULE_ARGUMENT = re.compile(r'[a-z_./*-]+')
# Words carry less entropy than a key (correcthorsebatterystaple: 3.36). After a password name a letters-only value of
# 20+ characters needs 3.0; a shorter one is mostly a word or a placeholder (passwordhash: 2.86) and needs 3.5.
PASSPHRASE = re.compile(r'^[A-Za-z]{20,}$')
STUBS = (r'example|changeme|change-me|placeholder|dummy|sample|your[_-]|\*\*\*|<[^>]*>|\$\{|\{\{|\[[^\]]*\]|redacted'
         r'|ci-only|not-a-|secret123|password123|^\$|^(?:pass(?:word)?|secret|postgres|root|admin|user|kaneo)$')
PLACEHOLDER = re.compile(r'(?i)' + STUBS + r'|xxx|test|fake')
# TB-200: a random key holds `xxx`, `test` or `fake` by chance: 584 of 280 000 keys of 14 provider formats were
# dropped. In a provider key they count only as a whole word, and a run of x only from 8 characters (sk-proj-xxx…,
# AKIAXXX…); then 1 of 280 000 keys is dropped, by a longer word.
KEY_PLACEHOLDER = re.compile(r'(?i)' + STUBS + r'|x{8,}|(?<![A-Za-z0-9])(?:x{3,}|test|fake)(?![A-Za-z0-9])')
# The value of these rules is any text, not a provider format.
FREE_VALUE = ('url-credentials', 'bearer-token')
MARKER = 'checks: allow-secret'
SKIP_SUFFIX = ('.lock', 'pnpm-lock.yaml', 'package-lock.json', '.svg', '.map', '.example', '.sample', '.template')
# Fixture code: fake keys of real formats are what tests are for. Findings there are warnings — visible, never a
# failed build; a real key pasted into a test still shows up in every run's output.
FIXTURE = re.compile(r'(^|/)(tests?|e2e|fixtures?|__mocks__|__tests__)/|(^|/)test_[^/]*$|\.test\.|\.spec\.|'
                     r'(^|/)[^/]*selftest[^/]*$|(^|/)scripts/ci/')


def entropy(s):
    counts = {c: s.count(c) for c in set(s)}
    return -sum(n / len(s) * math.log2(n / len(s)) for n in counts.values())


def looks_like_secret(value):
    """`looksLikeSecret` of redact: a value given to a credential name in code is mostly code (options.apiKey,
    z.string(), apiKey) or a placeholder (your_secure_password). A key has 8+ printable ASCII characters, no code
    punctuation, and is not a dotted name, words joined by _ or -, or a short camelCase or type name."""
    if not secret_chars(value):
        return False
    return not (len(value) < 32 and (CAMEL_WORD.match(value) or TYPE_NAME.match(value)))


def looks_like_password(value, after=''):
    """TB-193 B, TB-195: the filter for password and secret names, as `looksLikePassphrase` of redact. Code stays
    out (a camelCase name with a capital inside, `undefined`, a dotted name, code punctuation, a type name in an
    annotation: `after` is the character after the value, empty when the separator is not a bare `:` (TB-200));
    capitalized or lowercase words are caught."""
    if not secret_chars(value) or value == 'undefined':
        return False
    if len(value) >= 32:
        return True
    return not (HUMPED_WORD.match(value) or TYPE_NAME.match(value) and after in TYPE_CONTEXT)


def secret_chars(value):
    """8+ printable ASCII characters, no code punctuation, not a dotted name, words joined by _ or -, a path
    (OPS-90) or a list of validation rules."""
    if len(value) < 8 or not PRINTABLE.match(value) or CODE_CHARS.search(value):
        return False
    return not (DOTTED_NAME.match(value) or JOINED_WORDS.match(value) or PATH.match(value) or validation_rules(value))


def validation_rules(value):
    """TB-200, TB-214: a list of Laravel validation rules (required|string|min:8), see RULE_WORDS."""
    rules = value.split('|')
    if len(rules) < 2:
        return False
    names = set()
    for rule in rules:
        name, _, argument = rule.partition(':')
        if not RULE_NAME.fullmatch(name) or len(argument) >= 12 and not RULE_ARGUMENT.fullmatch(argument):
            return False
        names.add(name)
    return not names.isdisjoint(RULE_WORDS)


def judged(value):
    """SE-205, SE-207, as `judged` of redact: the value patterns glue closing `)` to the value, and CODE_CHARS
    dropped them before it was judged (f(CLIENT_SECRET=<words>), f(g(CLIENT_SECRET=<words>)), CLIENT_SECRET=<key>)).
    The whole trailing run of `)` is cut, and the rest is the value that is judged, also in an annotation: there the
    first `)` is the character after it (f(g(password: <type>)))."""
    return value.rstrip(')')


def assigned_shape(line, m, value):
    """A value of an ASSIGNED or ENV_ASSIGNED match that looks like a secret: no placeholder, the filter of its name
    and the entropy floor. `value` starts at the value of the match and may be shorter (`judged`)."""
    if PASSWORD_NAME.search(m.group(1)):
        annotation = line[m.end(1):m.start(2)].strip() == ':'
        end = m.start(2) + len(value)
        after = line[end:end + 1] if annotation else ''
        shaped, floor = looks_like_password(value, after), 3.0 if PASSPHRASE.match(value) else 3.5
    else:
        shaped, floor = looks_like_secret(value), 3.5
    return shaped and not PLACEHOLDER.search(value) and entropy(value) >= floor


def shell_test(line, m):
    """TB-200: `${NAME:?message}`, `${NAME:-word}`, `${NAME:+word}` check NAME or give a word in its place; the word
    is not given to NAME (compose: ${MINIO_ROOT_PASSWORD:?MINIO_ROOT_PASSWORD is not set})."""
    return line.endswith('${', 0, m.start(1)) and line[m.end(1):m.start(2) + 1] in (':?', ':-', ':+')


# A character that drops every value holding it in `secret_chars`. A `>` right after `=` is the separator `=>` of
# an inner name, not code.
DROPS_VALUE = re.compile(r'[(){}\[\];,<\\]|(?<!=)>|[^\x21-\x7e]')
NAME_CHARS = frozenset('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-')
# A name of at most 64 + 11 characters, a separator and a key of at most ~170 characters.
INNER_TAIL = 256


def resume_offset(value, reported):
    """TB-198, as `collectGroup` of redact: where in the value the search for the next name goes on, or None.

    - A rejected value: after its last DROPS_VALUE character, which drops every inner value too. With no such
      character, in its last INNER_TAIL characters: unlike redact, a part of the value may pass where the whole
      failed (the entropy floor, a placeholder word in its first part). An inner name with a key fits in the tail.
      An inner match may end after the outer value, its separator past a space or a quote
      (A_TOKEN=x(B_TOKEN = LONGER_C_TOKEN = <v>): the restart counts from the inner value, so the name in it is
      read. From the value's start a run of `A_TOKEN:=` nested one inner value per name: 64 000 characters took
      20 s.
    - A reported value: at the run of name characters that ends it (a final `:` or `=` aside). That name has its
      separator after the value, past a space or a quote (A_SECRET=fooB_SECRET: <v>)."""
    if not reported:
        last = None
        for m in DROPS_VALUE.finditer(value):
            last = m.end()
        return last or max(0, len(value) - INNER_TAIL)
    end = len(value) - 1 if value.endswith((':', '=')) else len(value)
    start = end
    while start > 0 and value[start - 1] in NAME_CHARS:
        start -= 1
    return start if start < end else None


def is_base64_key(line, m):
    """`isBase64Key` of redact: mixed case and digits, high entropy; not a name, a data: URI, an SRI hash or a URL
    path (two or more lowercase-word segments: /dashboard/workspace/<id>/…)."""
    token = m.group(0)
    if not (re.search('[a-z]', token) and re.search('[A-Z]', token) and re.search('[0-9]', token)):
        return False
    if entropy(token) < 4.5 or IDENTIFIER.fullmatch(token):
        return False
    if line[max(0, m.start() - 7):m.start()].endswith(NOT_KEY_PREFIXES):
        return False
    return sum(1 for segment in token.split('/') if PATH_WORD.fullmatch(segment)) < 2


HEADER_NAME = re.compile(r'(?i)authorization')


def pattern_matches(name, rx, line):
    """Matches of one rule. TB-201, as `bearer` of redact: a header glued to a token has its `Bearer` in the token's
    value (x,Authorization:Bearer <v>), and the plain search went on after that value. For this rule the search also
    goes on at the first header name inside the value. Each match reads its value once more: linear."""
    if name != 'bearer-token':
        yield from rx.finditer(line)
        return
    m = rx.search(line)
    while m:
        yield m
        inner = HEADER_NAME.search(m.group(1))
        m = rx.search(line, m.start(1) + inner.start() if inner else m.end())


def scan_line(line):
    """(rule, value) pairs of one line. A value inside a provider-format match is reported once, by its format."""
    found, spans = [], []
    for name, rx in PATTERNS:
        for m in pattern_matches(name, rx, line):
            group = 1 if m.groups() else 0
            value = m.group(group)
            placeholder = PLACEHOLDER if name in FREE_VALUE else KEY_PLACEHOLDER
            if name != 'private-key' and placeholder.search(value):
                continue
            if name == 'bearer-token' and (not looks_like_secret(value) or entropy(value) < 3.5):
                continue
            found.append((name, value))
            spans.append(m.span(group))

    def covered(m, g):
        return any(m.start(g) < end and start < m.end(g) for start, end in spans)

    folded = line.casefold()
    for rx in (ASSIGNED, ENV_ASSIGNED, NAMED) if any(word in folded for word in NAME_GATE) else ():
        m = rx.search(line)
        while m:
            value, rest = m.group(2), judged(m.group(2))
            secret = None
            if not (shell_test(line, m) or covered(m, 2)):
                if assigned_shape(line, m, value):
                    secret = value
                elif rest != value and assigned_shape(line, m, rest):
                    secret = rest
            reported = secret is not None
            if reported:
                found.append(('literal %s' % m.group(1).lower(), secret))
                spans.append((m.start(2), m.start(2) + len(secret)))
            # A rejected value: the search goes on after the last DROPS_VALUE character of the judged value (SE-205,
            # A_TOKEN=x(B_TOKEN=<v>)); a reported one at the name that ends the whole value.
            offset = resume_offset(value if reported else rest, reported)
            m = rx.search(line, m.end() if offset is None else max(m.start() + 1, m.start(2) + offset))
    for m in BASE64.finditer(line):
        if not covered(m, 0) and is_base64_key(line, m):
            found.append(('base64-blob', m.group(0)))
    return found


def scan_text(path, text):
    out = []
    level = 'warning' if FIXTURE.search(path) else 'error'
    for n, line in enumerate(text.splitlines(), 1):
        if MARKER in line or len(line) > 4000:
            continue
        for name, value in scan_line(line):
            shown = 4 if name.startswith('literal ') else 6
            out.append(Finding('secrets', level, path, n, '%s: %s…' % (name, value[:shown])))
    return out


def run(root, files, read_text):
    out = []
    for path in files:
        if path.endswith(SKIP_SUFFIX):
            continue
        text = read_text(root, path)
        if text:
            out += scan_text(path, text)
    return out
