"""
gh, curl и код интерпретаторов для merge-guard (pre-tool-use-merge-guard.py): мёрж PR, деплой руками и запись в
защищённую ветку (merge_guard_git.protected_branches) через `gh pr`/`gh api`/GraphQL/`gh workflow`, HTTP к
api.github.com и те же команды внутри subprocess-кода.
"""
import json
import os
import re
import shlex

from merge_guard_files import GH_MOVED, GH_WRITTEN, open_regular, rewritten
from merge_guard_anchor import ANCHOR_WRITE, interp_anchor
from merge_guard_git import MAIN_WRITE, is_protected, mentions_protected
from merge_guard_mcp import DEPLOY, MERGE
from merge_guard_shell import SUBST, device


API_VALUE_FLAGS = {"-H", "--header", "-q", "--jq", "-t", "--template", "--hostname", "-p", "--preview", "--cache"}
API_FIELD_FLAGS = {"-f", "-F", "--field", "--raw-field", "--input"}
API_VALUED = API_VALUE_FLAGS | API_FIELD_FLAGS | {"-X", "--method"}
GH_BOOL = {"-h", "--help", "--version"}  # единственные флаги без значения у gh и его групп (pr, workflow, run, alias)
GH_BUILTIN = set("""agent-task alias api attestation auth browse cache codespace completion config copilot discussion
extension gist gpg-key help issue label licenses org pr preview project release repo ruleset run search secret skill
ssh-key status variable version workflow""".split())  # gh 2.100; иное слово — псевдоним, расширение или опечатка
GH_PROTECTED = (["pr", "merge"], ["workflow", "run"], ["run", "rerun"])
BODY_MAX = 1024 * 1024
GH_UNKNOWN = ("подкоманда gh не встроенная и не прочитанный псевдоним (нет в config.yml, конфиг не в простом виде или его "
              "меняет та же команда, shell-псевдоним, расширение, опечатка) — что выполнит gh, не видно")
GH_KEY = r"[A-Za-z0-9_][\w.-]*"
UNSEEN_BODY = "запрос GraphQL, тело которого не видно (stdin, файла ещё нет или он больше 1 МБ)"
# OPSP-17: ловим `gh pr merge --squash` без явного тела (легенда инцидента — MERGE_UNSAFE_WHY, она же в сообщении
# отказа). Консоль (github.ts unskip) тело пишет явно, терминал — нет; явное -b/--body/-F/--body-file делает состав
# тела решением вызывающего. `--body ""` gh отправляет как явное пустое тело (cli/cli pkg/cmd/pr/merge/merge.go:
# Changed("body") → BodySet → setCommitBody) — состав из коммитов не собирается.
MERGE_UNSAFE = "squash-мёрж без --body"
MERGE_UNSAFE_WHY = ("GitHub соберёт тело коммита из сообщений коммитов PR, «[skip ci]» из них выключит workflows "
                    "пуша в main, и прод не выкатится (OPSP-17, случай #688)")
PR_BODY = ("-b", "--body", "-F", "--body-file")
PR_BOOL_TRUE = frozenset(("1", "t", "T", "true", "TRUE", "True"))  # pflag ParseBool: только эти — истина
PR_SHORT_VALUE = "btFR"  # короткие флаги gh pr merge со значением: body, subject, body-file, repo — снимок на момент
                         # правки; новый такой флаг у gh — добавить, иначе связка с ним даст ложный отказ
PR_SHORT_BODY = frozenset(t[1] for t in PR_BODY if len(t) == 2 and t[0] == "-")  # «b», «F» — из PR_BODY, не третьей копией
PR_VALUED_LONG = ("--body", "--body-file", "--subject", "--match-head-commit", "--repo")  # те же со значением, длинные
UNSEEN_MERGE = "gh pr merge с невидимыми флагами ($ или подстановка) — состав тела неизвестен"
VISIBILITY = "смена видимости репозитория (код, история и docs открываются разом и необратимо)"  # IS-124
VIS_KEYS = ("visibility", "private")
# Сам репозиторий, не его ресурсы: `repos/<o>/<r>` или `repositories/<id>` (GitHub отвечает на него 200, не редиректом).
REPO_PATH = r"(?:^|/)(?:repos/[^/]+/[^/]+|repositories/\d+)$"
# Тот же путь в URL: хост без учёта регистра, с точкой в конце и портом (`API.GITHUB.COM:443`) — искать в blob.lower().
API_REPO = r"api\.github\.com\.?(?::\d+)?/(?:repos/[^/\s\"'`?#]+/[^/\s\"'`?#]+|repositories/\d+)(?=[\s\"'`?#),;]|$)"
# Путь URL к api.github.com и сегмент `.` или `..` (и `%2e`) в нём: curl, wget и httpie убирают такие сегменты до отправки
# (RFC 3986), и `…/x/../repos/o/r` уходит к самому репозиторию мимо API_REPO (backend #276 B1). finditer без перекрытий —
# разбор линейный и на длинном тексте.
API_URL_PATH = re.compile(r"api\.github\.com\.?(?::\d+)?(/[^\s\"'`?#]*)")
DOT_SEGMENT = re.compile(r"/(?:\.|%2e){1,2}(?=/|$)")
# curl/wget/httpie шлют не GET: метод, тело или выгрузка. Значение метода — отдельно (`-X GET` — чтение).
# `-X PATCH`, `-sXPATCH`, `--method=PATCH`; `(?!H)` — склеенный заголовок `-HX-GitHub-Api-Version: …` не метод
HTTP_METHOD = re.compile(r"(?:-(?!H)[A-Za-z]*X|--request|--method)(?:=?(.+))?")
HTTP_BODY = re.compile(r"-d.*|--data(?:-\w+)?(?:=.*)?|--json(?:=.*)?|-T.*|--upload-file(?:=.*)?|-F.*|--form(?:-string)?(?:=.*)?|"
                       r"--(?:body|post)-(?:file|data)(?:=.*)?|-(?!H)[A-Za-z]*[dTF][A-Za-z]*")
HTTPIE_ITEM = re.compile(r"[\w\[\].-]+(?::=@?|=(?!=)@?|@)")  # `http URL private:=false` — httpie с данными шлёт POST


def field_file(path, cwd=".", written=()):
    """Файл, содержимое которого gh отправит (`-F query=@file`, `--input file`): None — тело не видно: stdin (`@-`,
    `--input -`, `/dev/stdin`, `/dev/fd/N`), не обычный файл (FIFO), файла нет, его пишет та же команда (written —
    имена) или он больше BODY_MAX, иначе текст."""
    if path == "-" or device(path, cwd) or rewritten([path], written):
        return None
    f = open_regular(os.path.join(cwd, os.path.expanduser(path)))
    if f is None:
        return None
    with f:
        text = f.read(BODY_MAX + 1)
    return None if len(text) > BODY_MAX else text.decode("utf-8", errors="replace")


def api_args(args):
    """Аргументы `gh api` в виде «флаг значение» — как их разбирает pflag (cobra): `--input=f`, `-Fk=v`, `-F=k=v`,
    связка `-iF k=v`; значение флага — следующий аргумент, даже если начинается с `-`. После `--` — только слова."""
    out, i = [], 0
    while i < len(args):
        x, nxt = args[i], args[i + 1] if i + 1 < len(args) else ""
        name, eq, val = x.partition("=")
        if x == "--":
            return out + args[i + 1:]
        if x.startswith("--") and name in API_VALUED:
            out, i = out + ([name, val] if eq else [x, nxt]), i + (1 if eq else 2)
            continue
        if re.fullmatch(r"-[^-].*", x):
            j = next((j for j in range(1, len(x)) if "-" + x[j] in API_VALUED), None)
            if j is not None:
                rest = x[j + 1:]
                rest = rest[1:] if rest.startswith("=") and len(rest) > 1 else rest
                out, i = out + ["-" + x[j], rest or nxt], i + (1 if rest else 2)
                continue
        out, i = out + [x], i + 1
    return out


def contents_branch(fields):
    """Ветка записи `PUT …/contents/…`: значение поля branch (последнее), "@" — не видно (`-F branch=@f`,
    `-F branch={branch}` — gh подставит текущую ветку, тело из `--input`), None — не задана (ветка по умолчанию)."""
    branch = None
    for flag, raw, _ in fields:
        key, _, value = raw.partition("=")
        if flag == "--input":
            branch = "@"
        elif key == "branch":
            branch = "@" if flag in ("-F", "--field") and (value.startswith("@") or "{" in value) else value
    return branch


def body_visibility(body):
    """Тело запроса меняет видимость: ключ visibility или private на любом уровне JSON (`\\u`-escape в ключе JSON
    декодирует — текстом его не найти) или тело не JSON: что поймёт GitHub, не видно (SE-91)."""
    keys = []

    def pairs(items):
        keys.extend(k for k, _ in items)
        return dict(items)

    try:
        json.loads(body, object_pairs_hook=pairs)
    except (ValueError, RecursionError):
        return True
    return any(k.lower() in VIS_KEYS for k in keys)


def repo_visibility(fields):
    """`PATCH repos/<o>/<r>` меняет видимость: поле visibility или private (`-f`, `-F`), такой ключ в теле `--input`
    или тело `--input` не видно (stdin, файла нет, больше 1 МБ) либо не JSON."""
    for flag, raw, body in fields:
        if flag == "--input" and (not body or body_visibility(body)):
            return True
        if flag != "--input" and raw.partition("=")[0].lower() in VIS_KEYS:
            return True
    return False


def http_write(a):
    """curl/wget/httpie шлёт не GET: метод не GET/HEAD, тело или выгрузка (в том числе из файла и stdin — его не видно),
    слово метода (`http PATCH URL`) или данные httpie (`http URL private:=false`)."""
    httpie = os.path.basename(a[0]) in ("http", "https") if a else False
    for i, t in enumerate(a[1:], 1):
        m = HTTP_METHOD.fullmatch(t)
        if m:
            value = m.group(1) or (a[i + 1] if i + 1 < len(a) else "")
            if value.upper() not in ("GET", "HEAD"):
                return True
            continue
        if HTTP_BODY.fullmatch(t) or t.upper() in ("POST", "PUT", "PATCH", "DELETE"):
            return True
        if httpie and not t.startswith("-") and HTTPIE_ITEM.match(t):
            return True
    return False


GQL_MERGE = r"\bmergePullRequest\b"
GQL_SQUASH = re.compile(r"mergeMethod\s*[:=]\s*[\"']?squash\b", re.I)
GQL_BODY = re.compile(r"commitBody\s*[:=]")
GQL_UNSEEN = re.compile(r"mergePullRequest\s*\(\s*(?:input\s*:\s*)?\$|mergeMethod\s*[:=]\s*\$|variable")
REST_SQUASH = re.compile(r"merge[_-]?method[\"']?\s*[:=]\s*[\"']?squash\b", re.I)
REST_BODY = re.compile(r"commit[_-]?body[\"']?\s*[:=]", re.I)
REST_UNSEEN = re.compile(r"merge[_-]?method[\"']?\s*[:=]\s*[\"']?(?:\$|%|\{)")


def merge_blind_message(found):
    """Отказ OPSP-17 (squash-мёрж без явного тела) — текст с причиной и подсказкой, и Контролю тоже."""
    blind = [(k, d) for k, d in found if k in (MERGE_UNSAFE, UNSEEN_MERGE)]
    if not blind:
        return None
    return (f"merge-guard: {blind[0][0]} — {MERGE_UNSAFE_WHY}. Задайте тело явно: --body \"\" (gh шлёт его как "
            "явное пустое — состав не собирается) или непустое; команду с $/подстановкой перепишите литералом — "
            "и `$` внутри текста тела (напр. «cost $5») уберите или передайте файл через -F; "
            "сознательный пропуск деплоя опишите в теле сами. И Контролю тоже. Команда: "
            f"{blind[0][1]}")


def graphql_merge_verdict(blob):
    """GraphQL mergePullRequest: squash без commitBody — MERGE_UNSAFE (тело соберётся из коммитов PR, [skip ci]
    выключит push-workflow); поле из переменной — UNSEEN_MERGE (fail-closed). OPSP-17."""
    if not re.search(GQL_MERGE, blob):
        return None
    if GQL_SQUASH.search(blob):
        return MERGE if GQL_BODY.search(blob) else MERGE_UNSAFE
    if GQL_UNSEEN.search(blob) and not GQL_BODY.search(blob):
        return UNSEEN_MERGE
    return MERGE


def api_merge_verdict(fields, unseen):
    """`gh api …/pulls/N/merge`: squash без commit_body — MERGE_UNSAFE; тело запроса не видно — UNSEEN_MERGE."""
    method, body = None, False
    for flag, raw, text in fields:
        if flag == "--input":
            if text is None:
                return UNSEEN_MERGE
            try:
                doc = json.loads(text)
            except ValueError:
                return UNSEEN_MERGE
            if isinstance(doc, dict):
                if "commit_body" in doc:
                    body = True
                if "merge_method" in doc:
                    method = doc["merge_method"]
            continue
        key, _, value = raw.partition("=")
        if key == "commit_body":
            body = True
        elif key == "merge_method":
            if value.startswith("@") or "$" in value or re.search(SUBST, value) or "{" in value:
                return UNSEEN_MERGE
            method = value
    if method is None:
        return MERGE
    if str(method).lower() == "squash":
        return MERGE if body else MERGE_UNSAFE
    return MERGE


def text_rest_merge_verdict(blob):
    """REST merge в тексте команды (curl/wget/python/…): squash без commit_body — MERGE_UNSAFE."""
    if REST_SQUASH.search(blob):
        return MERGE if REST_BODY.search(blob) else MERGE_UNSAFE
    if REST_UNSEEN.search(blob) and not REST_BODY.search(blob):
        return UNSEEN_MERGE
    return MERGE


def classify_gh_api(a, cwd=".", written=()):
    a = a[:2] + api_args(a[2:])
    method, path, fields, unseen = None, None, [], False
    i = 2
    while i < len(a):
        t = a[i]
        nxt = a[i + 1] if i + 1 < len(a) else ""
        if t in ("-X", "--method"):
            method, i = nxt.upper(), i + 2
        elif t in API_FIELD_FLAGS:
            # `-f` шлёт значение как есть; `-F k=@f` — содержимое файла; `--input` — сам путь, тело запроса целиком
            value = nxt.partition("=")[2]
            ref = nxt if t == "--input" else value[1:] if t in ("-F", "--field") and value.startswith("@") else None
            body = "" if ref is None else field_file(ref, cwd, written)
            unseen = unseen or body is None
            fields.append((t, nxt, body or ""))
            i += 2
        elif t in API_VALUE_FLAGS:
            i += 2
        else:
            if not t.startswith("-") and path is None:
                path = t
            i += 1
    p = (path or "").split("?")[0].rstrip("/")
    blob = " ".join(a + [x for _, raw, body in fields for x in (raw, body)])
    if p == "graphql" or p.endswith("/graphql"):
        if unseen:
            return UNSEEN_BODY
        # На будущее: сейчас у UpdateRepositoryInput нет поля visibility и мутации видимости в схеме нет (интроспекция
        # Контроля 14.11, SE-91) — правило не срабатывает, но и не мешает.
        if re.search(r"\bupdateRepository\b", blob) and re.search(r"\bvisibility\b", blob):
            return VISIBILITY
        if re.search(GQL_MERGE, blob):
            return graphql_merge_verdict(blob)
        if re.search(r"\b(enablePullRequestAutoMerge|mergeBranch)\b", blob):
            return MERGE
        if re.search(r"\b(createCommitOnBranch|updateRefs?|deleteRef)\b", blob) and mentions_protected(blob, cwd):
            return MAIN_WRITE
        if re.search(r"\b(updateBranchProtectionRule|deleteBranchProtectionRule)\b", blob):
            return MAIN_WRITE
        return None
    if (method or ("POST" if fields else "GET")) == "GET":
        return None
    if re.search(REPO_PATH, p) and repo_visibility(fields):
        return VISIBILITY
    if re.search(r"/pulls/\d+/merge$", p):
        return api_merge_verdict(fields, unseen)
    if p.endswith("/merges"):
        return MERGE
    if re.search(r"/dispatches$|/actions/runs/\d+/rerun(-failed-jobs)?$|/actions/jobs/\d+/rerun$", p):
        return DEPLOY
    if re.search(r"/rulesets", p):
        return MAIN_WRITE
    ref = re.search(r"/git/refs/heads/(.+)$|/branches/([^/]+)(?:/|$)", p)
    if ref and is_protected(ref.group(1) or ref.group(2), cwd):
        return MAIN_WRITE
    if "/contents/" in p:
        branch = contents_branch(fields)
        if branch is None or branch == "@" or is_protected(branch, cwd):
            return MAIN_WRITE
    return None


def gh_words(args):
    """Слова команды gh так, как подкоманду ищет cobra (stripFlags): `--x` и `-x` без `=` берут следующий аргумент
    значением — и неизвестный флаг тоже (`gh pr --subject x merge 1` — это pr merge, `gh -X PUT api …` — api), кроме
    GH_BOOL; `--` — конец. [(индекс, слово)]."""
    out, i = [], 0
    while i < len(args) and args[i] != "--":
        x = args[i]
        if x.startswith("-") and "=" not in x and (x.startswith("--") or len(x) == 2) and x not in GH_BOOL:
            i += 2
            continue
        out += [] if x.startswith("-") else [(i, x)]
        i += 1
    return out


def yaml_str(v):
    """Строка YAML в одну строку: '…' ('' — кавычка), "…" без `\\`, простая (` #…` — комментарий); None — иное: блок,
    якорь, тег, поток, экранирование, `: ` внутри."""
    v = v.strip(" ")
    m = re.fullmatch(r"'((?:[^']|'')*)'( +#.*)?|\"([^\"\\\\]*)\"( +#.*)?", v)
    if m:
        return m.group(1).replace("''", "'") if m.group(1) is not None else m.group(3)
    v = re.sub(r" +#.*", "", v)
    return None if not v or v[0] in "'\"#&*!|>{}[],%@`?:-" or ": " in v or v.endswith(":") else v


def gh_aliases(text):
    """Псевдонимы config.yml в том простом виде, в каком их пишет gh: один верхний `aliases:`, под ним строки
    `имя: значение` с одним отступом, верхние ключи — простые, значения в одну строку. None — файл не в этом виде:
    как его прочтёт YAML в gh, не видно (блок, многострочное значение, якорь, дубль, поток, табуляция)."""
    if re.search(r"[\x00-\x09\x0b\x0c\x0e-\x1f\x7f\x85\u2028\u2029\ufeff]", text):
        return None
    out, tops, block, ind = {}, set(), False, None
    for line in re.split(r"\r\n|\r|\n", text):
        body = line.lstrip(" ")
        if not body or body.startswith("#"):
            continue
        if line[0] != " ":
            m = re.fullmatch(rf"({GH_KEY}) *:(?: +(.*))?", line)
            v = m and (m.group(2) or "").strip(" ")
            if not m or m.group(1) in tops or v and not v.startswith("#") and (m.group(1) == "aliases" or yaml_str(v) is None):
                return None
            tops.add(m.group(1))
            block = m.group(1) == "aliases"
            continue
        if block:
            ind = ind or len(line) - len(body)
            m = re.fullmatch(rf" {{{ind}}}({GH_KEY}|'[^']*'|\"[^\"\\\\]*\") *: +(.*)", line)
            key = m and (m.group(1)[1:-1] if m.group(1)[0] in "'\"" else m.group(1))
            if not m or key in out or yaml_str(m.group(2)) is None:
                return None
            out[key] = yaml_str(m.group(2))
    return out


def gh_alias(name, written=()):
    """Раскрытие псевдонима gh так, как его прочтёт gh: config.yml из GH_CONFIG_DIR, XDG_CONFIG_HOME/gh, ~/.config/gh.
    False — псевдонима нет: конфиг прочитан (или его нет вовсе), расширения с тем же именем нет. None — не узнать:
    конфиг не в простом виде (gh_aliases), не читается или его пишет либо переносит та же команда (written: config.yml
    по имени, GH_MOVED, GH_WRITTEN; ANY не в счёт — его даёт и сам вызов псевдонима, а ANY + имя приходит только вместе с
    именем), расширение с тем же именем (у gh оно главнее)."""
    data = os.environ.get("GH_DATA_DIR") or os.path.join(
        os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "gh")
    if {"config.yml", GH_MOVED, GH_WRITTEN} & set(written) or os.path.lexists(os.path.join(data, "extensions", "gh-" + name)):
        return None
    home = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    path = os.path.join(os.environ.get("GH_CONFIG_DIR") or os.path.join(home, "gh"), "config.yml")
    f = open_regular(path)
    if f is None:
        return None if os.path.lexists(path) else False
    with f:
        text = f.read(BODY_MAX + 1)
    aliases = None if len(text) > BODY_MAX else gh_aliases(text.decode("utf-8", errors="replace"))
    return None if aliases is None else aliases.get(name, False)


def alias_tokens(exp, args):
    """Аргументы gh после раскрытия псевдонима — как expandAlias в gh: `$N` подставляется, пока в раскрытии есть `$`,
    остальное дописывается в конец. None — shell-псевдоним (`!…`), лишний `$N` (gh откажет), `#` или `\\` (google/shlex
    в gh читает их не как shlex в Python: `#` в начале слова — комментарий, `\\` в "…" экранирует любой символ)."""
    if exp.startswith("!"):
        return None
    extra = []
    for n, x in enumerate(args, 1):
        if "$" in exp:
            exp = exp.replace(f"${n}", x)
        else:
            extra.append(x)
    if re.search(r"\$\d|#|\\", exp):
        return None
    try:
        return shlex.split(exp) + extra
    except ValueError:
        return None


def alias_risky(rest):
    """`gh alias set имя раскрытие` (rest — после set): псевдонимом можно дойти до мёржа, деплоя или api — раскрытие
    shell (`!…`, `--shell`), из stdin, только флаги, `#` или `\\`, `$N` на месте подкоманды, не встроенная группа
    (другой псевдоним, расширение), api или префикс pr merge / workflow run / run rerun: хвост допишут при вызове
    (`gh p merge 1`)."""
    pos = [x for x in rest if x not in ("--clobber", "-s", "--shell", "-h", "--help", "--")]
    try:
        words = [w for _, w in gh_words(shlex.split(" ".join(pos[1:])))]  # `-` (stdin) — пустой список слов
    except ValueError:
        return True
    if {"-s", "--shell"} & set(rest) or re.search(r"#|\\", " ".join(pos[1:])) or not words:
        return True  # `#` и `\` google/shlex в gh читает иначе (alias_tokens)
    if "$" in " ".join(words[:2]) or words[0] not in GH_BUILTIN:
        return True  # `!…` — тоже не встроенная группа
    if words[0] == "api":
        return True
    return words[0] in ("pr", "workflow", "run") and (len(words) < 2 or words[:2] in GH_PROTECTED)


def _short_parse(body):
    """Разобрать остаток токена после `-` как pflag (spf13) — линзы «продукт и простота», прогон 26.12:
    флаг со значением (PR_SHORT_VALUE) поглощает остаток, съев ведущий `=` (только если после него есть ещё символы,
    как в pflag); bool-флаг с `=знач` получает явное значение. Вернуть [(буква, значение|None)]."""
    out = []
    i, n = 0, len(body)  # по индексу, без срезов на каждую букву (линза «ресурсы», прогон 26.12)
    while i < n:
        ch = body[i]
        i += 1
        if n - i > 1 and body[i] == "=":
            out.append((ch, body[i + 1:]))
            return out
        if ch in PR_SHORT_VALUE:
            out.append((ch, body[i:] or None))
            return out
        out.append((ch, None))
    return out


def squash_blind(args):
    """`gh pr merge --squash` без тела — почему это отказ, см. MERGE_UNSAFE_WHY. Тело: точные -b/--body/-F/--body-file,
    префиксы --body=/--body-file=, короткие b/F с присоединённым значением (`-b=fix`, `-Ffile`) или в связке (`-dsb`).
    Squash: -s/--squash или `--squash=<истинное bool>`; `--squash=false`/`-s=false` — не squash; повтор флага —
    присваивание, последний выигрывает (pflag): `--squash --squash=false` — не squash. Связки — по pflag:
    `-ts` = subject «s» (без squash), `-stb` = squash + subject «b» (без тела) — буква после флага-со-значением
    флагом не является. Флаг со значением без приклеенного значения поглощает следующий argv-элемент, даже с `-`
    (pflag, как api_args): `--squash -t -b` — `-b` тут значение subject, тела нет; `-t -s` — squash нет. `--repo`/`-R`
    тоже со значением: буквы `agolubenk/tAIBE` после `-R` — не флаги. После `--` флагов нет."""
    body = squash_ = False
    hungry = False  # следующий argv-элемент — значение предыдущего флага (pflag), не флаг
    for x in args:
        if hungry:
            hungry = False
            continue
        if x == "--":
            break
        if x.startswith("--"):
            name, eq, val = x.partition("=")
            if name in PR_VALUED_LONG:
                hungry = not eq
                body = body or name in PR_BODY
            elif name == "--squash":
                squash_ = not eq or val in PR_BOOL_TRUE  # присваивание: последний --squash=… выигрывает
        elif x.startswith("-") and len(x) >= 2 and x[1].isalpha():
            letters = _short_parse(x[1:])
            for ch, val in letters:
                if ch in PR_SHORT_BODY:
                    body = True
                elif ch == "s":
                    squash_ = val is None or val in PR_BOOL_TRUE  # присваивание: последний -s=… выигрывает
            if letters and letters[-1][1] is None and letters[-1][0] in PR_SHORT_VALUE:
                hungry = True  # связка кончилась флагом-со-значением без значения — следующий элемент его значение
    return squash_ and not body


def classify_gh(a, cwd=".", written=(), depth=0, guess=False):
    """Защищённое действие gh. guess — имя команды не видно (`$X co 1`): слово, которого точно нет среди псевдонимов
    (gh_alias — False), — не gh, пропуск; псевдоним не узнать (None: конфиг не в простом виде, расширение) — отказ и
    здесь. Догадка учитывает из written только запись по пути конфига gh (GH_WRITTEN): `printf x > config.yml;
    $TOOL build` и `source common.sh; "$PY" x.py` в скриптах — обычное дело (так отказывал `pnpm dev`), а скрытое имя
    gh, конфиг в другой папке, подготовленный заранее, и псевдоним с именем аргумента разом — уже не забывчивость.
    Скобки shell (`gh pr {merge,} 1`) раскрыты до вызова."""
    args = a[1:]
    found = gh_words(args)
    words = [w for _, w in found]
    if words and words[0] not in GH_BUILTIN:  # `gh co 1` — псевдоним из config.yml: решаем по его раскрытию, как gh
        k = found[0][0]
        exp = gh_alias(words[0], set(written) & {GH_WRITTEN} if guess else written)
        if exp is None or exp is False:
            return None if guess and exp is False else GH_UNKNOWN
        tokens = None if depth > 2 else alias_tokens(exp, args[:k] + args[k + 1:])  # cobra отдаёт и то, что до имени
        return GH_UNKNOWN if tokens is None else classify_gh(["gh"] + tokens, cwd, written, depth + 1)
    if words[:2] == ["repo", "edit"] and any(re.match(r"--(visibility|accept-visibility-change-consequences)(=|$)", x)
                                             for x in args):
        return VISIBILITY
    if words[:2] == ["pr", "merge"]:
        tail = args[found[0][0] + 1:]  # от «pr», не от «merge»: cobra парсит и флаги до слова подкоманды
        # (`gh pr --body x merge 412 --squash` — тело задано; само слово «merge» — позиционный, парсер его минует)
        if any(re.search(rf"\$|{SUBST}", x) for x in tail):
            return UNSEEN_MERGE  # `--squash --body "$b"`: флаги не видны — тело могло собраться из коммитов (OPSP-17)
        return MERGE_UNSAFE if squash_blind(tail) else MERGE
    if words[:1] in (["pr"], ["workflow"], ["run"], ["alias"]) and re.search(rf"\$|{SUBST}", words[1] if words[1:] else ""):
        return GH_UNKNOWN  # `gh pr $X 1`: слово действия не видно — в группе, где есть merge, run, rerun, import
    if words[:2] in (["workflow", "run"], ["run", "rerun"]):
        return DEPLOY
    if words[:1] == ["api"]:  # флаги api — все аргументы, кроме самого слова, и те, что стоят до него
        k = found[0][0]
        return classify_gh_api(["gh", "api"] + args[:k] + args[k + 1:], cwd, written)
    if words[:2] == ["alias", "import"] or words[:2] == ["alias", "set"] and alias_risky(args[found[1][0] + 1:]):
        return MERGE  # псевдоним — обход по имени; `alias import` берёт их из файла или stdin
    return None


INTERP_SEP = r"[\"',\s\]\[]+"  # между словами команды в коде: кавычки, запятые, скобки списка, пробелы
# Глобальные опции git до подкоманды: `-c k=v`, `-C dir`, `--git-dir=…`, `--no-pager` — push за ними тоже push (SE-145)
# Ветки не пересекаются — общая не берёт опции со значением, иначе перебор растёт экспоненциально (38 × `-c` —
# 15 с при таймауте хука 10 с). Значение — литерал в кавычках или слово: `"Release Bot"`, `x.y=a,b`,
# `"/tmp/my repo"`; разделитель перед ним — закрывающая кавычка опции и пробелы, запятые, скобки.
GIT_VALUE_OPT = r"-[cC]|--(?:git-dir|work-tree|namespace|config-env|exec-path|super-prefix)"
GIT_VALUE = r"\"[^\"\n]*\"|'[^'\n]*'|[^\s\"',\[\]]+"
GIT_OPT = (rf"(?:{INTERP_SEP}(?:{GIT_VALUE_OPT})(?:[\"']?[,\s\[\]]+|=)(?:{GIT_VALUE})"
           rf"|{INTERP_SEP}(?!(?:{GIT_VALUE_OPT})(?![\w-]))--?[A-Za-z][\w-]*(?:=(?:{GIT_VALUE}))?)")
# `GIT` на APFS — тот же git. Цепочка опций — не длиннее GIT_OPTS_MAX: иначе текст из тысяч `git -c` разбирается
# с каждого `git` заново (10 000 повторов — 7,9 с). Цепочка длиннее — push (лишний отказ дешевле пропуска).
GIT_OPTS_MAX = 32
GIT_PUSH = re.compile(rf"\bgit{GIT_OPT}{{0,{GIT_OPTS_MAX}}}{INTERP_SEP}push\b|\bgit{GIT_OPT}{{{GIT_OPTS_MAX}}}", re.I)
# `git config alias.<имя> …` из кода (SE-146): значение с push или `!` — псевдоним-заготовка обхода, как у
# classify_git. Ключ и значение ищутся в окне после `config`: дальше по скрипту — уже другая команда.
GIT_CONFIG = re.compile(rf"\bgit{GIT_OPT}{{0,{GIT_OPTS_MAX}}}{INTERP_SEP}config\b", re.I)
GIT_ALIAS_KEY = re.compile(r"\balias\.[^\s\"',;)\]\[=]+", re.I)
GIT_ALIAS_VALUE = re.compile(r"[^\"'\n)\]\[;]+")


def interp_alias_config(blob):
    """Псевдоним git с push или `!` заводится из кода (`git config alias.*`, в том числе `--add`, `--replace-all`,
    `set`): как `config_bypass` для shell, это заготовка обхода — отказ."""
    if "alias." not in blob.lower():
        return None
    for m in GIT_CONFIG.finditer(blob):
        tail = blob[m.end():m.end() + 300]
        k = GIT_ALIAS_KEY.search(tail)
        if not k:
            continue
        rest = re.sub(rf"^{INTERP_SEP}+", "", tail[k.end():])
        if rest.startswith("!"):
            return MAIN_WRITE
        v = GIT_ALIAS_VALUE.match(rest)
        if v and re.search(r"\bpush\b", v.group(0), re.I):
            return MAIN_WRITE
    return None

# Код python/node: имя защищённой ветки в assert, тесте или списке констант — не цель push (SE-147). Целью считается
# имя в операторе push и в том, что связано с ним именами и настройками git (`branch = "main"`, `cmd.append("main")`).
CODE_LITERAL = re.compile(r"'''[\s\S]*?'''|\"\"\"[\s\S]*?\"\"\"|'(?:\\.|[^'\\\n])*'|\"(?:\\.|[^\"\\\n])*\"|`(?:\\.|[^`\\])*`")
CODE_ID = re.compile(r"[A-Za-z_]\w*")
CODE_SKIP = frozenset("""and as assert async await break class continue def del elif else except finally for from global if import
in is lambda nonlocal not or pass raise return try while with yield True False None self cls open print len str int list dict set
tuple subprocess os sys re json shutil pathlib Path run shell check_output Popen bash sh echo exit input range sorted enumerate map
format execute call""".split())
# Аргументы вызова (kwarg) после команды — не назначение push: `subprocess.run(["git", "push"], capture_output=True)`.
CODE_KWARG = re.compile(r",\s*(?:shell|cwd|capture_output|text|check|env|input|stdout|stderr|encoding|errors|timeout|"
                        r"universal_newlines|executable|close_fds)\s*=")
CODE_CONF = re.compile(r"\b(?:config|remote|refs?/|symbolic-ref|symref|mirror|environ|putenv|GIT_CONFIG\w*)\b|push", re.I)
# Интерпретатор или обёртка в тексте — какие бы ни были флаги: строку кода он получает из данных (K8, 67c2df832).
CODE_INTERP = re.compile(r"\b(?:sh|bash|zsh|dash|python3?|node|deno|php|perl|ruby|env|nice|xargs|timeit)\b"
                         r"|sys\.executable|process\.execPath")


def code_unescape(text):
    """Строковые escape-последовательности (`ma\\x69n`, `ma\\151n`, `\\uXXXX`) — git получит раскодированное имя."""
    return re.sub(r"\\x([0-9a-fA-F]{2})|\\([0-7]{1,3})|\\u([0-9a-fA-F]{4})",
                  lambda m: chr(int(m.group(1), 16) if m.group(1) else int(m.group(2), 8) if m.group(2)
                                else int(m.group(3), 16)), text)


def code_identifiers(text):
    """Имена кода в операторе: вне литералов и в выражениях `{…}` f-строк/шаблонов."""
    ids = set()
    for m in re.finditer(r"\{([^{}]*)\}", text):
        ids.update(CODE_ID.findall(m.group(1)))
    bare = CODE_LITERAL.sub(" ", text)
    ids.update(CODE_ID.findall(bare))
    return {i for i in ids if i not in CODE_SKIP}


def code_statements(text):
    """Операторы кода: перевод строки и `;` вне кавычек и скобок. Нужны, чтобы имя защищённой ветки из теста или
    списка констант не принималось за цель push (SE-147)."""
    out, start, i, n, depth = [], 0, 0, len(text), 0
    while i < n:
        m = CODE_LITERAL.match(text, i)
        if m:
            i = m.end()
            continue
        ch = text[i]
        if ch == "#":
            i = text.find("\n", i)
            i = n if i < 0 else i
            continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif depth == 0 and ch in "\n;":
            out.append(text[start:i])
            start = i + 1
        i += 1
    out.append(text[start:])
    return [s for s in out if s.strip()]


def code_push_targets(text, cwd):
    """`git push` в коде python/node пишет в защищённую ветку: имя — в назначении push или связано с ним именами и
    настройками git; `--all`/`--mirror`, маска `*`, пустая цель `:` и `HEAD` — тоже цель. Push без назначения —
    правило по всему тексту, как раньше (SE-147)."""
    stmts = code_statements(text)
    pushes = [(i, m) for i, s in enumerate(stmts) for m in GIT_PUSH.finditer(s)]
    if not pushes:
        return False
    if CODE_INTERP.search(text) and mentions_protected(text, cwd):
        return True
    names, refs, bare = set(), set(), False
    for i, m in pushes:
        s = stmts[i]
        if re.search(r"(?:[\"']-c[\"']|--config-env|(?:^|\s)-c\s)", s) and re.search(r"\binclude(?:if)?\.", s, re.I):
            return True  # конфиг git из include не проверить — цель push неизвестна (как classify_git, opaque)
        tail = CODE_KWARG.split(s[m.end():], 1)[0]
        toks = [t for t in re.findall(r"[^\s\"',\[\](){}]+", tail) if t and not t.startswith("-")]
        if len(toks) < 2:
            bare = True
            continue
        names |= code_identifiers(s)
        for t in toks[1:]:
            u = code_unescape(t)
            if mentions_protected(u, cwd) or "*" in t or t in (":", "+:") or t.split(":", 1)[-1] in ("HEAD", "@", ":"):
                return True
            refs.add(t)
            if t.startswith("$"):
                names |= set(CODE_ID.findall(t))  # `$B` — имя переменной окружения
    if bare and mentions_protected(text, cwd):
        return True
    seen = set()
    todo = set(names)
    while todo:
        name = todo.pop()
        if name in seen:
            continue
        seen.add(name)
        for j, s in enumerate(stmts):
            if not re.search(rf"(?<![\w]){re.escape(name)}(?![\w])", s):
                continue
            if mentions_protected(code_unescape(s), cwd):
                return True
            todo |= code_identifiers(s) - seen
            if re.match(rf"\s*(?:def|class)\s+{re.escape(name)}\b", s):
                ind = len(s) - len(s.lstrip())
                k = j + 1
                while k < len(stmts) and len(stmts[k]) - len(stmts[k].lstrip()) > ind:
                    if mentions_protected(code_unescape(stmts[k]), cwd):
                        return True
                    todo |= code_identifiers(stmts[k]) - seen
                    k += 1
    rx = re.compile("|".join(sorted(map(re.escape, refs), key=len, reverse=True))) if refs else None
    for s in stmts:
        if rx and rx.search(s) and CODE_CONF.search(s) and mentions_protected(code_unescape(s), cwd):
            return True
    return False


REPO_IN_CODE = re.compile(r"[\"'`/](?:repos/[^/\s\"'`]+/[^/\s\"'`]+|repositories/\d+)(?=[\"'`?#\s),;]|$)")
# Путь к части репозитория (`/git/refs/heads/……`, `/contents/…`, `/issues`): PATCH с ним — запись ресурса, а не смена
# видимости. В коде URL репозитория собирается отдельно, а суффикс идёт следом — `+ "/git/refs"` или f-строкой в том же
# выражении (SE-208). Между путём и суффиксом не должно быть конца аргумента или вызова (`,` и `)`): иначе `/issues` —
# уже другой запрос к репозиторию, и путь остаётся путём репозитория.
RESOURCE_PATH = re.compile(r"/\s*(?:git/[a-z]+|contents|issues|pulls|merges|dispatches|actions|branches|rulesets|labels|"
                           r"releases|tags|compare|commits|hooks|keys|topics|pages|collaborators|vulnerability-alerts)\b")
GAP_BREAK = re.compile(r"[,)]")


def repo_hits(blob):
    """Совпадения пути репозитория в коде, за которыми в том же выражении не идёт путь его ресурса (SE-208)."""
    hits = []
    for m in REPO_IN_CODE.finditer(blob):
        tail = blob[m.end():m.end() + 120]
        j = RESOURCE_PATH.search(tail)
        if j and not GAP_BREAK.search(tail[:j.start()]):
            continue
        hits.append(m)
    return hits


def code_visibility(blob, q):
    """Код меняет сам репозиторий (SE-91): путь `repos/<o>/<r>` или `repositories/<id>` и метод PATCH (единственный, что
    правит репозиторий: urllib `method='PATCH'`, fetch `method:'PATCH'`, requests.patch, http.client с хостом отдельно)
    или подмена метода заголовком — при упоминании api.github.com; `gh api` из кода — PATCH или поле visibility/private.
    Чтение (`urlopen(…)['private']`) проходит. Путь репозитория, продолженный путём ресурса (`+ "/git/refs/…"`), — запись
    этого ресурса, не видимость (SE-208)."""
    low = blob.lower()
    if not repo_hits(blob):
        return False
    write = re.search(r"\bpatch\b|x-http-method-override", low)
    if "api.github.com" in low and write:
        return True
    fields = re.search(rf"(?:^|{q})(?:-[fF]|--(?:raw-)?field|--input)(?:{q}|=)", blob)
    return bool(re.search(rf"\bgh{q}api\b", blob) and (write or fields and re.search(r"\b(visibility|private)\b", low)))


def classify_interp(a, cwd="."):
    """Защищённая команда, запущенная из python/node/… списком аргументов или строкой."""
    blob = " ".join(a[1:])
    q = INTERP_SEP
    if re.search(rf"\bgh{q}repo{q}edit\b", blob) and "visibility" in blob:
        return VISIBILITY
    if code_visibility(blob, q):
        return VISIBILITY
    # OPSP-17: «gh pr … merge» ищем линейным проходом по токенам, а не regex с повторением gap-элементов:
    # у элемента «флаг [значение]» значение опционально, и на неудачном совпадении бэктрекинг удваивался
    # на каждый элемент (линза «безопасность», прогон 4: 24 gap-токена ≈ 11 с чистого CPU, 28 — минуты,
    # ReDoS в синхронном PreToolUse), а кап повтора открывал обход «17+ флагов до merge» (прогон 3).
    # Проход O(n) без капа: между pr и merge — только флаги `--?[\w./@=-]+` и их значения `[\w./@=]+`
    # (значением не бывает следующий флаг и слово «merge» — оно терминатор), иначе «gh pr view 412 …
    # git merge» ложно совпало бы. Пустой кавыченный элемент — реальный argv-токен: в `-t ''` пустое —
    # значение subject; кавычки — разделители, поэтому для разбора argv на место ''/"" ставим непустой
    # не-флаг (проход видит разделитель, squash_blind — токен). Хвост обрезан по «])» — концу списка
    # аргументов вызова: без границы поздний «--body» в blob (print, комментарий) гасил отказ (прогон 2);
    # литеральный «])» в значении обрежет раньше, строчная форма без «])» не обрезается — OPSP-38.
    # Судится первое совпавшее вхождение pr…merge (как у прежнего re.search); второе — OPSP-38.
    m = False
    for primer in re.finditer(rf"\bgh{q}pr{q}", blob):
        seg = blob[primer.end():]
        cut = seg.find("])")
        if cut != -1:
            seg = seg[:cut]
        walk = re.split(q, seg)
        j = 0
        while j < len(walk) and re.fullmatch(r"--?[\w./@=-]+", walk[j]):
            j += 1
            if j < len(walk) and walk[j] != "merge" and re.fullmatch(r"[\w./@=]+", walk[j]):
                j += 1
        if j < len(walk) and walk[j] == "merge":
            m = True
            if squash_blind(re.split(q, re.sub(r"''|\"\"", "·", seg))):
                return MERGE_UNSAFE
            break
    if m:
        return MERGE
    if "mergePullRequest" in blob:
        return graphql_merge_verdict(blob)
    if re.search(r"/pulls/\d+/merge\b", blob):
        return text_rest_merge_verdict(blob)
    if re.search(rf"\bgh{q}(workflow{q}run|run{q}rerun)\b|/dispatches\b", blob):
        return DEPLOY
    if GIT_PUSH.search(blob) and (re.search(r"(?<![\w-])--(all|mirror)\b", blob) or
                                  code_push_targets(blob, cwd)):
        return MAIN_WRITE
    if interp_alias_config(blob):
        return MAIN_WRITE
    if interp_anchor(blob):
        return ANCHOR_WRITE
    return None


def api_path_hidden(a, low):
    """Запись к api.github.com, путь которой не тот, что в тексте: сегмент `.` или `..` в пути URL (клиент его уберёт)
    или `curl --request-target` (шлёт свой путь вместо пути из URL; `--request-` — и сокращение опции). Слою не нужно
    ни то ни другое, а путь репозитория так проходит мимо API_REPO (backend #276 B1, B2)."""
    if any(t.startswith("--request-") for t in a[1:]):
        return True
    return any(DOT_SEGMENT.search(m.group(1)) for m in API_URL_PATH.finditer(low))


def classify_http(a, cwd="."):
    blob = " ".join(a)
    low = blob.lower()
    if "api.github.com" not in low:  # curl сам приводит хост к нижнему регистру: `API.GITHUB.COM` — тот же
        return None
    if (re.search(API_REPO, low) or api_path_hidden(a, low)) and http_write(a):
        return VISIBILITY  # любой не-GET к самому репозиторию: тело может быть в файле или stdin, его не видно (SE-91)
    if re.search(r"\bupdateRepository\b", blob) and re.search(r"\bvisibility\b", blob):
        return VISIBILITY
    if "mergePullRequest" in blob:
        return graphql_merge_verdict(blob)
    if re.search(r"/pulls/\d+/merge\b", blob):
        if re.search(r"(?:^|\s)(?:-d|--data[\w-]*|--json|-F|--form(?:-string)?)(?:=|\s+)@|(?:^|\s)(?:-d|--data[\w-]*|--json|-F|--form(?:-string)?)@", blob):
            return UNSEEN_MERGE  # тело merge-запроса из файла/stdin — squash и commit_body не видны
        return text_rest_merge_verdict(blob)
    if re.search(r"/merges\b", blob):
        return MERGE
    if re.search(r"/dispatches\b|/rerun", blob):
        return DEPLOY
    if "/contents/" in blob:
        return MAIN_WRITE
    refs = re.findall(r"/git/refs/heads/([\w./-]+)|/branches/([^/\s\"']+)/protection", blob)
    if any(is_protected(head or branch, cwd) for head, branch in refs):
        return MAIN_WRITE
    return None


def hooks_off(a):
    """Дочерний `claude` без хуков проекта: disableAllHooks или --setting-sources без project."""
    blob = " ".join(a)
    if "disableAllHooks" in blob:
        return True
    m = re.search(r"--setting-sources[= ](\S+)", blob)
    return bool(m and "project" not in m.group(1))
