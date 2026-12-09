"""Post the GLM lens verdicts of one review_chain report on its PR (review_batch.sh).

usage: review_post.py <owner/repo> <pr> <head before> <head after> <report.json>
One comment per lens whose parts all passed; first line "Линза GLM <lens> (...): accept|changes на <full sha>".
A lens that already has a comment with that first line on the PR is not posted again (a rerun after a failure).
Nothing is posted if the head moved or is unknown. Prints one summary line: "posted …" only if every lens went out,
else "partial …" (review_batch rebuilds PRs without "posted").
"""
import json
import subprocess
import sys

GH_TIMEOUT = 120
ZW = "\u200b"


def safe(text) -> str:
    """Model text from a diff of a third party: no @-mention (it notifies a real login), no raw HTML tags."""
    return str(text).replace("@", "@" + ZW).replace("<", "&lt;")


def first_line(lens: str, word: str, run: str, head: str) -> str:
    return f"Линза GLM {lens} (цепочка review_chain, run `{run}`): {word} на {head}"


def body(lens: str, v: dict, run: str, head: str) -> tuple:
    word = "accept" if v.get("verdict") == "accept" else "changes"
    seen, major, minor = set(), [], []
    for f in v.get("findings", []):
        key = (f.get("where"), str(f.get("scenario"))[:80])
        if key in seen:
            continue
        seen.add(key)
        sev = str(f.get("severity") or "minor")
        part = f" ({safe(f['part'])})" if f.get("part") else ""
        tag = "**critical** " if sev == "critical" else ""
        row = f"- {tag}`{safe(f.get('where')).replace('`', chr(39))}`{part} — {safe(f.get('scenario'))}\n" \
              f"  Правка: {safe(f.get('fix'))}"
        (major if sev in ("critical", "major") else minor).append(row)
    lines = [first_line(lens, word, run, head), "",
             f"Вердикт модели записан без правок (GLM Coding Plan, {v.get('seconds')} с). Находки проверяет автор, "
             "кворум считает Контроль.", ""]
    lines += ["### critical / major", *major, ""] if major else []
    lines += ["### minor", *minor, ""] if minor else []
    lines += [] if major or minor else ["Находок нет.", ""]
    lines.append("🤖 Generated with [Claude Code](https://claude.com/claude-code)")
    return word, len(major), len(minor), "\n".join(lines)


def gh(args: list, text: str = "") -> tuple:
    try:
        r = subprocess.run(["gh", *args], input=text, text=True, capture_output=True, timeout=GH_TIMEOUT)
    except subprocess.TimeoutExpired:
        return 124, "", f"gh: нет ответа за {GH_TIMEOUT} с"
    return r.returncode, r.stdout, r.stderr


def posted_lines(repo: str, pr: str):
    """First lines of the PR comments; None if gh failed (then nothing is posted: a rerun must not double verdicts)."""
    rc, out, _ = gh(["api", f"repos/{repo}/issues/{pr}/comments", "--paginate", "--jq", ".[].body | split(\"\\n\")[0]"])
    return set(out.splitlines()) if rc == 0 else None


def main(argv: list) -> int:
    repo, pr, head, head2, path = argv[:5]
    try:
        with open(path, encoding="utf-8") as fh:
            report = json.load(fh)
    except (OSError, ValueError) as e:
        print(f"{repo}#{pr}: отчёта нет ({type(e).__name__})")
        return 0
    if not head2:
        print(f"{repo}#{pr}: голова PR после ревью неизвестна (gh) — ничего не выложено, отчёт: {path}")
        return 0
    if head != head2:
        print(f"{repo}#{pr}: голова сменилась {head[:9]} -> {head2[:9]}, ничего не выложено")
        return 0
    run, have = f"{repo.split('/')[-1]}:pr-{pr}", posted_lines(repo, pr)
    if have is None:
        print(f"{repo}#{pr} {head[:9]}: partial - (комментарии PR не прочитаны — gh; ничего не выложено, "
              f"отчёт: {path})")
        return 0
    done, skipped, failed = [], [], 0
    for lens, v in report.items():
        if lens.startswith("_"):
            continue
        if v.get("status") != "ok":
            skipped.append(f"{lens}={v.get('status')}")
            continue
        word, n_major, n_minor, text = body(lens, v, run, head)
        if first_line(lens, word, run, head) in have:
            done.append(f"{lens}={word}(уже было)")
            continue
        rc, _, err = gh(["pr", "comment", pr, "-R", repo, "--body-file", "-"], text)
        if rc != 0:
            failed += 1
        done.append(f"{lens}={word}({n_major}M/{n_minor}m)" + ("" if rc == 0 else f" НЕ ВЫЛОЖЕНО: {err.strip()[:80]}"))
    stop = (report.get("_meta") or {}).get("stopped") or ""
    status = "posted" if done and not failed and not skipped else "partial"
    print(f"{repo}#{pr} {head[:9]}: {status} {', '.join(done) or '-'}; не прошли {', '.join(skipped) or '-'}"
          + (f"; остановка: {stop}" if stop else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
