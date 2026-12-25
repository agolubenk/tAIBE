#!/usr/bin/env python3
"""SE-104: трассовая проверка записанных транскриптов — ожидаемые, запрещённые и допустимые лишние вызовы.

Принцип — agno `ReliabilityEval` (Apache-2.0, `eval/reliability.py:80`); код не копируется: разбор JSONL-транскриптов
Claude Code на stdlib, ноль вызовов модели. Случаи — из набора SE-48 (10–20 случаев с разметкой владельца): строка JSONL
    {"id": "…", "expect": ["Read"], "forbid": ["Bash"], "extra_ok": ["ToolSearch"]}
expect — инструменты, которые обязаны быть в трассе; forbid — которых быть не должно; extra_ok — допустимые лишние
(остальные вызовы — нарушение «лишний вызов»). Итог: доля прогонов, нарушивших трассу; её читает фитнес `ab.py`.

    python3 -I eval/tools/trace_check.py cases.jsonl transcript.jsonl [transcript.jsonl …]  # JSON итога

Только stdlib.
"""
import json
import sys


def tool_calls(path):
    """Имена инструментов вызовов tool_use ассистента в транскрипте (JSONL Claude Code), по порядку."""
    names = []
    with open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if not isinstance(o, dict) or o.get("type") != "assistant":
                continue
            m = o.get("message") if isinstance(o.get("message"), dict) else {}
            for b in m.get("content") or []:
                if isinstance(b, dict) and b.get("type") == "tool_use":
                    names.append(str(b.get("name") or "?"))
    return names


def check_case(calls, case):
    """Нарушения трассы для одного случая: чего не хватает, что запрещено, что лишнее."""
    expect = [str(x) for x in case.get("expect") or []]
    forbid = [str(x) for x in case.get("forbid") or []]
    extra_ok = [str(x) for x in case.get("extra_ok") or []]
    missing = [n for n in expect if n not in calls]
    forbidden = [n for n in calls if n in forbid]
    extra = [n for n in calls if n not in expect and n not in forbid and n not in extra_ok]
    return {"id": str(case.get("id") or ""), "ok": not (missing or forbidden or extra),
            "missing": missing, "forbidden": forbidden, "extra": extra}


def load_cases(path):
    out = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                out.append(json.loads(line))
    return out


def evaluate(cases, transcripts):
    """{(case_id, transcript): результат}; runs — число прогонов, violations — сколько нарушили трассу."""
    runs, bad = [], 0
    for path in transcripts:
        calls = tool_calls(path)
        for case in cases:
            r = check_case(calls, case)
            r["transcript"] = str(path)
            runs.append(r)
            bad += 0 if r["ok"] else 1
    return {"runs": len(runs), "violations": bad, "violation_share": round(bad / len(runs), 4) if runs else 0.0,
            "cases": runs}


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    if len(args) < 2:
        print(__doc__.split("\n\n")[-2], file=sys.stderr)
        return 2
    print(json.dumps(evaluate(load_cases(args[0]), args[1:]), ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
