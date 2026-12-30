#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""swarm.py — рой (П9): рутинная выжимка уходит с Opus на бесплатную модель через llm-gateway. stdlib, python3 -I.

  python3 -I swarm.py ask "<задача>" файл1 [файл2 …]      файлы — с номерами строк
  some-cmd 2>&1 | python3 -I swarm.py ask "<задача>" -    stdin (лог, дифф)
    --model free        бесплатные провайдеры из окружения (IDEA-7), затем пул шлюза free (OpenRouter, Ollama)
    --level confidential  задача уровня confidential: по умолчанию локальная модель, облако — с --allow-cloud
    --allow-cloud       явное разрешение на облако для задачи уровня confidential
    --dry-run           показать, что уйдёт наружу после фильтра, без отправки
    --max-chars 60000   потолок контекста (голова + хвост)

Ответ — в stdout. В stderr — одна строка: модель, сколько символов ушло, что замаскировано, проверка ссылок file:line.
Вызовы строго по одному (замок): шлюз может уйти в локальную модель, а локальные — только последовательно.
"""
import argparse
import fcntl
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import egress  # noqa: E402
import providers  # noqa: E402

REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
GW_URL = os.environ.get("SWARM_GW_URL", "http://127.0.0.1:8789/v1/chat/completions")
TOKEN_FILE = os.environ.get("SWARM_GW_TOKEN_FILE", os.path.join(REPO, "infra/llm-gateway/.state/token"))
LOCK = os.path.join(HERE, "state", "swarm.lock")

SYSTEM = ("Ты — выжимщик для инженера. Отвечай кратко, по-русски, списком. Каждое утверждение — со ссылкой "
          "`путь:строка` на строку из входа (строки пронумерованы, путь — из заголовка блока «=== путь ===»). "
          "Нет данных во входе — так и скажи, не додумывай. Не пересказывай вход целиком.")

REF_RE = re.compile(r"`?([\w./-]*\.[A-Za-z]\w*|stdin):(\d+)(?:-\d+)?`?")  # расширение с буквы: не IP:порт


def numbered(name, text):
    lines = text.splitlines()
    w = len(str(len(lines)))
    return f"=== {name} ===\n" + "\n".join(f"{i:>{w}}| {s}" for i, s in enumerate(lines, 1))


def clip(text, limit):
    if len(text) <= limit:
        return text, False
    head = int(limit * 0.4)
    return text[:head] + f"\n… [вырезано {len(text) - limit} символов] …\n" + text[-(limit - head):], True


def collect(paths, stdin):
    """→ (блоки [(имя, текст, строк)], отказы [(путь, правило)])."""
    blocks, refused = [], []
    for p in paths:
        if p == "-":
            t = stdin.read()
            blocks.append(("stdin", t, len(t.splitlines())))
            continue
        rule = egress.denied(os.path.abspath(p))
        if rule:
            refused.append((p, rule))
            continue
        with open(p, encoding="utf-8", errors="replace") as f:
            t = f.read()
        rel = os.path.relpath(os.path.abspath(p), REPO)
        blocks.append((rel if not rel.startswith("..") else p, t, len(t.splitlines())))
    return blocks, refused


def check_refs(answer, blocks):
    """Ссылки `путь:строка` в ответе: сколько всего и сколько битых (нет такого входа или строки)."""
    sizes = {name: n for name, _, n in blocks}
    base = {os.path.basename(k): v for k, v in sizes.items()}
    total = bad = 0
    for path, line in REF_RE.findall(answer):
        total += 1
        n = sizes.get(path) or base.get(os.path.basename(path))
        if n is None or not 1 <= int(line) <= n:
            bad += 1
    return total, bad


def build(task, blocks, max_chars):
    body = "\n\n".join(numbered(name, t) for name, t, _ in blocks)
    body, cut = clip(body, max_chars)
    body, masks = egress.mask(body)
    task, tmask = egress.mask(task)
    for k, v in tmask.items():
        masks[k] = masks.get(k, 0) + v
    msgs = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": f"Задача: {task}\n\n{body}"}]
    return msgs, masks, cut


def effective_model(requested, level, allow_cloud):
    """Модель для задачи с уровнем: confidential без разрешения → только локальная (по умолчанию)."""
    if level != "confidential" or allow_cloud:
        return requested
    if requested == "local" or requested.startswith("local/"):
        return requested
    if requested == "free":
        return "local"
    raise ValueError(f"облачная модель «{requested}» для confidential — только с --allow-cloud")


def level_headers(level, allow_cloud):
    """Заголовки шлюза, чтобы уровень задачи соблюдался и на его стороне."""
    if level != "confidential":
        return {}
    return {"X-Task-Level": "confidential", **({"X-Allow-Cloud": "1"} if allow_cloud else {})}


def audit_headers(task, masks):
    """Заголовки журнала шлюза (IDEA-71): маскированная задача и факт маскирования, без ПДн.
    Значения заголовков — только latin-1, поэтому задача в percent-кодировке (шлюз её раскодирует)."""
    masked = " ".join(egress.mask(task)[0].split())[:120]
    return {"X-Task-Id": urllib.parse.quote(masked, safe=""), "X-Masked": "1" if masks else "0"}


def call(model, msgs, timeout, headers=None, audit=None):
    with open(TOKEN_FILE, encoding="utf-8") as f:
        token = f.read().strip()
    data = json.dumps({"model": model, "messages": msgs, "temperature": 0.1, "stream": False}).encode()
    req = urllib.request.Request(GW_URL, data=data, headers={
        "Content-Type": "application/json", "Authorization": f"Bearer {token}",
        **(headers or {}), **(audit or {})})
    os.makedirs(os.path.dirname(LOCK), exist_ok=True)
    with open(LOCK, "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)  # по одному: локальные модели не параллелим
        t0 = time.time()
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                out = json.load(r)
        except urllib.error.HTTPError as e:
            status, body = e.code, e.read().decode('utf-8', 'replace')[:300]
            e.close()  # HTTPError wraps a temp file: an unclosed error object leaks it
            raise RuntimeError(f"шлюз {status}: {body}") from None
    msg = (out.get("choices") or [{}])[0].get("message") or {}
    return strip_think(msg.get("content") or ""), out.get("model", model), time.time() - t0


def call_free(msgs, timeout, headers=None, audit=None):
    """Сначала настроенные бесплатные провайдеры (IDEA-7), затем пул шлюза free."""
    if headers and headers.get("X-Allow-Cloud") != "1":
        if audit is None:
            return call("free", msgs, timeout, headers=headers)
        return call("free", msgs, timeout, headers=headers, audit=audit)
    for p in providers.configured():
        try:
            text, model, sec = providers.call(p, msgs, timeout)
            clean = strip_think(text)
            if not clean.strip():
                continue
            return clean, f"{p['id']}:{model}", sec
        except Exception:  # noqa: BLE001 — провайдер недоступен: идём к следующему
            continue
    if audit is None:
        return call("free", msgs, timeout, headers=headers) if headers else call("free", msgs, timeout)
    return call("free", msgs, timeout, headers=headers, audit=audit)


THINK_RE = re.compile(r"(<think>|◁think▷).*?(</think>|◁/think▷)\s*", re.S)


def strip_think(text):
    """Рассуждения локальных моделей (<think>, ◁think▷) — не часть выжимки."""
    return THINK_RE.sub("", text).strip()


def swarm_on():
    """The product's switch `swarm` (tAI-Boards pipeline settings); errors → on. Dry runs never call a model."""
    try:
        sys.path.insert(0, os.path.join(HERE, "..", "..", ".claude", "scripts"))
        import pipeline_settings
        return pipeline_settings.enabled("swarm")
    except Exception:  # noqa: BLE001
        return True


def main():
    p = argparse.ArgumentParser(prog="swarm")
    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("ask")
    a.add_argument("task")
    a.add_argument("inputs", nargs="+")
    a.add_argument("--model", default="free")
    a.add_argument("--level", choices=("public", "confidential"), default="public")
    a.add_argument("--allow-cloud", action="store_true")
    a.add_argument("--max-chars", type=int, default=60000)
    a.add_argument("--timeout", type=int, default=300)
    a.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    blocks, refused = collect(args.inputs, sys.stdin)
    for path, rule in refused:
        print(f"рой: {path} не отправлен (правило {rule})", file=sys.stderr)
    if not blocks:
        print("рой: отправлять нечего", file=sys.stderr)
        return 2
    msgs, masks, cut = build(args.task, blocks, args.max_chars)
    sent = sum(len(m["content"]) for m in msgs)
    if args.dry_run:
        print(msgs[1]["content"])
        print(f"рой: dry-run, {sent} символов, маски {masks or '—'}{', обрезано' if cut else ''}", file=sys.stderr)
        return 0
    if not swarm_on():
        print("рой: выключен в настройках продукта (tAI-Boards → «Pipeline & evolution», swarm) — "
              "задачу делает сама сессия", file=sys.stderr)
        return 3
    try:
        model_in = effective_model(args.model, args.level, args.allow_cloud)
    except ValueError as e:
        print(f"рой: {e}", file=sys.stderr)
        return 2
    headers = level_headers(args.level, args.allow_cloud)
    # Журнал шлюза (IDEA-71): задача и факт маскирования — без значений ПДн.
    audit = audit_headers(args.task, masks)
    if model_in == "free":
        answer, model, sec = call_free(msgs, args.timeout, headers=headers, audit=audit)
    else:
        answer, model, sec = call(model_in, msgs, args.timeout, headers=headers, audit=audit)
    total, bad = check_refs(answer, blocks)
    print(answer, flush=True)
    print(f"рой: {model}, {sec:.0f} с, ушло {sent} символов, маски {masks or '—'}{', обрезано' if cut else ''}; "
          f"ссылок {total}, битых {bad}" + (" — ПРОВЕРЬ ВЫЖИМКУ" if bad or not total else ""), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
