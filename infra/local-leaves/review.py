"""Adversarial review of a leaf diff by local models: 2 lenses (correctness, tests) on gpt-oss:20b.

Spec: docs/specs/local-leaves.md (§Группа моделей, v0.8). Canon: .claude/memory/chunks/process/adversarial-review.md
(x >= 3 independent participants, one lens each, a verdict line, "no data" is not "no findings"). In a leaf the
participants are the 2 lenses, the docker probe of each blocking finding and the acceptance by Claude; the PR of the
tree gets the lenses of the roles. The author model does not review itself. A lens sees the contract of the packet (no
context files), the diff and the tail of the gate log; it does not write code.

Owner decision taibe-d-leaves-lenses-0312 = a (03.12): correctness runs on gpt-oss:20b (it found 5 of 6 gate-passing
bugs, devstral:24b found 0 of 6); simplicity is out of the leaf loop (Claude reads each leaf at acceptance; the
500-line limit is a CONSTRAINT of the tree and a warning of infra/checks/hygiene.py). Both lenses on one model: no model reload between them.
"""
import json
import re

import packet

SEVERITIES = ("critical", "major", "minor")
MAX_FINDINGS = 8
# "think" (pilot 02.12): gpt-oss loops in medium reasoning until the answer limit, "low" answers.
GPT_OSS = {"model": "gpt-oss:20b", "think": "low",
           "options": {"num_ctx": 32768, "num_predict": 10000, "temperature": 0.1, "repeat_penalty": 1.1}}
LENSES = (
    {"id": "correctness", **GPT_OSS,
     "focus": "Correctness and failures. Each rule of the contract docstrings is implemented exactly: messages, order, "
              "edge cases (empty input, None, duplicates, boundaries). No crash on valid input. A function does not "
              "change its arguments when the contract says so."},
    {"id": "tests", **GPT_OSS,
     "focus": "Tests and acceptance. Each ACCEPTANCE item has a test that compares the whole value. A wrong "
              "implementation makes a test fail: no test that always passes. No test uses time, network or files "
              "outside the tempfile module."},
)
SYSTEM = ("You are a code reviewer with one lens. You get a task packet and a diff that another model wrote. You do not "
          "write code. Find only the defects that your lens covers. Use only the packet, the diff and the gate log. "
          "Each finding must point to lines that are in the diff; count lines and sizes from the diff, do not guess. "
          "Do not call tools.")
RETURN = ('Give exactly one fenced code block with the language tag `json` and no text outside it. The block has one '
          'object: {"verdict": "approve" or "changes", "findings": [{"severity": "critical" or "major" or "minor", '
          '"where": "<file>:<line>", "what": "<the defect and the fix, max 2 sentences>", "probe": "<Python code>"}]}. '
          'A critical or major finding needs a "probe": short Python code that imports the changed module by its name '
          '(its folder and the repository root are on sys.path, files are read relative to the repository root) and '
          'prints exactly DEFECT as its last line if the defect is in the code, else OK. A function may have moved '
          'between modules: fetch it with getattr or search only the modules the diff touches (do not import the '
          'whole tree), and do not bind a removed import path. A crash of the probe is not a '
          'defect: do not print DEFECT in a bare `except`, in `except Exception` or in `except ImportError`; such a '
          'probe does not run. If the defect is an exception, catch only its type (`except KeyError:`) and print '
          'DEFECT. The probe runs on the changed code and on the code before the diff: it must print DEFECT on the '
          'changed code and OK before the diff. Use the exact paths, names and constants from the diff; a probe that '
          'prints DEFECT on both is a wrong fixture and confirms nothing. A blocking finding without a probe, or with '
          'a probe that does not print DEFECT, becomes a note. '
          '"changes" '
          'needs at least one critical or major finding. Max 8 findings. An empty findings list with "approve" is '
          'correct when you find no defect.')
PROBE_MAX = 2000
JSON_BLOCK = re.compile(r"```json[ \t]*\n(.*?)\n[ \t]*```", re.S)


class BadVerdict(ValueError):
    """The answer of a lens has no usable verdict: the lens counts as "no data"."""


def contract(packet_text: str) -> str:
    """The parts of a packet that a lens judges: IDS, GOAL, CONSTRAINTS and ACCEPTANCE.

    CONTEXT (whole files) and RETURN, BUDGET, EGRESS are for the author: with them the lens input did not fit the
    num_ctx of the lens (PR #573, resources B3). RETRY holds the findings of earlier attempts, and lenses repeated them
    word for word even after the author fixed them (pilot L4 02.12: "approximately 126 lines" for a 37-line function).
    """
    end = packet_text.find("\n\nRETURN: " + packet.RETURN_TEXT)
    head = packet_text[:end] if end >= 0 else packet_text.split("\n\nRETRY: ", 1)[0]
    ctx, cons = head.find("\n\nCONTEXT:\n"), head.rfind("\n\nCONSTRAINTS:\n")
    if 0 <= ctx < cons:
        head = head[:ctx] + head[cons:]
    return head


def prompt(lens: dict, packet_text: str, diff: str, gate_log: str) -> list:
    """Chat messages for one lens: its focus, the contract of the packet, the diff and the last 40 lines of the log."""
    log = "\n".join(gate_log.splitlines()[-40:])
    packet_text = contract(packet_text)
    user = (f"LENS: {lens['focus']}\n\nTASK PACKET (the contract of the author):\n{packet_text}\n\n"
            f"DIFF OF THE AUTHOR:\n```diff\n{diff}```\n\nGATE: the gate command passed. Last lines of its log:\n"
            f"```text\n{log}\n```\n\nRETURN: {RETURN}")
    return [{"role": "system", "content": SYSTEM}, {"role": "user", "content": user}]


def parse(text: str) -> dict:
    """Return {"verdict", "findings"} from a lens answer; a broken answer -> BadVerdict."""
    m = JSON_BLOCK.findall(text)
    raw = m[-1] if m else text[text.find("{"):text.rfind("}") + 1]
    try:
        data = json.loads(raw)
    except ValueError as e:
        raise BadVerdict(f"no JSON verdict: {e}") from None
    # keep in sync with VALID_VERDICTS in eval/result_status.py (drift there fails closed: exit 2)
    if not isinstance(data, dict) or data.get("verdict") not in ("approve", "changes"):
        raise BadVerdict("verdict is not approve or changes")
    raw_findings = data.get("findings", [])
    if not isinstance(raw_findings, list):
        raise BadVerdict("findings missing or not a list")
    if len(raw_findings) > MAX_FINDINGS:
        raise BadVerdict(f"too many findings: {len(raw_findings)}")
    findings = []
    for f in raw_findings:
        if not isinstance(f, dict) or f.get("severity") not in SEVERITIES:
            raise BadVerdict("finding has an invalid severity")
        where, what = f.get("where"), f.get("what")
        if not isinstance(where, str) or not where.strip() or not isinstance(what, str) or not what.strip():
            raise BadVerdict("finding has no location or description")
        item = {"severity": f["severity"], "where": where[:120], "what": what[:400]}
        if isinstance(f.get("probe"), str) and f["probe"].strip():
            item["probe"] = f["probe"][:PROBE_MAX]
        findings.append(item)
    blocking = [f for f in findings if f["severity"] in ("critical", "major")]
    if data["verdict"] == "changes" and not blocking:
        raise BadVerdict("changes without a critical or major finding")
    return {"verdict": "changes" if blocking else "approve", "findings": findings}


def decide(verdicts: dict, quorum: int = len(LENSES)) -> dict:
    """Join the lens results. `verdicts` maps a lens id to a parse() result or None (no data).

    A critical or major finding blocks only if its probe confirmed the defect (`"confirmed": True`, set by the
    dispatcher after a run in the sandbox); others go to Claude as notes. Pilot 02.12: 2 of 23 lens findings were
    real, and both had a reproducible check.

    Return {"step": "pass" | "changes" | "no_quorum", "blocking": [...], "notes": [...]}: "changes" if any finding
    is confirmed; "no_quorum" if fewer lenses than the quorum gave data; else "pass".
    """
    got = {k: v for k, v in verdicts.items() if v}
    found = [dict(f, lens=k) for k, v in got.items() for f in v["findings"]]
    blocking = [f for f in found if f["severity"] != "minor" and f.get("confirmed") is True]
    notes = [f for f in found if f not in blocking]
    if blocking:
        return {"step": "changes", "blocking": blocking, "notes": notes}
    if len(got) < quorum:
        return {"step": "no_quorum", "blocking": [], "notes": notes, "missing": sorted(set(verdicts) - set(got))}
    return {"step": "pass", "blocking": [], "notes": notes}


def findings_text(blocking: list) -> str:
    """The RETRY log for the author: one line per blocking finding."""
    return "\n".join(f"[{f['lens']} {f['severity']}] {f['where']}: {f['what']}" for f in blocking)
