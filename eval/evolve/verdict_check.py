#!/usr/bin/env python3
"""SE-48 step 3 (owner 24.12, `taibe-d-se48-verdict-ci-2412` = B): layer CI fails when a changed layer artifact has
no accepted A/B verdict for its version. A PR with a layer change waits for a judge's verdict: run the A/B on the
branch version and record it (`ab.py --record`), commit the verdict; the blob it names is the one this check sees.
The draft of 26.11 was warn-only (option A); this is the blocking option the owner picked.

A verdict names both versions by commit id (`verdicts.jsonl`: `a`, `b`); the hash it is pinned to is the blob of
the artifact at that commit. For every artifact the change touches, of the kinds the nightly run judges
(`daily.AB_KINDS`), the blob at `--head` is looked up among the verdicts' blobs. The last matching line wins; a
later `supersedes` line that is not `accepted` makes it brak.

| Found | Annotation |
|---|---|
| accepted, this version won | notice |
| accepted, this version lost (also as the baseline B beat) | error: the losing text comes back |
| brak or insufficient | error: a verdict, but not a measurement |
| none, cases exist and a baseline exists | error: no verdict for this hash — judge it before the merge |
| none, no cases | warning: no verdict is possible until `cases/<name>.jsonl` exists |
| none, a new file | warning: no previous version to judge against |

Commit ids need the history's trees (layer CI: `fetch-depth: 0`, `filter: blob:none` — about 6 MB on 26.11). A
verdict whose commit is missing is counted as unresolved and never as a match. Exit 1 when at least one artifact is
an error, 0 otherwise. Stdlib only.

    python3 -I eval/evolve/verdict_check.py [--base HEAD^1] [--head HEAD] [--repo .]
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import catalog  # noqa: E402
import daily  # noqa: E402
import daily_git as g  # noqa: E402

VERDICTS = 'eval/evolve/verdicts.jsonl'
TARGET = 'taibe'   # rows of the HR target name HR commits


def read_verdicts(repo, rev):
    """Rows of `verdicts.jsonl` at `rev` (the version the change brings); a line that is not JSON is skipped."""
    rows = []
    for line in (g.file_at(repo, rev, VERDICTS) or '').splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def effective(rows):
    """Verdict rows of this repository, a later non-accepted `supersedes` line turning its verdict into brak."""
    marked = {r['supersedes'] for r in rows if r.get('supersedes') and r.get('status') != 'accepted'}
    return [dict(r, status='brak') if r.get('id') in marked else r
            for r in rows if not r.get('supersedes') and r.get('target', TARGET) == TARGET and r.get('path')]


def find(repo, rows, path, blob):
    """(the last verdict on this version and the side it judged, verdicts whose commit is not in the history)."""
    hit, missing = None, 0
    for r in rows:
        if r['path'] != path:
            continue
        for side in ('a', 'b'):
            got = g.blob_of(repo, r.get(side) or '', path) if r.get(side) else None
            if got is None and side == 'b':
                missing += 1
            # Side a was the baseline: only an accepted verdict says something about it (it won or it lost).
            if got == blob and (side == 'b' or r.get('status') == 'accepted'):
                hit = (r, side)
    return hit, missing


def judge(repo, rows, path, base, head):
    """(level, message) for one changed artifact, in the order of `daily.plan`; None when the change deletes it."""
    blob = g.blob_of(repo, head, path)
    if blob is None:
        return None
    hit, missing = find(repo, rows, path, blob)
    tail = '; не сверено вердиктов: %d (коммита нет в истории)' % missing if missing else ''
    if hit:
        r, side = hit
        said = '%s %s, вердикт %s' % (r.get('status'), r.get('date', '?'), r.get('id', '?'))
        if r.get('status') != 'accepted':
            return 'error', 'A/B: вердикт для хэша %s есть, но не принят (%s): %s%s' % (
                blob[:9], said, '; '.join(r.get('reasons') or [])[:200], tail)
        if r.get('pick') == side:
            return 'notice', 'A/B: эта версия (хэш %s) выиграла (%s)%s' % (blob[:9], said, tail)
        return 'error', 'A/B: эта версия (хэш %s) проиграла (%s) — мёрж вернёт проигравший текст%s' % (
            blob[:9], said, tail)
    no = 'A/B: вердикта для хэша %s нет' % blob[:9]
    cases = os.path.relpath(daily.cases_path(path), os.path.join(HERE, '..', '..'))
    if g.blob_of(repo, head, cases) is None:     # trees only: a blob-less clone fetches nothing
        return 'warning', '%s и не будет: нет кейсов %s — ночной прогон поставит артефакт в очередь кейсов%s' % (
            no, cases, tail)
    if g.blob_of(repo, base, path) is None:
        return 'warning', '%s: файл новый — ночному прогону не с чем его сравнить%s' % (no, tail)
    return 'error', '%s: положите принятый вердикт для этой версии (ab.py --record) до мёржа%s' % (no, tail)


def escape(text, prop=False):
    """GitHub workflow-command escaping: data `%`, CR, LF; a property also `:` and `,`."""
    text = text.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A')
    return text.replace(':', '%3A').replace(',', '%2C') if prop else text


def check(repo, base, head):
    """[(path, level, message)] for the artifacts changed between `base` and `head`."""
    rows = effective(read_verdicts(repo, head))
    found = []
    # --no-renames: rename detection reads file contents, which a blob-less clone does not have. A renamed artifact
    # is a new file here, as for the nightly run (`daily.plan`: no version at the baseline).
    for path in g.git(repo, 'diff', '--name-only', '--no-renames', base, head).splitlines():
        if catalog.kind_of(path, 'eval') not in daily.AB_KINDS:
            continue
        got = judge(repo, rows, path, base, head)
        if got:
            found.append((path,) + got)
    return found


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--repo', default='.')
    ap.add_argument('--base', default='HEAD^1', help='the version before the change (default: the first parent)')
    ap.add_argument('--head', default='HEAD')
    args = ap.parse_args(argv)
    try:
        found = check(args.repo, args.base, args.head)
    except RuntimeError as e:   # no first parent, an unknown revision: fail closed, the gate must not pass silently
        print('::error title=A/B verdict::%s' % escape('проверка вердиктов не выполнена: %s' % e))
        return 1
    for path, level, message in found:
        print('::%s file=%s,title=A/B verdict::%s' % (level, escape(path, True), escape(message)))
    summary = os.environ.get('GITHUB_STEP_SUMMARY')
    if summary and found:
        with open(summary, 'a', encoding='utf-8') as f:
            f.write('### A/B: вердикт для хэша (SE-48, блокирующая проверка)\n\n| Артефакт | Итог |\n|---|---|\n')
            f.writelines('| `%s` | %s |\n' % (p, m.replace('|', '\\|')) for p, _, m in found)
    if not found:
        print('A/B: изменённых артефактов, которые судит ночной прогон, нет')
    return 1 if any(level == 'error' for _, level, _ in found) else 0


if __name__ == '__main__':
    sys.exit(main())
