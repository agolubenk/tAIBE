"""TB-23 S23-4 (TB-170): findings of CI and review -> cards «Ошибки» (R-073), the pure part on the Mac.

Contract for leaf L1 (`docs/specs/local-leaves.md`, v0.6). Tests: `eval/tools/test_findings_core.py`. Spec:
`docs/specs/phase-c-stage2.md` §3 S23-4. No file, no network: `findings_to_cards.py` (Claude) reads the CI artifacts,
calls the API «находка» and writes the baseline file; this module decides what to send.

A finding is a dict with the keys of FIELDS: tool, rule, path, message, fragment (str) and line (int >= 0; 0 = no
line). The fingerprint is sha256 of the tool, the rule, the path and the normalized fragment: not the line, not the
message. The baseline is the findings that were in the code when the tool was switched on; they do not become cards.
A baseline finding that is not in the code now (its tool ran over all files) is removed: its return is a new card.
"""
import hashlib
import json

FIELDS = ("tool", "rule", "path", "line", "message", "fragment")
BASELINE_VERSION = 1
TITLE_MAX = 120
FRAGMENT_MAX = 400


def normalize(fragment):
    """The fragment with each run of whitespace changed to one space, and no space at the start and the end:
    " ".join(fragment.split())."""
    return " ".join(fragment.split())


def fingerprint(finding):
    """sha256 of f"{tool}\0{rule}\0{path}\0{normalize(fragment)}" (utf-8), all 64 hex chars."""
    text = f"{finding['tool']}\0{finding['rule']}\0{finding['path']}\0{normalize(finding['fragment'])}"
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def check(finding):
    """The reason why `finding` is not a valid finding, or "" if it is valid. The first failed test gives the reason:

    1. Not a dict -> "not a dict".
    2. For each key of FIELDS, in that order, a missing key -> f"no {key}".
    3. tool, rule, path: not a str, or "" after strip() -> f"bad {key}".
    4. message, fragment: not a str -> f"bad {key}".
    5. line: not an int, a bool, or < 0 -> "bad line".
    """
    if not isinstance(finding, dict):
        return "not a dict"
    for key in FIELDS:
        if key not in finding:
            return f"no {key}"
    for key in ("tool", "rule", "path"):
        if not isinstance(finding[key], str) or finding[key].strip() == "":
            return f"bad {key}"
    for key in ("message", "fragment"):
        if not isinstance(finding[key], str):
            return f"bad {key}"
    line = finding["line"]
    if not isinstance(line, int) or isinstance(line, bool) or line < 0:
        return "bad line"
    return ""


def load_baseline(text):
    """The baseline from the text of the baseline file: a dict {fingerprint: {"tool": ..., "rule": ..., "path": ...}}.

    The text must be a JSON object with "version" == BASELINE_VERSION and "fingerprints" that is a dict whose values
    are dicts with a str "tool". Otherwise raise ValueError("bad baseline"): a broken baseline must stop the run, not
    turn ~300 old findings into cards. A JSON error also gives ValueError("bad baseline").
    """
    try:
        data = json.loads(text)
    except ValueError:
        raise ValueError("bad baseline") from None
    if not isinstance(data, dict) or data.get("version") != BASELINE_VERSION:
        raise ValueError("bad baseline") from None
    fingerprints = data.get("fingerprints")
    if not isinstance(fingerprints, dict):
        raise ValueError("bad baseline") from None
    for entry in fingerprints.values():
        if not isinstance(entry, dict) or not isinstance(entry.get("tool"), str):
            raise ValueError("bad baseline") from None
    return fingerprints


def dump_baseline(baseline):
    """The text of the baseline file: json.dumps({"version": BASELINE_VERSION, "fingerprints": {fp: baseline[fp] for
    fp in sorted(baseline)}}, indent=1, ensure_ascii=False) + "\\n"."""
    return json.dumps({"version": BASELINE_VERSION, "fingerprints": {fp: baseline[fp] for fp in sorted(baseline)}},
                      indent=1, ensure_ascii=False) + "\n"


def entry(finding):
    """The baseline value of a finding: {"tool": finding["tool"], "rule": finding["rule"], "path": finding["path"]}."""
    return {"tool": finding["tool"], "rule": finding["rule"], "path": finding["path"]}


def title(finding):
    """The card title: t = f"{tool}/{rule}: {path}". If len(t) > TITLE_MAX: t[:TITLE_MAX - 1] + "…"."""
    t = f"{finding['tool']}/{finding['rule']}: {finding['path']}"
    return t[:TITLE_MAX - 1] + "…" if len(t) > TITLE_MAX else t


def description(finding, fp):
    """The card text (Russian: the owner reads it), lines joined with "\\n":

    1. f"Находка инструмента `{tool}`, правило `{rule}`."
    2. f"Файл: `{path}:{line}`" if line > 0, else f"Файл: `{path}`"
    3. ""
    4. message
    5. ""
    6. "```"
    7. frag = normalize(fragment); if len(frag) > FRAGMENT_MAX: frag[:FRAGMENT_MAX - 1] + "…"
    8. "```"
    9. ""
    10. f"Отпечаток: `{fp}`. Источник: {tool} — выборка агентов-улучшателей эту карточку не берёт (N-005)."
    """
    tool = finding["tool"]
    rule = finding["rule"]
    path = finding["path"]
    line = finding["line"]
    message = finding["message"]
    fragment = finding["fragment"]
    lines = [
        f"Находка инструмента `{tool}`, правило `{rule}`.",
        f"Файл: `{path}:{line}`" if line > 0 else f"Файл: `{path}`",
        "",
        message,
        "",
        "```",
    ]
    frag = normalize(fragment)
    lines.append(frag[:FRAGMENT_MAX - 1] + "…" if len(frag) > FRAGMENT_MAX else frag)
    lines += ["```", "", f"Отпечаток: `{fp}`. Источник: {tool} — выборка агентов-улучшателей эту карточку не берёт (N-005)."]
    return "\n".join(lines)


def payload(finding, fp):
    """The body of one API call «находка»: {"fingerprint": fp, "kind": "bug", "source": tool, "title":
    title(finding), "description": description(finding, fp)}."""
    return {"fingerprint": fp, "kind": "bug", "source": finding["tool"], "title": title(finding),
            "description": description(finding, fp)}


def plan(findings, baseline, tools_ran):
    """What one run does. `findings` is a list; `baseline` is a dict from load_baseline(); `tools_ran` is the set of
    the tools whose run covered all files. Return a dict:

    - "invalid": [(index, reason)] for each finding with check() != "", in the order of the list. They are skipped.
    - "payloads": payload() for each valid finding whose fingerprint is not in `baseline`, in the order of the list;
      a second finding with the same fingerprint is skipped (one card per fingerprint).
    - "known": the number of different fingerprints of valid findings that are in `baseline`.
    - "baseline": a new dict, the input is not changed: each entry of `baseline` whose fingerprint is in the valid
      findings, or whose tool is not in `tools_ran` (the tool did not check all files: keep the entry).
    """
    invalid = []
    seen = set()
    known = 0
    payloads = []
    for index, finding in enumerate(findings):
        reason = check(finding)
        if reason != "":
            invalid.append((index, reason))
            continue
        fp = fingerprint(finding)
        if fp in seen:
            continue
        seen.add(fp)
        if fp in baseline:
            known += 1
        else:
            payloads.append(payload(finding, fp))
    kept = {fp: e for fp, e in baseline.items() if fp in seen or e["tool"] not in tools_ran}
    return {"invalid": invalid, "payloads": payloads, "known": known, "baseline": kept}
