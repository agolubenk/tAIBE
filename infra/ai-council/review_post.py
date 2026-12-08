"""Post the GLM lens verdicts of one review_chain report on its PR (review_batch.sh).

usage: review_post.py <owner/repo> <pr> <head before> <head after> <report.json>
One comment per lens whose parts all passed; first line "Линза GLM <lens> (...): accept|changes на <full sha>".
Nothing is posted if the head moved during the run. Prints one summary line.
"""
import json
import subprocess
import sys


def body(lens: str, v: dict, run: str, head: str) -> tuple:
    word = "accept" if v.get("verdict") == "accept" else "changes"
    seen, major, minor = set(), [], []
    for f in v.get("findings", []):
        key = (f.get("where"), str(f.get("scenario"))[:80])
        if key in seen:
            continue
        seen.add(key)
        part = f" ({f['part']})" if f.get("part") else ""
        row = f"- `{f.get('where')}`{part} — {f.get('scenario')}\n  Правка: {f.get('fix')}"
        (major if f.get("severity") == "major" else minor).append(row)
    lines = [f"Линза GLM {lens} (цепочка review_chain, run `{run}`): {word} на {head}", "",
             f"Вердикт модели записан без правок (GLM Coding Plan, {v.get('seconds')} с). Находки проверяет автор, "
             "кворум считает Контроль.", ""]
    lines += ["### major", *major, ""] if major else []
    lines += ["### minor", *minor, ""] if minor else []
    lines += [] if major or minor else ["Находок нет.", ""]
    lines.append("🤖 Generated with [Claude Code](https://claude.com/claude-code)")
    return word, len(major), len(minor), "\n".join(lines)


def main(argv: list) -> int:
    repo, pr, head, head2, path = argv[:5]
    try:
        with open(path, encoding="utf-8") as fh:
            report = json.load(fh)
    except (OSError, ValueError) as e:
        print(f"{repo}#{pr}: отчёта нет ({type(e).__name__})")
        return 0
    if head != head2:
        print(f"{repo}#{pr}: голова сменилась {head[:9]} -> {head2[:9]}, ничего не выложено")
        return 0
    done, skipped = [], []
    for lens, v in report.items():
        if lens.startswith("_"):
            continue
        if v.get("status") != "ok":
            skipped.append(f"{lens}={v.get('status')}")
            continue
        word, n_major, n_minor, text = body(lens, v, f"{repo.split('/')[-1]}:pr-{pr}", head)
        r = subprocess.run(["gh", "pr", "comment", pr, "-R", repo, "--body-file", "-"], input=text, text=True,
                           capture_output=True)
        done.append(f"{lens}={word}({n_major}M/{n_minor}m)" + ("" if r.returncode == 0 else " НЕ ВЫЛОЖЕНО"))
    stop = (report.get("_meta") or {}).get("stopped") or ""
    print(f"{repo}#{pr} {head[:9]}: posted {', '.join(done) or '-'}; не прошли {', '.join(skipped) or '-'}"
          + (f"; остановка: {stop}" if stop else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
