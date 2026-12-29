"""Дифф PR → части и вызовы линз для glm_pr_review.py (вынесено из него: лимит длины файла, OPS-106)."""
from __future__ import annotations

import re
from dataclasses import dataclass, field

BODY_CHARS = 5000
# OPS-60: opencode держит в окне больший дифф, а вызовы идут по одному на весь Mac под общим замком. До этого порога
# линзу с делением не дробим; выше — прежние части. Замер OPS-53: 44,3 тыс. симв. — 374 с, ошибок шлюза нет.
OPENCODE_WHOLE_MAX = 60000

# ── дифф → части ─────────────────────────────────────────────────────────────
FILE_HEADER_RE = re.compile(r'^diff --git "?a/(.*?)"? "?b/(.*?)"?$', re.M)
HUNK_RE = re.compile(r"^@@ ", re.M)
GENERATED_RE = re.compile(r"(^|/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|"
                          r"Cargo\.lock)$|\.snap$|\.min\.(js|css)$|(^|/)dist/|(^|/)ruDefaultValuesFlat\.json$")
TESTS_RE = re.compile(r"(^|/)(__tests__|__mocks__|tests?|e2e)/|\.(spec|test)\.[cm]?[jt]sx?$|"
                      r"(^|/)(selftest[^/]*|test_[^/]+|[^/]+_test)\.py$")
UI_RE = re.compile(r"^apps/(frontend|landings|extension)/|\.(tsx|jsx|css|scss|less|html|vue|svg)$|(^|/)ui/")
GROUPS = ("core", "tests", "ui")     # документация — в «ядре»: она описывает поведение ядра


def file_group(path: str) -> str:
    if GENERATED_RE.search(path):
        return "generated"
    if TESTS_RE.search(path):
        return "tests"
    if UI_RE.search(path) and not path.endswith(".md"):
        return "ui"
    return "core"


def split_diff(diff: str) -> list[tuple[str, str]]:
    """Дифф `git diff`/`gh pr diff` → [(путь, кусок с заголовком)] в исходном порядке."""
    heads = list(FILE_HEADER_RE.finditer(diff))
    if not heads:
        return [("(дифф)", diff)] if diff.strip() else []
    return [(m.group(2), diff[m.start():(heads[i + 1].start() if i + 1 < len(heads) else len(diff))])
            for i, m in enumerate(heads)]


def _cut_lines(text: str, step: int) -> list[str]:
    out, cur = [], ""
    for line in text.splitlines(keepends=True):
        if cur and len(cur) + len(line) > step:
            out.append(cur)
            cur = ""
        cur += line
    return out + ([cur] if cur else [])


def _pieces(section: str, limit: int) -> list[str]:
    """Кусок файла больше лимита — по ханкам (заголовок файла повторяется), гигантский ханк — по строкам."""
    hunks = [m.start() for m in HUNK_RE.finditer(section)]
    if len(section) <= limit or not hunks:
        return [section] if len(section) <= limit else _cut_lines(section, limit)
    head, out = section[:hunks[0]], []
    cur, step = head, max(limit - len(head), 1000)
    bounds = hunks + [len(section)]
    for a, b in zip(bounds, bounds[1:]):
        hunk = section[a:b]
        if len(head) + len(hunk) > limit:
            if cur != head:
                out.append(cur)
                cur = head
            out.extend(head + piece for piece in _cut_lines(hunk, step))
            continue
        if len(cur) + len(hunk) > limit:
            out.append(cur)
            cur = head
        cur += hunk
    return out + ([cur] if cur != head else [])


@dataclass
class Part:
    group: str
    files: list = field(default_factory=list)
    text: str = ""
    label: str = ""


def plan_parts(diff: str, limit: int) -> tuple[list[Part], list[str]]:
    """Части для линзы с делением: группы по порядку GROUPS, внутри — файлы подряд до `limit` символов.
    Возвращает (части, пропущенные сгенерированные файлы)."""
    by_group: dict = {g: [] for g in GROUPS}
    skipped = []
    for path, section in split_diff(diff):
        group = file_group(path)
        if group == "generated":
            skipped.append(path)
        else:
            by_group[group].append((path, section))
    parts: list[Part] = []
    for group in GROUPS:
        cur = Part(group)
        for path, section in by_group[group]:
            for piece in _pieces(section, limit):
                if cur.text and len(cur.text) + len(piece) > limit:
                    parts.append(cur)
                    cur = Part(group)
                cur.text += piece
                if path not in cur.files:
                    cur.files.append(path)
        if cur.text:
            parts.append(cur)
    total = {g: sum(1 for p in parts if p.group == g) for g in GROUPS}
    seen: dict = {}
    for p in parts:
        seen[p.group] = seen.get(p.group, 0) + 1
        p.label = f"{p.group} {seen[p.group]}/{total[p.group]}"
    return parts, skipped


@dataclass
class Call:
    lens: str
    focus: str
    part: Part | None = None        # None — весь дифф без сгенерированного


def normalize_lenses(raw: dict) -> dict:
    out = {}
    for name, spec in raw.items():
        if isinstance(spec, str):
            out[name] = {"focus": spec, "split": False, "skip": []}
        elif isinstance(spec, dict) and isinstance(spec.get("focus", ""), str) and set(spec.get("skip") or []) <= set(GROUPS):
            out[name] = {"focus": spec.get("focus", ""), "split": bool(spec.get("split")), "skip": list(spec.get("skip") or [])}
        else:
            raise ValueError(f"линза «{name}»: ожидается строка или {{\"focus\": …, \"split\": …, \"skip\": {list(GROUPS)}}}")
    if not out:
        raise ValueError("ни одной линзы")
    return out


def plan_calls(lenses: dict, diff: str, chunk_chars: int, backend: str = "glm") -> tuple[list[Call], list[str], str]:
    """(вызовы, пропущенные сгенерированные файлы, дифф без них — для линз без деления)."""
    parts, skipped = plan_parts(diff, chunk_chars)
    whole = "".join(section for path, section in split_diff(diff) if file_group(path) != "generated")
    # У opencode до порога весь дифф — одним вызовом: деление умножает вызовы под общим машинным замком (OPS-60).
    split_allowed = not (backend == "opencode" and len(diff) <= OPENCODE_WHOLE_MAX)
    calls: list[Call] = []
    for name, spec in normalize_lenses(lenses).items():
        mine = [p for p in parts if p.group not in spec["skip"]] or parts  # всё пропущено — линза видит всё
        if spec["split"] and split_allowed and len(parts) > 1:
            calls.extend(Call(name, spec["focus"], p) for p in mine)
        else:
            calls.append(Call(name, spec["focus"]))
    return calls, skipped, whole


def build_prompt(call: Call, body: str, whole: str, skipped: list, all_files: list) -> str:
    head = f"Линза: {call.lens}. Фокус: {call.focus}."
    if call.part is not None:
        others = [f for f in all_files if f not in call.part.files and f not in skipped]
        head += (f"\n\nЧасть {call.part.label} диффа, файлы: {', '.join(call.part.files)}. Остальные файлы PR — в других "
                 f"частях" + (f" ({', '.join(others[:40])}{' …' if len(others) > 40 else ''})" if others else "") + ".")
    if skipped:
        head += f"\nНе показаны (сгенерированные): {', '.join(skipped[:20])}."
    diff = call.part.text if call.part is not None else whole
    return f"{head}\n\nОписание PR:\n{body[:BODY_CHARS]}\n\nДифф:\n{diff}"
