#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Находки CI и ревью → карточки «Ошибки» на досках (TB-170, S23-4, R-073). Запуск на Mac: раннеры GitHub досок не
видят (N-008).

Источники: отчёт react-doctor (`--react-doctor FILE` или `--run ID` — артефакт `react-doctor` прогона CI через
`gh run download`) и вывод цепочки ревью (`--review FILE`, `infra/ai-council/glm_pr_review.py`). Отпечаток находки —
sha256 от инструмента, правила, пути и строки кода без лишних пробелов: сдвиг строки отпечаток не меняет.

Базовая линия (`infra/checks/findings-baseline.json`) — долг на день включения: её находки карточками не становятся.
`--write-baseline` принимает сегодняшний список инструментов этого прогона; `--prune` убирает из файла исправленные
находки инструментов этого прогона, так что вернувшаяся находка идёт как новая. Без файла базовой линии отчёт на доски
не идёт: первый прогон иначе завёл бы сотни карточек.

Каждая новая находка — один вызов `POST /api/forest/{ws}/findings`: сервер под блокировкой отпечатка комментирует
открытую карточку (раз на прогон) или заводит новую, а регрессию связывает с закрытой. Ответ — `action`
`created|commented|unchanged` (контракт: `boards/packages/mcp/src/tools/forest/card-tools.ts`). Ключ —
`T_BOARDS_API_KEY` из `infra/scripts/dev-ai/mcp-secret.sh` (Keychain); он идёт заголовком из памяти, не в argv.

Находка без читаемой строки кода (файла нет в `--root`, строки за EOF, у ревью нет `where`) не отправляется:
отпечаток по тексту модели нестабилен и заводил бы дубль-карточку на каждый прогон — пропуск пишется в stderr.
Если место в отчёте есть, а строка не читается, `--root` скорее всего не тот checkout: `--prune` и `--write-baseline`
тогда не меняют файл (код 2), иначе непрочитанное сошло бы за исправленное. Находка без пути или номера строки им не
мешает: отпечатка у неё не бывает, в базовой линии её нет. `--root` должен стоять на коммите отчёта: на другом коммите
строка читается, но может быть уже другой, и инструмент этого не заметит.

Отправка требует ссылки на прогон: сервер различает прогоны по `runUrl`, и находка без него получает
дедуп-комментарий лишь один раз, а дальше молча приходит `unchanged`. Ссылку даёт `--run-url`, `--run ID` с
`--repo` или `_meta` отчёта ревью; без неё новых находок не отправить (код 2).

Коды выхода: 0 — успех или нечего слать; 1 — есть обрывы отправки; 2 — ошибка настройки (нет базовой линии,
нет `--project`, нет адреса досок, не читается вход или `gh`,
`--prune`/`--write-baseline` при непрочитанном коде, отчёт, у которого не прочиталось ни одно место,
отправка находки без ссылки на прогон); 3 — новых больше `--max` (скорее сломан отпечаток).
`--prune` и `--write-baseline` меняют файл базовой линии только в реальном прогоне: с `--dry-run` и при отказе
по `--max` файл не трогается. Чистка `--prune` не зависит от отправки: она сохраняется, даже если отправка
остановилась на ошибке настройки (например, нет ссылки на прогон).
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASELINE = ROOT / "infra/checks/findings-baseline.json"
SHARED = ROOT / "instances/_shared.json"
BOARDS = "boards/"                # react-doctor в CI идёт из boards/: пути отчёта — от неё
SECRET_CMD = ROOT / "infra/scripts/dev-ai/mcp-secret.sh"
MAX_NEW = 20                      # новых карточек за прогон; больше — отказ без --max: скорее сломан отпечаток
TIMEOUT = 20
RUN_URL_HINT = ("нужен --run-url: без ссылки на прогон сервер не отличит повтор находки от нового прогона и после "
                "одного комментария молча отвечает unchanged — задайте --run-url, --run с --repo или проверьте "
                "_meta отчёта ревью (repo и pr)")
SEVERITY = {"critical": "high", "major": "medium", "minor": "low", "error": "medium", "warn": "low",
            "warning": "low"}
FP_RE = re.compile(r"^[0-9a-f]{64}$")


def norm(text):
    return " ".join(str(text or "").split())


def u16_trunc(text, limit):
    """Строка не длиннее limit UTF-16 юнитов — сервер (Zod text) меряет их, а не кодовые точки Python;
    срез [:limit] пропускал бы эмодзи длиной 2 юнита и ловил бы 400 на каждый прогон."""
    out, units = [], 0
    for ch in str(text):
        width = 2 if ord(ch) > 0xFFFF else 1
        if units + width > limit:
            break
        out.append(ch)
        units += width
    return "".join(out)


def die(message, code=2):
    print(message, file=sys.stderr)
    raise SystemExit(code)


def source_line(root, path, line):
    """Строка line файла path без лишних пробелов; "" — файла или строки нет."""
    try:
        target = (root / path).resolve()
        if root.resolve() not in target.parents or not isinstance(line, int) or line < 1:
            return ""
        with open(target, encoding="utf-8", errors="replace") as f:
            for number, text in enumerate(f, 1):
                if number == line:
                    return norm(text)
    except OSError:
        pass
    return ""


def fingerprint(tool, rule, path, fragment):
    return hashlib.sha256("\0".join([tool, rule, path, norm(fragment)]).encode("utf-8")).hexdigest()


def finding(root, tool, rule, path, line, message, severity, run_url, title, unread=None):
    """Находка для досок или None. Место в отчёте есть, а строка не читается — место дописывается в unread."""
    fragment = source_line(root, path, line)
    if not fragment:
        if path and line and unread is not None:
            unread.append(f"{path}:{line}")
        print(f"пропуск {tool}/{rule} {path}:{line}: строка кода не читается — отпечаток по тексту модели "
              "нестабилен и заводил бы дубль-карточку на каждый прогон", file=sys.stderr)
        return None
    where = f"{path}:{line}" if path and line else path
    return {"tool": tool, "rule": rule, "path": path, "where": where,
            "fingerprint": fingerprint(tool, rule, path, fragment), "title": u16_trunc(title, 200),
            "description": u16_trunc(norm(message), 4000),
            "severity": SEVERITY.get(str(severity).lower(), "medium"), "runUrl": run_url}


def from_react_doctor(report, root, run_url=None, unread=None):
    """Пути отчёта — от boards/ (рабочая папка boards-ci.yml), у находки — от корня репозитория, как у ревью: путь
    входит в отпечаток и виден на карточке."""
    out = []
    for item in report.get("findings") or []:
        rule, path = str(item.get("rule") or "?"), str(item.get("file") or "")
        if path and not path.startswith(BOARDS):
            path = BOARDS + path
        line = item.get("line") if isinstance(item.get("line"), int) else None
        card = finding(root, "react-doctor", rule, path, line, item.get("message"), item.get("severity"),
                       run_url, f"react-doctor: {rule} — {path}", unread)
        if card:
            out.append(card)
    return out


def split_where(where):
    path, _, rest = str(where or "").partition(":")
    digits = re.match(r"\d+", rest)
    return path.strip(), int(digits.group()) if digits else None


def from_review(report, root, run_url=None, unread=None):
    meta = report.get("_meta") or {}
    if not run_url and meta.get("repo") and meta.get("pr"):
        run_url = f"https://github.com/{meta['repo']}/pull/{meta['pr']}"
    out = []
    for lens, result in report.items():
        if lens == "_meta" or not isinstance(result, dict):
            continue
        for item in result.get("findings") or []:
            path, line = split_where(item.get("where"))
            scenario = norm(item.get("scenario"))
            text = "\n".join(filter(None, [scenario, norm(item.get("fix"))]))
            card = finding(root, "review-chain", lens, path, line, text if path else scenario,
                           item.get("severity"), run_url, f"Ревью ({lens}): {scenario[:140]}", unread)
            if card:
                out.append(card)
    return out


def download_run(run_id, repo):
    """Артефакт react-doctor прогона CI → разобранный JSON (папка — своя, временная)."""
    with tempfile.TemporaryDirectory(prefix="react-doctor-") as tmp:
        cmd = ["gh", "run", "download", str(run_id), "-n", "react-doctor", "-D", tmp]
        if repo:
            cmd += ["-R", repo]
        try:
            subprocess.run(cmd, check=True, capture_output=True, timeout=120)
        except subprocess.CalledProcessError as error:
            detail = (error.stderr or b"").decode("utf-8", "replace").strip()
            die(f"gh run download {run_id} не удался (rc {error.returncode}): {detail or 'без описания'}")
        with open(Path(tmp) / "react-doctor.json", encoding="utf-8") as f:
            return json.load(f)


def load_baseline(path):
    if not path.exists():
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    prints = data.get("fingerprints") or {}
    if not all(FP_RE.match(k) for k in prints):
        raise ValueError(f"{path}: отпечаток не sha256")
    return prints


def save_baseline(path, prints):
    body = {"version": 1, "note": "TB-170: находки на день включения; карточками не становятся. "
                                  "Только сокращается (--prune); --write-baseline — решение с ревью.",
            "fingerprints": dict(sorted(prints.items()))}
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(body, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)  # атомарно: обрыв записи не оставляет полуфайл вместо базовой линии


def write_baseline(prints, findings, tools=None):
    """Базовая линия инструментов этого прогона заменяется сегодняшним списком; другие инструменты не трогаются."""
    tools = {f["tool"] for f in findings} if tools is None else tools
    kept = {k: v for k, v in (prints or {}).items() if v.split(" ", 1)[0] not in tools}
    kept.update({f["fingerprint"]: f"{f['tool']} {f['rule']} {f['path']}" for f in findings})
    return kept


def tools_of(args, findings):
    """Инструменты этого прогона: по находкам и по флагам — пустой отчёт тоже чистит свою часть baseline."""
    tools = {f["tool"] for f in findings}
    if args.react_doctor or args.run:
        tools.add("react-doctor")
    if args.review:
        tools.add("review-chain")
    return tools


def prune(prints, findings, tools=None):
    """Убрать исправленные: отпечатки инструментов этого прогона, которых в прогоне нет."""
    tools = {f["tool"] for f in findings} if tools is None else tools
    seen = {f["fingerprint"] for f in findings}
    return {k: v for k, v in prints.items() if v.split(" ", 1)[0] not in tools or k in seen}


def new_findings(findings, prints):
    out, seen = [], set(prints)
    for f in findings:
        if f["fingerprint"] not in seen:
            seen.add(f["fingerprint"])
            out.append(f)
    return out


def body_of(f, project):
    body = {"projectId": project, "fingerprint": f["fingerprint"], "source": f["tool"], "title": f["title"],
            "description": f["description"], "severity": f["severity"]}
    if f["where"]:
        body["files"] = [u16_trunc(f["where"], 500)]
    if f["runUrl"]:
        body["runUrl"] = f["runUrl"]
    return body


def read_key(name):
    out = subprocess.run(["bash", str(SECRET_CMD), name], capture_output=True, text=True, timeout=20)
    key = out.stdout.strip() if out.returncode == 0 else ""
    if not re.match(r"^[\x21-\x7e]{8,512}$", key):
        raise SystemExit(f"ключ {name} не найден (mcp-secret.sh)")
    return key


def make_post(url, workspace, key):
    endpoint = f"{url.rstrip('/')}/api/forest/{workspace}/findings"

    def post(body):
        request = urllib.request.Request(endpoint, data=json.dumps(body).encode("utf-8"), method="POST",
                                         headers={"content-type": "application/json", "x-api-key": key})
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                return response.status, json.loads(response.read() or b"null")
        except urllib.error.HTTPError as error:
            error.close()  # HTTPError wraps a temp file: an unclosed error object leaks it
            return error.code, None
        except (urllib.error.URLError, TimeoutError, ValueError):
            return 0, None

    return post


def report(findings, project, post):
    """Счётчик ответов сервера. failed — только обрывы (не 200/не распарсилось); action при 200 берётся
    своим именем: контракт — created|commented|unchanged, неизвестное имя видно в сводке, а не тонет в failed."""
    counts = {"created": 0, "commented": 0, "unchanged": 0, "failed": 0}
    for f in findings:
        status, data = post(body_of(f, project))
        if status == 200:
            action = (data or {}).get("action") or "unknown"
            counts[action] = counts.get(action, 0) + 1
        else:
            counts["failed"] += 1
    return counts


def collect(args, root):
    """(находки, места с непрочитанной строкой кода) всех отчётов прогона. Отчёт, у которого места есть, а не
    прочиталось ни одно, — ошибка настройки (ValueError, код 2): иначе «findings: 0» выглядит как «ошибок нет»."""
    findings, unread = [], []

    def add(name, parse, report, run_url):
        lost = []
        got = parse(report, root, run_url, lost)
        if lost and not got:
            raise ValueError(f"{name}: код не читается ни у одной находки ({len(lost)}: {', '.join(lost[:3])}) — "
                             f"проверьте --root {root}")
        findings.extend(got)
        unread.extend(lost)

    for path in args.react_doctor:
        add(path, from_react_doctor, json.loads(Path(path).read_text(encoding="utf-8")), args.run_url)
    if args.run:
        run_url = args.run_url or (f"https://github.com/{args.repo}/actions/runs/{args.run}" if args.repo else None)
        add(f"прогон {args.run}", from_react_doctor, download_run(args.run, args.repo), run_url)
    for path in args.review:
        add(path, from_review, json.loads(Path(path).read_text(encoding="utf-8")), args.run_url)
    return findings, unread


def main(argv=None, post_factory=None):
    p = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    p.add_argument("--react-doctor", action="append", default=[], help="react-doctor.json")
    p.add_argument("--run", help="id прогона CI с артефактом react-doctor")
    p.add_argument("--repo", help="owner/name для gh и ссылки на прогон")
    p.add_argument("--review", action="append", default=[], help="вывод glm_pr_review.py")
    p.add_argument("--run-url", help="ссылка на прогон для карточек и комментариев (обязательна для отправки, "
                                     "если ссылку не дают --run с --repo или _meta ревью)")
    p.add_argument("--root", default=str(ROOT), help="checkout кода находок")
    p.add_argument("--baseline", default=str(BASELINE))
    p.add_argument("--write-baseline", action="store_true")
    p.add_argument("--prune", action="store_true")
    p.add_argument("--project", help="id проекта досок для новых карточек")
    p.add_argument("--workspace", help="пространство досок (по умолчанию instances/_shared.json)")
    p.add_argument("--key-name", default="T_BOARDS_API_KEY")
    p.add_argument("--max", type=int, default=MAX_NEW, help="предел новых карточек за прогон")
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args(argv)

    sending = not (args.dry_run or args.write_baseline or args.prune)
    if sending and (args.react_doctor or args.run) and not (
            args.run_url or (args.run and args.repo) or args.review):
        print(RUN_URL_HINT, file=sys.stderr)  # отвергнуть до чтения отчётов и скачивания артефакта
        return 2
    root, baseline = Path(args.root), Path(args.baseline)
    try:
        findings, unread = collect(args, root)
        prints = load_baseline(baseline)
    except SystemExit:
        raise
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"ошибка настройки: {error}", file=sys.stderr)
        return 2
    if unread and (args.prune or args.write_baseline):
        print(f"базовая линия не тронута: код не читается у {len(unread)} находок ({', '.join(unread[:3])}) — "
              f"проверьте, что --root {root} стоит на коммите отчёта", file=sys.stderr)
        return 2
    if not findings and not args.prune and not args.write_baseline:
        print(json.dumps({"findings": 0}))
        return 0
    if args.write_baseline:
        prints = write_baseline(prints, findings, tools_of(args, findings))
        if not args.dry_run:
            save_baseline(baseline, prints)
        print(json.dumps({"findings": len(findings), "baseline": len(prints)}))
        return 0
    if prints is None:
        print(f"нет базовой линии {baseline}: сначала --write-baseline (решение с ревью)", file=sys.stderr)
        return 2
    if args.prune:
        before = len(prints)
        prints = prune(prints, findings, tools_of(args, findings))
    else:
        before = 0
    fresh = new_findings(findings, prints)
    summary = {"findings": len(findings), "new": len(fresh)}
    if args.prune:
        summary["pruned"] = before - len(prints)
    if fresh and len(fresh) > args.max:
        print(json.dumps({**summary, "refused": f"новых больше --max {args.max}"}, ensure_ascii=False))
        return 3
    if args.dry_run or not fresh:
        if args.prune and not args.dry_run:
            save_baseline(baseline, prints)
        print(json.dumps({**summary, "titles": [f["title"] for f in fresh]}, ensure_ascii=False))
        return 0
    if args.prune:  # чистка не зависит от отправки: обрыв настройки отправки её не отменяет
        save_baseline(baseline, prints)
    if not args.project:
        print("нужен --project", file=sys.stderr)
        return 2
    if any(not f["runUrl"] for f in fresh):
        print(RUN_URL_HINT, file=sys.stderr)
        return 2
    try:
        shared = json.loads(SHARED.read_text(encoding="utf-8")).get("boards") or {}
    except (OSError, ValueError) as error:
        print(f"ошибка настройки: {SHARED}: {error}", file=sys.stderr)
        return 2
    url = os.environ.get("T_BOARDS_URL") or shared.get("url") or ""
    workspace = args.workspace or shared.get("workspace") or ""
    if not (url.startswith("https://") or url.startswith("http://127.0.0.1:")) or not workspace:
        print("нужны https-адрес досок и пространство", file=sys.stderr)
        return 2
    post = (post_factory or (lambda: make_post(url, workspace, read_key(args.key_name))))()
    counts = report(fresh, args.project, post)
    print(json.dumps({**summary, **counts}))
    return 1 if counts["failed"] else 0


if __name__ == "__main__":
    sys.exit(main())
