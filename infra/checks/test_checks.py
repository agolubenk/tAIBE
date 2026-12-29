#!/usr/bin/env python3
"""infra/checks on a synthetic repository: each check finds its defect, fixtures are warnings, the allowlist works.
Run: python3 -I infra/checks/test_checks.py"""
import contextlib
import io
import json
import os
import random
import shutil
import string
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import commitlint  # noqa: E402
import run  # noqa: E402
import secrets_scan  # noqa: E402

# TB-136: one corpus for both rule sets; boards/packages/redact/src/index.test.ts reads the same file.
CORPUS = os.path.join(HERE, '..', '..', 'boards', 'packages', 'redact', 'fixtures', 'secrets-corpus.json')
# TB-266: credential names with a prefix or a suffix; boards/packages/redact/src/names.test.ts reads the same file.
NAMES = os.path.join(HERE, '..', '..', 'boards', 'packages', 'redact', 'fixtures', 'secret-names.json')

# Fake values assembled at runtime, so this file itself holds no key-shaped literal.
GH = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'
AWS = 'AK' + 'IA' + 'Q3R4ND0M7Z5RXK2W'


def write(root, rel, text, mode='w'):
    path = os.path.join(root, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, mode, **({} if 'b' in mode else {'encoding': 'utf-8', 'newline': ''})) as f:
        f.write(text)


class ChecksTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.git('init', '-q')

    def tearDown(self):
        shutil.rmtree(self.root)

    def git(self, *args):
        subprocess.run(['git', '-C', self.root, *args], check=True, capture_output=True)

    def findings(self, only='secrets,hygiene,data,syntax', base=None):
        self.git('add', '-A')
        found, _ = run.collect(self.root, tuple(only.split(',')), base)
        return {(f.check, f.level, f.path, f.message.split(':')[0]) for f in found}

    def test_secrets_real_vs_fixture_vs_placeholder(self):
        write(self.root, 'src/config.ts', 'const token = "%s";\nconst id = "%s";\n' % (GH, AWS))
        write(self.root, 'src/app.test.ts', 'const token = "%s";\n' % GH)
        write(self.root, 'src/ok.ts', 'const url = "postgresql://user:${PASSWORD}@db/x";\n'
                                       'const k = "%s"; // checks: allow-secret\n'
                                       'password = "changeme-please-123"\n' % GH)
        write(self.root, 'src/literal.py', 'api_key = "Zq8fK2mP9xL4vB7nR1tY"\n')
        got = self.findings('secrets')
        self.assertIn(('secrets', 'error', 'src/config.ts', 'github-token'), got)
        self.assertIn(('secrets', 'error', 'src/config.ts', 'aws-access-key'), got)
        self.assertIn(('secrets', 'warning', 'src/app.test.ts', 'github-token'), got)
        self.assertIn(('secrets', 'error', 'src/literal.py', 'literal api_key'), got)
        self.assertFalse(any(p == 'src/ok.ts' for _, _, p, _ in got))

    def test_secrets_shared_corpus(self):
        with open(CORPUS, encoding='utf-8') as f:
            cases = json.load(f)['cases']
        self.assertGreaterEqual(len(cases), 30)
        for case in cases:
            with self.subTest(case['id']):
                text = case['before'] + ''.join(case['value']) + case['after']
                found = secrets_scan.scan_text('src/corpus.txt', text)
                self.assertIn(case['scan'], {f.message.split(':')[0] for f in found if f.level == 'error'})
        with open(CORPUS, encoding='utf-8') as f:
            self.assertEqual(secrets_scan.scan_text('src/corpus.json', f.read()), [], 'the corpus file is key-shaped')

    def test_secrets_code_and_placeholders_stay_quiet(self):
        quiet = [
            'apiKey: options.apiKey,', 'api_key: z.string(),', 'access_token = settings.accessToken',
            'GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}', 'T_BOARDS_API_KEY=$T_BOARDS_API_KEY',
            'POSTGRES_PASSWORD: your_secure_password_here', '- Password: `kaneo_password` (change this!)',
            '"password": "パスワードを入力してください"', 'hdr = f"Authorization: Bearer {self.token()}\\n"',
            'import { Route as LayoutAuthenticatedWorkspaceSlugTaskTicketIdChar123TitleChar125RouteImport }',
            '`http://localhost:5173/dashboard/workspace/' + 'Ab3dE5fG7hJ9kL1mN3pQ5r/project/St7uV9wX1yZ3aB5cD7eF9g/'
            'task/Hj2kL4mN6pQ8rS0tU2vW4x`',
            'function currentWindow(apiKey: ApiKeyUsageRow, now: Date): RateWindow {',
            '{ access_token: AccessTokenPayload; }',
        ]
        for line in quiet:
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(line), [])

    def test_secrets_route_path_is_not_a_secret(self):
        # OPS-90: a route path under a bare `password` name (ASSIGNED had no path filter, only NAMED did).
        for line in ('password: "/tb/reauth/password",', 'password: "/api/auth/reset/password"',
                     'passwd = ./secrets/db_password', 'password = ~/secrets/db_password',
                     'SECRET=/run/tb-secrets/postgres_password:ro'):
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(line), [])
        # A key after the same name is still found, also glued to a path or with capitals.
        key = 'Qz8Lm4' + 'Rt7Wx2Ny5Kp9Bv3'
        for line in ('password: "%s"' % key, 'password: "/run/x/%s"' % key, 'password: "//host/%s"' % key,
                     'password: "/AbCdEfGhIjKlMnOpQrSt"'):
            with self.subTest(line):
                self.assertEqual(len(secrets_scan.scan_line(line)), 1)

    def test_secrets_env_name_after_lowercase_prefix(self):
        # TB-136 security lens: found on b3e63b792, missed on 6ff80cf69.
        value = 'Qz8Lm4' + 'Rt7Wx2Ny5Kp9Bv3'
        for name in ('foo_API_KEY', 'my_TOKEN', 'app_CLIENT_SECRET', 'db_PASSWORD'):
            with self.subTest(name):
                self.assertNotEqual(secrets_scan.scan_line(f'{name}={value}'), [])

    def test_secrets_value_ends_at_comma_or_semicolon(self):
        # Claude lens #283 B2: with `;` or `,` glued on, looks_like_secret dropped the key.
        value = 'Zq8fK2mP' + '9xL4vB7nR1tY'
        board_key = 'PlVrNsKtWqZmXbHc' * 4
        for line, secret in ((f'export OPENAI_API_KEY={value}; python app.py', value),
                             (f'{{api_key: {value}, region: eu}}', value),
                             (f'Server=x;ApiKey={value};Db=y', value),
                             (f'export T_BOARDS_API_KEY={board_key}; curl', board_key)):
            with self.subTest(line):
                self.assertEqual([v for _, v in secrets_scan.scan_line(line)], [secret])

    def test_secrets_password_words(self):
        # TB-193 B, TB-195: a password or a secret may be words; for these names the type name and the camelCase rule
        # do not drop it. Key and token names keep both: there they are code (2 false errors in HR without them).
        lower = ''.join(('correct', 'horse', 'battery', 'staple'))
        upper = ''.join(('Correct', 'Horse', 'Battery', 'Staple'))
        for line, value in ((f'CLIENT_SECRET={lower}', lower), (f'JWT_SECRET: {lower}', lower),
                            (f'{{"CLIENT_SECRET": "{lower}", "n": 1}}', lower), (f'REDIS_PASSWORD={lower}', lower),
                            (f'password: {lower}', lower), (f'CLIENT_SECRET={upper}', upper),
                            (f'password: {upper}', upper), (f'secret = "{upper}"', upper)):
            with self.subTest(line):
                self.assertEqual([v for _, v in secrets_scan.scan_line(line)], [value])
        quiet = [f'GITHUB_TOKEN={lower}', f'api_key: {upper}', f'GITHUB_TOKEN={upper}',
                 'JWT_SECRET: jwtSecretFromConfig', 'CLIENT_SECRET=your_client_secret',
                 # Short words stay at the floor 3.5 (2.86); a long run of one letter has no entropy.
                 'password: passwordhash', 'secret: ' + 'a' * 24]
        for line in quiet:
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(line), [])

    def test_secrets_key_shaped_like_a_camel_case_name(self):
        # TB-217: a hump of a camelCase name is a word (CAMEL_WORD). A key that starts with a lowercase run read as a
        # name and stayed open: a capital with no lowercase after it, humps of one lowercase letter, a digit inside.
        keys = ('aOeXGXnVAO' + 'Cbb1hL97O5', 'qwErTyUiOp' + 'AsDfGhJkLz', 'kmVxq7tRtp' + 'qLwz9nBsyh')
        names = ('API_TOKEN=', 'CLIENT_SECRET=', 'password: ', 'api_key: ', '{"access_token": "',
                 'export GITHUB_TOKEN=', 'DB_PASSWORD=')
        for key in keys:
            for before in names:
                with self.subTest(before + key):
                    self.assertEqual([v for _, v in secrets_scan.scan_line(before + key)], [key])
        quiet = ['JWT_SECRET: jwtSecretFromConfig', 'API_TOKEN=accessTokenValue', 'api_key: options.apiKey',
                 'GITHUB_TOKEN=githubTokenValue', 'CLIENT_SECRET=jwtSecretFromConfig', 'API_KEY=apiKey2ValueFrom']
        for line in quiet:
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(line), [])

    def test_secrets_random_keys_with_a_lowercase_start(self):
        # TB-217: the base (4839e42b6) missed 1 436 of these 2 000 keys, 1 435 by the camelCase rule. Now a key is
        # missed only below the entropy floor or with a placeholder word in it by chance (3 and 1 of 2 000).
        alphabet = string.ascii_letters + string.digits
        rnd = random.Random(217)
        missed = []
        made = 0
        while made < 2000:
            key = ''.join(rnd.choice(alphabet) for _ in range(20))
            if not key[0].islower():
                continue
            made += 1
            if not secrets_scan.scan_line(f'API_TOKEN={key}'):
                missed.append(key)
        other = [k for k in missed if secrets_scan.entropy(k) >= 3.5 and not secrets_scan.PLACEHOLDER.search(k)]
        self.assertEqual(len(other), 0)
        self.assertLessEqual(len(missed), 4)

    def test_secrets_key_after_underscore_or_dash(self):
        # OPS-71 (Claude lens #283): `\b` does not fire after `_`, so these keys passed; redact masks them.
        ant = 'sk-' + 'ant-' + 'Qz8Lm4Rt7Wx2Ny5Kp9Bv3Hd'
        glpat = 'glp' + 'at-' + 'Rt7Wx2Ny5Kp9Bv3HdQz8Lm'
        cases = [
            (f'x_{ant} end', 'anthropic-key', ant),
            (f'x_{glpat} end', 'gitlab-token', glpat),
            (f'TOKEN_{ant} end', 'anthropic-key', ant),
            (f'_{ant}_', 'anthropic-key', ant + '_'),
            (f'TOKEN_{glpat} end', 'gitlab-token', glpat),
        ]
        # The rest of the rules that redact starts after `_` too.
        for prefix, body, rule in (
                ('sk-' + 'proj-', 'Wx2Ny5Kp9Bv3HdQz8Lm4Rt7Xc6Fj1Gs0Ue', 'openai-key'),
                ('sk-' + 'or-v1-', 'a3f91c7e' * 6, 'openrouter-key'),
                ('gh' + 'p_', 'Ny5Kp9Bv3HdQz8Lm4Rt7Wx2Xc6Fj1Gs0Ue7Ia', 'github-token'),
                ('AK' + 'IA', 'Q7W2N5K9B3HD8L4R', 'aws-access-key'),
                ('AI' + 'za', 'Kp9Bv3HdQz8Lm4Rt7Wx2Ny5Xc6Fj1Gs0Ue7', 'google-api-key'),
                ('sk' + '_live_', 'Bv3HdQz8Lm4Rt7Wx2Ny5', 'stripe-key'),
                ('tb' + 'k_', 'Hd' + 'Qz8Lm4Rt7Wx2Ny5Kp9Bv3Xc6Fj1Gs0Ue', 't-boards-key'),
                ('xo' + 'xb-', '8312904756-Lm4Rt7Wx2Ny5', 'slack-token')):
            cases.append((f'id_{prefix}{body} end', rule, prefix + body))
            cases.append((f'id-{prefix}{body} end', rule, prefix + body))
        for line, rule, value in cases:
            with self.subTest(line):
                self.assertIn((rule, value), secrets_scan.scan_line(line))
        # A letter or a digit before the prefix is still a longer word, not a key.
        self.assertEqual(secrets_scan.scan_line(f'ask-{ant[3:]} x9{glpat}'), [])

    def test_secrets_starts_after_underscore_stay_linear(self):
        # OPS-71: a start after every `_`/`-` must not rescan a long run to its end. Each unit is repeated to 256 000
        # characters and closed by every end the rule bodies treat differently. With `github_pat_` started after `_`,
        # the `é` end takes 16 s.
        units = ('_sk-ant-', 'x_glpat-', '_sk-', '_sk-proj-', '_sk-or-v1-', '_ghp_', '_AKIA', '_AIza', '_sk_live_',
                 '_tbk_', 'github_pat_', 'xoxb-', 'xoxb_', '_xoxb-', '-xoxb', 'xoxb--')
        for unit in units:
            for end in ('', '_', '-', '!', 'é'):
                line = unit * (256000 // len(unit)) + end
                with self.subTest(unit=unit, end=end):
                    started = time.perf_counter()
                    secrets_scan.scan_line(line)
                    self.assertLess(time.perf_counter() - started, 1.0)

    def test_secrets_hostile_lines_stay_linear(self):
        # TB-136 security lens: a rule that may restart at every character and scan to the end of the line is
        # quadratic. On 64 000 characters each line takes up to 14 ms linear and 2.4-12 s quadratic.
        # TB-201: the bearer rule also goes on at a header name inside a value (13-19 ms on these units).
        for unit in ('_', 'A_', 'a_', 'a_A', 'API_KEY', 'TOKEN_', 'a.', 'a-', 'a+', 'eyJa.', 'sk-', 'Ab3+',
                     'Authorization: Bearer ', 'x,Authorization:Bearer ', 'aAuthorization:Bearer'):
            line = unit * (64000 // len(unit))
            with self.subTest(unit=unit):
                started = time.perf_counter()
                secrets_scan.scan_line(line)
                self.assertLess(time.perf_counter() - started, 1.0)

    def test_secrets_name_inside_a_value(self):
        # TB-198, as redact after #375/#378 and the TB-199 PR: a value may hold another name with its own value. The
        # search goes on after the last code character of a rejected value, else in its last 256 characters (a part
        # may pass where the whole failed the entropy floor or held a placeholder word); after a reported value, at
        # the name that ends it.
        key = ''.join(('Qz8Lm4', 'Rt7Wx2', 'Ny5Kp9Bv3'))
        for line in (f'B_SECRET" = "x(=C_SECRET={key}', f'CLIENT_SECRET = "{{{{vault}}}}/APP_SECRET={key}"',
                     f'A_TOKEN="abcdefB_TOKEN" = "{key}"', f'A_SECRET=fooB_SECRET: {key}',
                     f'A_TOKEN={"a" * 40}/B_TOKEN={key}', f'A_TOKEN=test/B_TOKEN={key}',
                     f'A_TOKEN=x(B_TOKEN=>{key}', f'A_TOKEN=x(y=>C_TOKEN={key}', f'A_TOKEN=x(B_TOKEN=y=>C_TOKEN={key}',
                     f'A_TOKEN=x(B_TOKEN = C_TOKEN = {key}', f'A_TOKEN=x(B_TOKEN = LONGER_C_TOKEN = {key}',
                     f' A_SECRET => password:x;passwd=>{key}'):
            with self.subTest(line):
                self.assertIn(key, [v for _, v in secrets_scan.scan_line(line)])
        # A name right after `${` is a shell reference, not an assignment (docker compose, HR measure).
        for line in ('A_SECRET=x=B_SECRET=abc(def', 'JWT_SECRET: getSecret(config)',
                     'MINIO_ROOT_PASSWORD: ${MINIO_ROOT_PASSWORD:?MINIO_ROOT_PASSWORD is not set}',
                     'API_TOKEN=${API_TOKEN:-changemechangeme}', 'password: ${password:?password is required here}'):
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(line), [])

    def test_secrets_separators(self):
        # TB-199, as redact after #375/#378 and the TB-199 PR: `:=` and `=>` gave `=` or `>` as the value; `==` and
        # `===` compare.
        key = ''.join(('Qz8Lm4', 'Rt7Wx2', 'Ny5Kp9Bv3'))
        for line in (f'GITHUB_TOKEN := "{key}"', f'password := {key}', f"'api_key' => '{key}'",
                     f':password => "{key}"', f'"DB_PASSWORD" => "{key}",'):
            with self.subTest(line):
                self.assertEqual([v for _, v in secrets_scan.scan_line(line)], [key])
        for line in (f'if (A_TOKEN === "{key}") run()', f'if (password == {key}) run()'):
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(line), [])

    def test_secrets_openai_key_body(self):
        # Claude lens #349: redact masks `sk-` with `_` or `-` in the body (sk-[A-Za-z0-9_-]{20,}), the scanner did not.
        key = 'sk-' + 'proj-' + 'Ab3_dE5-fG7hJ9kL2mN4pQ6r'
        for line in (f'OPENAI={key}', f'x_{key} end', f'"{key}"', f'{key}é'):
            with self.subTest(line):
                self.assertIn(('openai-key', key), secrets_scan.scan_line(line))
        # One finding per key: an Anthropic or an OpenRouter key is not an OpenAI key too.
        ant = 'sk-' + 'ant-' + 'api03-' + 'DU23N4NKoXWOMVoCEKBsg4tuFq74zLZ'
        orr = 'sk-' + 'or-v1-' + 'a3f91c7e' * 6
        self.assertEqual([r for r, _ in secrets_scan.scan_line(f'k {ant}')], ['anthropic-key'])
        self.assertEqual([r for r, _ in secrets_scan.scan_line(f'k {orr}')], ['openrouter-key'])

    def test_secrets_shell_default_assignment(self):
        # TB-200 item 1: `${NAME=<v>}` and `${NAME:=<v>}` give NAME a value when it is unset; the base found them.
        key = ''.join(('Qz8Lm4', 'Rt7Wx2', 'Ny5Kp9Bv3'))
        for line in (f'${{DB_PASSWORD="{key}"}}', f': "${{API_TOKEN:="{key}"}}"', f"echo ${{password='{key}'}}",
                     f'PASSWORD=${{DB_PASSWORD="{key}"}}',
                     # TB-214: without quotes the value ends at `}`; before, the `}` dropped it as code.
                     f'${{DB_PASSWORD:={key}}}', f'${{API_TOKEN={key}}}', f'cd ${{password:={key}}}/app',
                     f'PASSWORD=${{DB_PASSWORD:={key}}}', f'${{A_TOKEN:=${{B_TOKEN:={key}}}}}'):
            with self.subTest(line):
                self.assertEqual([v for _, v in secrets_scan.scan_line(line)], [key])
        # `${NAME:?…}`, `${NAME:-…}`, `${NAME:+…}` check NAME or give a word in its place, not to it.
        for line in (f'${{DB_PASSWORD:?{key} is not set}}', f'${{API_TOKEN:-{key} fallback}}',
                     f'${{password:+{key} and more}}', f'A_TOKEN: ${{A_TOKEN:?{key} is required}}',
                     f'${{DB_PASSWORD:?{key}}}', f'${{API_TOKEN:-{key}}}', f'${{password:+{key}}}',
                     # TB-214: a value up to `}` needs 12 characters; a reference is a placeholder.
                     '${DB_PASSWORD:=Qz8Lm4Rt7}', '${API_TOKEN:=${OTHER_API_TOKEN}}'):
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(line), [])

    def test_secrets_stub_word_inside_a_provider_key(self):
        # TB-200 item 2: a random key holds `xxx`, `test` or `fake` by chance (584 of 280 000 keys of 14 formats), so
        # in a provider key they count only as a whole word; a run of x counts from 8 characters.
        for line, rule in ((''.join(('sk-', 'proj-', 'Ab3dE5fG7h', 'TeSt', 'J9kL2mN4pQ6rSt8')), 'openai-key'),
                           (''.join(('gh', 'p_', 'A1b2C3', 'xXx', 'd4E5f6G7h8I9j0K1l2M3n4O5p6Q')), 'github-token'),
                           (''.join(('AK', 'IA', 'Q3R4', 'TEST', '7Z5RXK2W')), 'aws-access-key'),
                           (''.join(('tb', 'k_', 'Hd', 'Qz8Lm4', 'fake', 'Rt7Wx2Ny5Kp9Bv3Xc6Fj1Gs0Ue')), 't-boards-key')):
            with self.subTest(rule):
                self.assertEqual([r for r, _ in secrets_scan.scan_line(f'k {line}')], [rule])
        for line in ('sk-' + 'proj-' + 'x' * 48, 'gh' + 'p_' + 'x' * 36, 'AK' + 'IA' + 'X' * 16,
                     'AK' + 'IA' + 'IOSFODNN7' + 'EXAMPLE', 'AI' + 'zaSy' + 'X' * 33, 'sk-' + 'proj-abc123' + 'x' * 30,
                     'sk-' + 'test-' + '1234567890abcdefghij', 'xo' + 'xb-your-token-here-123',
                     'sk-' + 'fake-key-' + '1234567890abc'):
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(f'k {line}'), [])

    def test_secrets_password_type_name(self):
        # TB-200 item 3, the context rule of redact (TB-193): after a password name a type name is a type in an
        # annotation, after a bare `:` and before `,`, `;` or `)`. Elsewhere it may be a passphrase: after `=` the
        # same shape before `;` is a password in a connection string or a shell line (backend lens #408 B1).
        upper = ''.join(('Correct', 'Horse', 'Battery', 'Staple'))
        for line in ('password: PasswordCredential;', '(password: PasswordCredential, next: Next)',
                     '{ secret: SecretManagerServiceClient; }', 'type A = { pwd: PasswordHashOptions, b: B };'):
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(line), [])
        for line in (f'password: {upper}', f'secret = "{upper}";', f'{{"password": "{upper}", "n": 1}}',
                     f'Server=db;User Id=sa;Password={upper};Database=app', f'DB_PASSWORD={upper}; ./run',
                     f'"Password={upper},Timeout=30"'):
            with self.subTest(line):
                self.assertEqual([v for _, v in secrets_scan.scan_line(line)], [upper])

    def test_secrets_value_before_a_closing_paren(self):
        # SE-205 (Control N1 on #539), as redact: the value pattern glues a closing `)` to the value, and CODE_CHARS
        # dropped it. One final `)` is cut; in an annotation it is the character after the value (TB-200).
        upper = ''.join(('Correct', 'Horse', 'Battery', 'Staple'))
        words = upper.lower()
        key = ''.join(('Qz8Lm4', 'Rt7Wx2', 'Ny5Kp9Bv3'))
        for line, secret in ((f'CLIENT_SECRET={upper})', upper), (f'f(CLIENT_SECRET={upper})', upper),
                             (f'h(CLIENT_SECRET=>{upper})', upper), (f'f(CLIENT_SECRET := {upper})', upper),
                             (f'run(JWT_SECRET={words})', words), (f'$(GITHUB_TOKEN={key})', key),
                             (f'f(api_key={key})', key), (f'f(api_key: {key})', key),
                             (f'A_TOKEN=x(B_TOKEN={key})', key),
                             # SE-207: the whole trailing run of `)` is cut.
                             (f'f(g(CLIENT_SECRET={upper}))', upper), (f'f(g(GITHUB_TOKEN={key}))', key),
                             (f'f(g(api_key={key}))', key)):
            with self.subTest(line):
                self.assertEqual([v for _, v in secrets_scan.scan_line(line)], [secret])
        for line in ('f(password: PasswordCredential)', 'function f(apiKey: ApiKeyUsageRow)',
                     'f(CLIENT_SECRET: SecretManagerValue)', 'f(GITHUB_TOKEN=getGithubToken())',
                     'f(JWT_SECRET=jwtSecretValue)', 'f(CLIENT_SECRET=process.env.SECRET)',
                     'f(API_TOKEN=${API_TOKEN:-changemechange})', 'f(g(apiKey: ApiKeyUsageRow))',
                     'f(g(CLIENT_SECRET: SecretManagerValue))'):
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(line), [])

    def test_secrets_validation_rules(self):
        # TB-200 item 4: Laravel rules are lowercase words joined by `|`, each with an optional `:argument`.
        for line in ("'password' => 'required|string|min:8|confirmed',", "password: 'required|string|min:8'",
                     "'api_key' => 'nullable|string|max:255',", '"password" => "required|confirmed|min:12|max:64"',
                     "'password' => 'required|same:password_confirmation',",
                     "'current_password' => 'bail|required|different:new_password_value',",
                     "'secret' => 'sometimes|string|starts_with:sk_live_example'"):
            with self.subTest(line):
                self.assertEqual(secrets_scan.scan_line(line), [])
        key = ''.join(('Qz8', '|Lm4', 'Rt7Wx2Ny5'))
        self.assertEqual([v for _, v in secrets_scan.scan_line(f'password = "{key}"')], [key])
        # TB-214: an argument may not hide a key, and words joined by `|` are rules only with a rule word.
        arg = ''.join(('Qz8Lm4', 'Rt7Wx2', 'Ny5Kp9Bv3X'))
        for line in (f'API_KEY=alpha:{arg}|omega', f"'password' => 'required|min:{arg}'",
                     'password = "%s"' % '|'.join(('dolphin', 'sunrise', 'granite', 'meadow'))):
            with self.subTest(line):
                self.assertEqual(len(secrets_scan.scan_line(line)), 1)

    def test_secrets_inner_names_stay_linear(self):
        # TB-198: from the start of every rejected value a run of `A_TOKEN:=` nested one inner value per name (64 000
        # characters: 20 s). The CI runner is up to 10 times slower than a laptop, so the test compares 64 000
        # characters with 16 000: a linear scan takes about 4 times longer (3.6-4.0 measured), a quadratic one 16
        # times. CPU time, not wall-clock: on a shared runner a context switch in the long measurement alone made the
        # ratio 17 (8 failures in one run). A time below 10 ms counts as 10 ms (timer noise); 5 s is the guard
        # against a hang.
        units = ['A_SECRET=A_SECRET=', 'A_TOKEN=test/', 'A_TOKEN:=', 'api_key=api_key=', 'secret=secret=secret=',
                 'A_SECRET=fooB_SECRET: ', 'A_TOKEN=>(', 'A_TOKEN:=' * 27 + ' ', 'secret=' * 35 + ' ',
                 'pwd=' * 63 + ' ',
                 # TB-214: the value ends at `}`.
                 '${A_TOKEN:=}', '${A_TOKEN:=', 'A_TOKEN=}', '${A_TOKEN:=' * 20 + '}' * 20 + ' ',
                 # SE-207: a run of `)` glues to the value.
                 'CLIENT_SECRET=)))']

        def best(line):
            times = []
            for _ in range(2):
                started = time.process_time()
                secrets_scan.scan_line(line)
                times.append(time.process_time() - started)
            return min(times)

        for unit in units:
            with self.subTest(unit=unit[:24]):
                short = best(unit * (16000 // len(unit)))
                long = best(unit * (64000 // len(unit)))
                self.assertLess(long, 5.0)
                self.assertLess(long / max(short, 0.01), 8)

    def test_secrets_prefixed_names(self):
        # TB-266: the cases of the shared fixture. On board-agents 4839e42b6 the scanner found 8 of the 164 keys.
        with open(NAMES, encoding='utf-8') as f:
            names = json.load(f)
        key = ''.join(names['key'])
        for name in names['masked']:
            for form in names['forms']:
                line = form.replace('{name}', name).replace('{key}', key).rstrip('\n')
                with self.subTest(line=line.replace(key, '<key>')):
                    self.assertEqual([value for _, value in secrets_scan.scan_line(line)], [key])
        for line in names['quiet']:
            with self.subTest(line=line):
                self.assertEqual(secrets_scan.scan_line(line), [])

    def test_secrets_prefixed_names_edges(self):
        key = 'Qz8Lm4Rt7W' + 'x2Ny5Kp9Bv'
        # A bare name is as before: ASSIGNED finds `secret`, nothing finds `token`.
        for name, found in (('secret', 1), ('Secret', 1), ('token', 0), ('Token', 0)):
            self.assertEqual(len(secrets_scan.scan_line('%s: %s' % (name, key))), found, name)
        # The filter goes by the last word: a passphrase only under a name that ends in secret.
        for name, found in (('client_secret', 1), ('clientSecret', 1), ('github_token', 0), ('githubToken', 0),
                            ('secret_key', 0), ('secretKey', 0)):
            self.assertEqual(len(secrets_scan.scan_line(name + '=correcthorsebatterystaple')), found, name)
        # Known miss: capitalized words under a lowercase name. Under CLIENT_SECRET they are found.
        words = 'CorrectHorse' + 'BatteryStaple'
        self.assertEqual(secrets_scan.scan_line('client_secret=' + words), [])
        self.assertEqual(len(secrets_scan.scan_line('CLIENT_SECRET=' + words)), 1)
        # A variable is words; a random key with a credential hump is not.
        for name in ('refresh_token', 'refreshToken', 'client_secret'):
            for head in ('x2Key', 'q8Token'):
                found = [value for _, value in secrets_scan.scan_line(name + ': ' + head + key)]
                self.assertEqual(found, [head + key], name)
        # A lowerCamel value with a credential hump is a variable, open under CLIENT_SECRET too.
        for name in ('client_secret', 'CLIENT_SECRET'):
            self.assertEqual(secrets_scan.scan_line(name + '=mySecret' + 'Key2024'), [], name)
        self.assertEqual(secrets_scan.scan_line('onMustChangePassword = navigateToFirstLoginPassword,'), [])
        # A path is not a value (a compose secret file).
        self.assertEqual(secrets_scan.scan_line('postgres_password: /run/tb-secrets/postgres_password:ro'), [])
        # `(?i)s` also matches `\u017f`: the word check before the rules folds it to `s`.
        self.assertEqual([value for _, value in secrets_scan.scan_line('client_\u017fecret=' + key)], [key])

    def test_secrets_prefixed_names_stay_linear(self):
        # TB-266: units of NAMED names, 16 000 against 64 000 characters, as in test_secrets_inner_names_stay_linear.
        # Measured: growth 1.0-4.4, at most 0.11 s on 64 000 characters (`x_secret=` * 35).
        units = ['a_secret=a_secret=', 'aSecret=aSecret=', 'a_token:=', 'x_secret=' * 35 + ' ', 'a_secret:"',
                 "a_secret='", 'a_secret=a.', 'a-Secret:', 'a_secret=fooB_secret: ', 'secret_key=',
                 'a_secret=aSecretKey', 'a_token=aBcdeFghToken,',
                 'a_' * 40 + 'secret=']

        def best(line):
            times = []
            for _ in range(2):
                started = time.process_time()
                secrets_scan.scan_line(line)
                times.append(time.process_time() - started)
            return min(times)

        for unit in units:
            for end in ('', '!', '"'):
                with self.subTest(unit=unit[:24], end=end):
                    short = best(unit * (16000 // len(unit)) + end)
                    long = best(unit * (64000 // len(unit)) + end)
                    self.assertLess(long, 5.0)
                    self.assertLess(long / max(short, 0.01), 8)

    def test_hygiene(self):
        write(self.root, '.env', 'A=1\n')
        write(self.root, '.env.example', 'A=\n')
        write(self.root, 'a.md', 'text\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> b\n')
        write(self.root, 'run.sh', '#!/bin/bash\r\necho hi\r\n')
        write(self.root, 'big.bin', b'\1' * 1_100_000, 'wb')
        write(self.root, 'src/long.ts', 'x\n' * 10)
        self.git('add', '-A')
        self.git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base')
        write(self.root, 'src/long.ts', 'let x = 1;\n' * 600)
        self.git('add', '-A')
        self.git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'grow')
        got = self.findings('hygiene', base='HEAD~1')
        self.assertIn(('hygiene', 'error', '.env', 'must not be in git (01-base'), got)
        self.assertFalse(any(p == '.env.example' for _, _, p, _ in got))
        self.assertIn(('hygiene', 'error', 'a.md', 'merge conflict marker'), got)
        self.assertIn(('hygiene', 'error', 'run.sh', 'CRLF line endings break the interpreter line'), got)
        self.assertTrue(any(p == 'big.bin' and m.startswith('file is') for _, _, p, m in got))
        self.assertIn(('hygiene', 'warning', 'src/long.ts', '601 lines (> 500)'), got)

    def test_data(self):
        write(self.root, 'bad.json', '{"a": 1,}')
        write(self.root, 'dup.json', '{"a": 1, "a": 2}')
        write(self.root, 'tsconfig.json', '{ // comments are fine here\n}')
        write(self.root, 'log.jsonl', '{"a": 1}\nnot json\n')
        write(self.root, 'eval/board/plan-1.json', json.dumps({'projects': [{'key': 'P', 'cards': [
            {'key': 'A-1', 'status': 'to-do', 'priority': 'high', 'parent': 'A-2'},
            {'key': 'A-2', 'status': 'to-do', 'priority': 'high', 'parent': 'A-1'},
            {'key': 'A-3', 'status': 'later', 'priority': 'high', 'blocks': ['Z-9', 'TB-1']}]}]}))
        write(self.root, 'eval/data/decisions.jsonl', '{"id": "d-1", "q": "q", "a": "", "source": "s", "date": "x"}\n')
        journal = {'entries': [{'idx': 0, 'when': 200, 'tag': '0000_a'}, {'idx': 1, 'when': 100, 'tag': '0001_b'}]}
        write(self.root, 'boards/apps/api/drizzle/meta/_journal.json', json.dumps(journal))
        write(self.root, 'boards/apps/api/drizzle/meta/0000_snapshot.json', '{}')
        write(self.root, 'boards/apps/api/drizzle/0000_a.sql', 'select 1;')
        write(self.root, 'boards/apps/api/drizzle/0002_orphan.sql', 'select 1;')
        got = self.findings('data')
        paths = {(p, m) for _, level, p, m in got if level == 'error'}
        self.assertIn(('bad.json', 'invalid JSON'), paths)
        raw = self.findings_raw('data')
        self.assertTrue(any(f.path == 'dup.json' and "duplicate key 'a'" in f.message for f in raw))
        self.assertNotIn(('tsconfig.json', 'invalid JSON'), paths)
        self.assertIn(('log.jsonl', 'invalid JSON line'), paths)
        plan = {m for p, m in paths if p == 'eval/board/plan-1.json'}
        self.assertTrue({'subtask cycle through A-1', 'A-3 points to unknown card Z-9'} <= plan)
        self.assertIn('A-3', plan)  # unknown status 'later'
        self.assertNotIn('A-3 points to unknown card TB-1', plan)  # seed cards live on the board
        self.assertIn(('eval/data/decisions.jsonl', 'missing a'), paths)
        journal_msgs = {m for p, m in paths if p.endswith('_journal.json')}
        self.assertIn('0001_b', journal_msgs)  # `when` went backwards / no .sql
        self.assertIn(('boards/apps/api/drizzle/0002_orphan.sql', 'migration is not in the journal — it never runs'),
                      paths)

    def drizzle_tree(self, entries, snapshots):
        """entries: [(idx, tag, when)]; snapshots: {number: (id, prevId)}; every entry gets its .sql."""
        base = 'boards/apps/api/drizzle'
        write(self.root, base + '/meta/_journal.json', json.dumps({'entries': [
            {'idx': i, 'when': w, 'tag': t} for i, t, w in entries]}))
        for _, t, _ in entries:
            write(self.root, '%s/%s.sql' % (base, t), 'select 1;')
        for num, (sid, prev) in snapshots.items():
            write(self.root, '%s/meta/%s_snapshot.json' % (base, num), json.dumps({'id': sid, 'prevId': prev}))
        return {f.message for f in self.findings_raw('data') if f.level == 'error'}

    def findings_raw(self, only):
        self.git('add', '-A')
        return run.collect(self.root, tuple(only.split(',')), None)[0]

    def test_drizzle_journal_ok(self):
        msgs = self.drizzle_tree([(0, '0000_a', 100), (1, '0001_b', 200)], {'0000': ('A', 'Z'), '0001': ('B', 'A')})
        self.assertEqual(msgs, set())

    def test_drizzle_journal_rebase_mistakes(self):
        # OPS-74: two PRs took 0084; the second was rebased, appended without renumbering, without a snapshot, and
        # kept its older `when` — drizzle would skip it on existing databases
        msgs = self.drizzle_tree([(0, '0000_a', 100), (1, '0001_b', 300), (2, '0001_c', 200)],
                                 {'0000': ('A', 'Z'), '0001': ('B', 'A')})
        self.assertIn('0001_c: number in the tag is not 0002 — renumber it', msgs)
        self.assertTrue(any(m.startswith('0001_c: when 200 is not newer') for m in msgs))
        msgs = self.drizzle_tree([(0, '0000_a', 100), (1, '0001_b', 200), (2, '0002_c', 300)],
                                 {'0000': ('A', 'Z'), '0001': ('B', 'A')})
        self.assertIn('0002_c: no snapshot — generate the migration with db:generate', msgs)

    def test_drizzle_snapshot_on_another_base(self):
        # generated on the old base: its prevId points past the migration that merged first
        msgs = self.drizzle_tree([(0, '0000_a', 100), (1, '0001_b', 200), (2, '0002_c', 300)],
                                 {'0000': ('A', 'Z'), '0001': ('B', 'A'), '0002': ('C', 'A')})
        self.assertIn('0002_c: snapshot prevId A is not the id of 0001_b — regenerate it on top of the journal', msgs)

    def test_drizzle_allowlist_names_each_shipped_migration(self):
        write(self.root, 'infra/checks/allow.txt',
              'data  boards/apps/api/drizzle/meta/_journal.json  0001_b: no snapshot\n')
        msgs = self.drizzle_tree([(0, '0000_a', 100), (1, '0001_b', 200), (2, '0002_c', 300)],
                                 {'0000': ('A', 'Z'), '0002': ('C', 'Q')})
        self.assertEqual(msgs, set())   # 0001 shipped without a snapshot; 0002 after a gap is not chained
        os.remove(os.path.join(self.root, 'boards/apps/api/drizzle/meta/0002_snapshot.json'))
        msgs = self.findings_raw('data')
        self.assertIn('0002_c: no snapshot — generate the migration with db:generate', {f.message for f in msgs})

    def test_oq_schema_has_one_writer(self):
        bad = {
            'boards/apps/api/src/a.ts': 'await db.execute(sql`select * from oq.docs`)',
            'boards/apps/api/src/b.ts': 'db.execute(sql`insert into "oq"."events" (id) values (1)`)',
            'boards/packages/x/src/c.ts': 'export const oq = pgSchema("oq")',
            'boards/apps/api/src/d.ts': "await client.query('SET search_path TO oq, public')",
            'boards/apps/api/scripts/e.sh': 'psql -c "alter schema oq owner to t_boards"',
        }
        fine = {
            'boards/apps/api/drizzle/0005_oq.sql': 'CREATE TABLE "oq"."docs" ("id" text);',
            'boards/apps/web/src/queue.ts': 'fetch(`/api/oq/v1/db/items?state=1`)',
            'boards/apps/web/src/names.ts': 'const oqDocs = items.docs; const ok = toq.events',
            'boards/tests/api-integration/oq-schema.test.ts': 'await client.query("select 1 from oq.docs")',
            'boards/apps/api/README.md': 'The console writes oq.docs.',
            'infra/ops-console/server/db/pg.ts': 'select * from oq.docs',
        }
        for rel, text in {**bad, **fine}.items():
            write(self.root, rel, text + '\n')
        hits = {p for _, level, p, m in self.findings('data') if level == 'error' and m.startswith('SQL to the')}
        self.assertEqual(hits, set(bad))

    def test_syntax(self):
        write(self.root, 'ok.py', 'x = 1\n')
        write(self.root, 'bad.py', 'def f(:\n')
        write(self.root, 'bad.sh', '#!/bin/bash\nif then fi\n')
        got = self.findings('syntax')
        self.assertIn(('syntax', 'error', 'bad.py', 'python'), got)
        self.assertIn(('syntax', 'error', 'bad.sh', 'bash -n'), got)
        self.assertFalse(any(p == 'ok.py' for _, _, p, _ in got))

    def test_commitlint(self):
        # IDEA-59: the rules of @commitlint/config-conventional without node_modules.
        for message in ('fix(web): кнопка «ИИ-ревью» в строке PR',
                        'feat!: x\n\nbody line\n',
                        'fix(checks): ' + 'x' * 82,
                        'Merge branch \'origin/topic\' into fix/x',
                        'Merge branch \'origin/topic\' into dev/y',
                        'Revert "fix: x"',
                        'fixup! feat: x'):
            with self.subTest(message):
                self.assertEqual(commitlint.check(message), [])
        self.assertTrue(any('type must be one of' in e for e in commitlint.check('evolve: x')))
        long_header = 'fix(web): ' + 'x' * 100
        self.assertEqual(commitlint.check(long_header),
                         ['header must not be longer than 100 characters, current length is %d' % len(long_header)])
        self.assertIn('subject may not be empty', commitlint.check('fix: '))
        self.assertIn('subject may not end with full stop', commitlint.check('fix: add thing.'))
        self.assertIn('type must be lower-case', commitlint.check('FIX: add thing'))
        self.assertTrue(any('type must be one of' in e for e in commitlint.check('fixes: add thing')))
        self.assertTrue(any('header must be "type(scope): subject"' in e for e in commitlint.check('fix add thing')))
        self.assertTrue(any('body line 3' in e for e in commitlint.check('fix: x\n\n' + 'y' * 101)))
        msg = os.path.join(self.root, 'COMMIT_EDITMSG')
        write(self.root, 'COMMIT_EDITMSG', 'fix: x\n\nbody\n')
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(commitlint.main([msg]), 0)
            self.assertEqual(commitlint.main(['--message', 'fix: ' + 'x' * 200]), 1)

    def test_allowlist_and_exit_code(self):
        write(self.root, 'a.zip', b'PK', 'wb')
        self.git('add', '-A')
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(run.main(['--root', self.root, '--only', 'hygiene']), 1)
            write(self.root, 'infra/checks/allow.txt', '# published download\nhygiene  a.zip\n')
            self.assertEqual(run.main(['--root', self.root, '--only', 'hygiene']), 0)


if __name__ == '__main__':
    unittest.main()
