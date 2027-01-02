#!/usr/bin/env python3
"""Focus on a large queue: the few cards to work on next, in the board's order, in a few hundred tokens.

    python3 -I eval/tools/queue_focus.py eval/board/plan-*.json            # board plan files (projects[].cards[])
    python3 -I eval/tools/queue_focus.py export.json --top 5 --wip 2       # an MCP `list_tasks` export (a list)
    python3 -I eval/tools/queue_focus.py plan.json --json
    python3 -I eval/tools/queue_focus.py --plan --product taibe          # next cards from the owner-queue plan

`--plan` (SE-65, F1): the cards to take next come from the product's plan rows in the owner queue, not from the
newest signal. Rows: `work/w-<slug>-*` or `work/<slug>-w-*` (the default product: every row without another product's
prefix), without
`who: owner`, `blocked` and `done` rows, and rows whose `planStart` is after today (SE-246: they are deferred, not
proposed). `--track <name>` (repeatable) keeps only the rows whose `track` is that name — the lane's own cards before
the rows are glued (SE-206). Row order: `work/focus-<slug>.rows` (TB-107), then `planStart`, `order`, id.
Inside a row: the board's law below. A card in two rows belongs to the first row by rank. Cards in progress are held
by a lane and are skipped, except a card marked «без аренды» (TB-106: no lease, no update for 24 h): it comes first.
Open critical/high bugs of any row come before the rows' own order (SE-101, TB-107 Q-2): by severity, then by the
rank of their row; a medium or low bug stays inside its row.
One GET of `/db/work`; token — `$OQ_TOKEN` or `instances/_shared.json` `queue.secret_cmd`.

Order is the board's law (`.claude/rules/17-notion-board.md`), not a guess:
1. bugs before tasks (kind `bug`, a severity, or the «Ошибки» project), by severity critical → high → medium → low;
2. finish before starting: cards already in progress or on review come first — when their number reaches `--wip`,
   new starts are not proposed at all;
3. then priority (urgent/critical → high → medium → low), then how many open cards the card unblocks, then key.
Out of the focus: final statuses (done, Брёвна, closed, выполненные, завершённые, закрыто), raw ideas (`halfBaked`
— not taken without the owner's go-ahead), decided «what we do not build» reports, and permanent cards (SE-247: a
card with a `permanence` category is a permanent question, R-100: it never changes status, and its episodes stay
work). A card blocked by an open card
is listed under «blocked» with its blockers instead of being proposed. A card with open subtasks (a goal, a branch)
is not a work item — its leaves are. With `--session` (default `$TAIBE_LINEAGE`, set by `spawn_session.sh`) cards
held by other sessions leave the focus and the WIP count: a descendant is not frozen by its siblings' work.
Stdlib only.
"""
import argparse
import json
import os
import sys
from datetime import date

FINAL = {'done', 'closed', 'archived', 'брёвна', 'бревна', 'выполненные', 'завершённые', 'завершенные', 'закрыто'}
ACTIVE = {'in-progress', 'in-review', 'в работе', 'на ревью', 'review'}
RANK = {'urgent': 0, 'critical': 0, 'p0': 0, 'high': 1, 'p1': 1, 'medium': 2, 'p2': 2, 'low': 3, 'p3': 3}
WAITING = {'grilling'}  # the card waits for the owner's answers (grill-task): not a lane's next card
BUG_PROJECTS = {'ошибки', 'bugs', 'errors'}

# What keeps a card out of the focus, in the order the rules apply: a count key in `skipped` and its label in the
# focus header. A rule that needs the card's own identity (a container, another session's holder) is checked in
# `_out_of_focus` or `focus`.
OUT_OF_FOCUS = (
    ('final', 'финальные'),
    ('halfBaked', 'сырые идеи'),
    ('report', 'отчёты'),
    ('permanent', 'перманентные'),
    ('container', 'ветки с открытыми подзадачами'),
    ('others', 'у других сессий'),
)


def _status(card):
    return str(card.get('status') or card.get('column') or '').strip().lower()


def load(paths):
    """Cards from plan files ({projects: [{key, name, cards}]}) or exports (a list of tasks, or {tasks: [...]})."""
    cards = []
    for path in paths:
        with open(path, encoding='utf-8') as f:
            data = json.load(f)
        if isinstance(data, dict) and 'projects' in data:
            for project in data['projects']:
                for card in project.get('cards', []):
                    cards.append(dict(card, _project=str(project.get('name') or project.get('key') or '')))
        else:
            rows = data.get('tasks', data.get('items', [])) if isinstance(data, dict) else data
            for n, card in enumerate(rows):
                key = card.get('key') or card.get('ticketId') or card.get('backlogId') or card.get('id') \
                    or '%s#%d' % (path, n)  # never let keyless cards overwrite each other
                cards.append(dict(card, key=str(key), _project=str(card.get('project') or card.get('projectName') or '')))
    by_key = {}
    for card in cards:  # the same card in two plans: the later file wins (plans are patches)
        by_key[str(card['key'])] = card
    return by_key


def is_bug(card):
    return (card.get('kind') == 'bug' or bool(card.get('severity'))
            or card.get('_project', '').strip().lower() in BUG_PROJECTS)


def blockers_of(cards):
    """{key: [open blocker keys]} from `blocks` (this card blocks those) and `blockedBy`."""
    out = {}
    for key, card in cards.items():
        for target in card.get('blocks', []) or []:
            out.setdefault(str(target), set()).add(key)
        for source in card.get('blockedBy', []) or []:
            out.setdefault(key, set()).add(str(source))
    return {k: sorted(b for b in v if b in cards and _status(cards[b]) not in FINAL) for k, v in out.items()}


def unblocks(cards, key):
    """Open cards this one unblocks, transitively (explicit stack: long chains and cycles are fine)."""
    seen, stack = set(), [key]
    while stack:
        for target in cards.get(stack.pop(), {}).get('blocks', []) or []:
            target = str(target)
            if target in cards and target not in seen and target != key and _status(cards[target]) not in FINAL:
                seen.add(target)
                stack.append(target)
    return seen


def holder(card):
    """The session that holds the card: lease, work state or the card's own `session` label."""
    for field in ('session', 'leaseSession', 'leaseHolder', 'holder'):
        if card.get(field):
            return str(card[field])
    state = card.get('workState') if isinstance(card.get('workState'), dict) else {}
    return str(state.get('session') or '')


def workable(card):
    return (_status(card) not in FINAL and not card.get('halfBaked') and not card.get('report')
            and not card.get('permanence'))


def _out_of_focus(key, card, containers):
    """The `skipped` key of the rule that keeps the card out of the work, or None."""
    if _status(card) in FINAL:
        return 'final'
    if card.get('halfBaked'):
        return 'halfBaked'
    if card.get('report'):
        return 'report'
    if card.get('permanence'):  # SE-247: a permanent card (R-100) does not change status — not a work item
        return 'permanent'
    if key in containers:
        return 'container'
    return None


def focus(cards, top=7, wip=3, session=None):
    blocked_by = blockers_of(cards)
    # A card with workable subtasks is a root or a branch of the forest: the work is in its leaves. Raw-idea and
    # report children do not count — a goal with only those is still a work item.
    containers = {str(c['parent']) for c in cards.values() if c.get('parent') and workable(c)}
    skipped = {name: 0 for name, _ in OUT_OF_FOCUS}
    candidates, blocked = [], []
    for key, card in cards.items():
        status = _status(card)
        reason = _out_of_focus(key, card, containers)
        if reason:
            skipped[reason] += 1
            continue
        held = holder(card)
        if session and held and held != session and not held.startswith(session + '.'):
            skipped['others'] += 1  # held by a sibling or the ancestor's other line — not this session's work
            continue
        item = {
            'key': key,
            'title': str(card.get('title', '')),
            'status': status or 'to-do',
            'priority': str(card.get('severity') or card.get('priority') or 'low').lower(),
            'bug': is_bug(card),
            'active': status in ACTIVE,
            'unblocks': len(unblocks(cards, key)),
        }
        if blocked_by.get(key) and not item['active']:
            item['blockedBy'] = blocked_by[key]
            blocked.append(item)
        else:
            candidates.append(item)
    order = lambda i: (not i['bug'], not i['active'], RANK.get(i['priority'], 4), -i['unblocks'], i['key'])  # noqa: E731
    candidates.sort(key=order)
    blocked.sort(key=order)
    active = [i for i in candidates if i['active']]
    if len(active) >= wip:  # WIP limit: finish what is open, start nothing new
        picked = active[:top]
        note = 'WIP %d ≥ %d: доведи начатое, новое не бери' % (len(active), wip)
    else:
        picked = candidates[:top]
        note = 'WIP %d из %d' % (len(active), wip)
    return {'focus': picked, 'blocked': blocked[:top], 'note': note, 'open': len(candidates) + len(blocked),
            'skipped': skipped}


def render(result):
    sk = result['skipped']
    counts = ', '.join('%s %d' % (label, sk[name]) for name, label in OUT_OF_FOCUS)
    lines = ['Фокус (%s; открыто %d; вне фокуса: %s):' % (result['note'], result['open'], counts)]
    for i in result['focus']:
        tag = 'bug ' if i['bug'] else ''
        more = ' · открывает %d' % i['unblocks'] if i['unblocks'] else ''
        lines.append('  %s · %s%s · %s%s · %s' % (i['key'], tag, i['priority'], i['status'], more, i['title'][:80]))
    if result['blocked']:
        lines.append('Ждут блокеров:')
        for i in result['blocked']:
            lines.append('  %s ← %s · %s' % (i['key'], ', '.join(i['blockedBy']), i['title'][:70]))
    return '\n'.join(lines)


ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
# The «без аренды» mark of a row card: the board pass writes it to cards[].mark (TB-106 F9); cards[].c is the legacy
# card code.
ABANDONED = 'без аренды'
NOT_ROWS = ('done', 'blocked')


def products(root=ROOT):
    """(default product, every product slug) from `instances/`."""
    with open(os.path.join(root, 'instances', '_shared.json'), encoding='utf-8') as f:
        default = json.load(f).get('default_product') or 'hr-helper'
    slugs = [n[:-5] for n in sorted(os.listdir(os.path.join(root, 'instances')))
             if n.endswith('.json') and not n.startswith('_')]
    return default, slugs


def row_product(rid, default, slugs):
    """The product of a plan row: `w-<slug>-…` or `<slug>-w-…`; the longest slug wins, plain `w-…` is the default."""
    owners = [s for s in slugs if rid.startswith('w-%s-' % s) or rid.startswith('%s-w-' % s)]
    if owners:
        return max(owners, key=len)
    return default if rid.startswith('w-') else None


def plan_rows(docs, product, default, slugs):
    """The product's open agent rows as (id, data). Prefix `w-<slug>-` or `<slug>-w-`; the default product owns plain
    `w-…` rows."""
    rows = []
    for doc in docs:
        rid, d = str(doc.get('id') or ''), doc.get('data') or {}
        if d.get('kind') or d.get('archived') or row_product(rid, default, slugs) != product:
            continue
        if d.get('status') not in NOT_ROWS and d.get('who') != 'owner':
            rows.append((rid, d))
    return rows


def rank_rows(rows, order=()):
    """The focus doc's order first (TB-107), then `planStart`, `order`, id. A row without a date goes last."""
    pos = {rid: n for n, rid in enumerate(order)}
    num = lambda v: v if isinstance(v, (int, float)) and not isinstance(v, bool) else 1e9  # noqa: E731
    return sorted(rows, key=lambda r: (pos.get(r[0], len(pos)), r[1].get('planStart') or '9999-12-31',
                                       num(r[1].get('order')), r[0]))


URGENT_BUGS = {'critical', 'high', 'urgent', 'p0', 'p1'}


def plan_next(rows, top=5):
    """The first `top` free cards. Open critical/high bugs of any row come first (by severity, then by the rank of
    their row — TB-107, Q-2); the rest goes rows in rank order, inside a row the board's law, abandoned starts first."""
    seen, free_all = set(), []
    for rank, (rid, d) in enumerate(rows, 1):
        cards = {}
        for c in d.get('cards') or []:
            key = str(c.get('key') or '') if isinstance(c, dict) else ''
            if not key or key in seen:
                continue
            seen.add(key)
            bug = c.get('k') == 'bug'
            item = {'key': key, 'title': str(c.get('t') or ''), 'status': str(c.get('st') or 'to-do'),
                    'kind': 'bug' if bug else 'task', ('severity' if bug else 'priority'): str(c.get('s') or ''),
                    'abandoned': c.get('mark') == ABANDONED}
            if c.get('permanence'):  # SE-247: a permanent card of the row (R-100) is not work
                item['permanence'] = str(c['permanence'])
            cards[key] = item
        cards = {k: v for k, v in cards.items() if v['status'].lower() not in WAITING}
        if not cards:
            continue
        picked = focus(cards, top=len(cards), wip=len(cards) + 1)['focus']
        gone = [i for i in picked if cards[i['key']]['abandoned']]
        free = gone + [i for i in picked if not i['active'] and i not in gone]
        free_all += [(rank, rid, i, cards) for i in free]
    urgent = [p for p in free_all if p[2]['bug'] and p[2]['priority'].lower() in URGENT_BUGS]
    urgent.sort(key=lambda p: (RANK.get(p[2]['priority'].lower(), 4), p[0]))
    urgent_keys = {p[2]['key'] for p in urgent}
    rest = [p for p in free_all if p[2]['key'] not in urgent_keys]
    out, done = [], set()
    for rank, rid, i, cards in urgent + rest:
        if i['key'] in done:
            continue
        done.add(i['key'])
        why = ('брошена (нет аренды 24 ч) — доведи' if cards[i['key']]['abandoned']
               else ('ошибка ' if i['bug'] else '') + i['priority'])
        out.append(dict(i, row=rid, rank=rank, why=why))
        if len(out) >= top:
            break
    return out


def oq_request(path, root=ROOT, method='GET', data=None, product=None):
    """One request to the owner queue `/api/oq/v1/db/<path>` (a path with a leading `/` — `/api/oq/v1<path>`, e.g.
    `/team`): the token of `product` when one is named (`$OQ_TOKEN_<slug>`, else the Nerve's `$OQ_TOKEN`; TB-211: a
    product's plan rows and focus doc lie in its lane), stdlib, TLS verified. Returns the JSON reply; 404 — None."""
    import ssl
    import subprocess
    import urllib.error
    import urllib.request
    with open(os.path.join(root, 'instances', '_shared.json'), encoding='utf-8') as f:
        shared = json.load(f)
    queue, default = shared['queue'], shared.get('default_product') or 'hr-helper'
    name = 'OQ_TOKEN' if not product or product == default else 'OQ_TOKEN_%s' % product
    token = os.environ.get(name, '').strip() or subprocess.run(
        ['bash', os.path.join(root, queue['secret_cmd']), name], capture_output=True, text=True, timeout=20,
        cwd=root).stdout.strip()
    if not token and name != 'OQ_TOKEN':
        token = os.environ.get('OQ_TOKEN', '').strip() or subprocess.run(
            ['bash', os.path.join(root, queue['secret_cmd']), 'OQ_TOKEN'], capture_output=True, text=True,
            timeout=20, cwd=root).stdout.strip()
    if not token:
        raise SystemExit('нет %s: env или %s' % (name, queue['secret_cmd']))
    try:
        sys.path.insert(0, os.path.join(root, '.claude', 'scripts'))
        import pipeline_settings
        ctx = pipeline_settings._tls_context() or ssl.create_default_context()
    except Exception:  # noqa: BLE001 — the default store still verifies
        ctx = ssl.create_default_context()
    body = None if data is None else json.dumps(data, ensure_ascii=False).encode()
    api = '/api/oq/v1' + path if path.startswith('/') else '/api/oq/v1/db/' + path
    req = urllib.request.Request(queue['url'].rstrip('/') + api, data=body, method=method,
                                 headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=30, context=ctx) as resp:
            return json.loads(resp.read() or b'{}')
    except urllib.error.HTTPError as exc:
        code = exc.code
        exc.close()  # HTTPError wraps a temp file: an unclosed error object leaks it
        if code == 404:
            return None
        raise


def fetch_work(root=ROOT, product=None):
    """All `work` docs of the owner queue: paged GET (oq_request) with the product's token when named."""
    docs, offset = [], 0
    while True:
        page = oq_request('work?limit=500&offset=%d' % offset, root, product=product) or {}
        docs += page.get('docs') or []
        if page.get('next_offset') is None:
            return docs
        offset = page['next_offset']


def deferred(plan_start, today):
    """SE-246: the row starts after `today` (ISO dates); an absent or unreadable date never hides a row."""
    if not plan_start:
        return False
    try:
        return date.fromisoformat(str(plan_start)[:10]) > date.fromisoformat(today)
    except ValueError:
        return False


def row_tracks(data):
    """The row's `track`: a name or a list of names (SE-206)."""
    value = data.get('track')
    if isinstance(value, str):
        return {value}
    return {str(v) for v in value} if isinstance(value, (list, tuple)) else set()


def plan(product=None, top=5, root=ROOT, docs=None, today=None, tracks=()):
    default, slugs = products(root)
    product = product or os.environ.get('TAIBE_PRODUCT') or default
    docs = fetch_work(root, product=product) if docs is None else docs
    today = today or date.today().isoformat()
    order = next(((d.get('data') or {}).get('rows') or [] for d in docs if d.get('id') == 'focus-%s' % product), [])
    tracks = list(dict.fromkeys(str(t) for t in tracks if str(t)))
    rows, late = [], []
    for rid, d in plan_rows(docs, product, default, slugs):
        if tracks and not row_tracks(d) & set(tracks):
            continue
        if deferred(d.get('planStart'), today):
            late.append({'row': rid, 'planStart': str(d.get('planStart') or '')[:10]})
        else:
            rows.append((rid, d))
    late.sort(key=lambda r: (r['planStart'], r['row']))
    rows = rank_rows(rows, order)
    return {'product': product, 'rows': len(rows), 'deferred': len(late), 'deferredRows': late,
            'tracks': tracks, 'next': plan_next(rows, top)}


def render_plan(result):
    late = '; ждут planStart %d' % result.get('deferred') if result.get('deferred') else ''
    tracks = result.get('tracks') or []
    if not result['next']:
        if tracks and not result['rows']:
            what = 'строк с track=%s нет' % ', '.join(tracks)
            lines = ['План %s: %s (%d строк%s).' % (result['product'], what, result['rows'], late)]
        else:
            lines = ['План %s: свободных карточек в строках нет (%d строк%s). Не бери работу вне плана — спроси координатора.'
                     % (result['product'], result['rows'], late)]
    else:
        rail = '; track %s' % ', '.join(tracks) if tracks else ''
        lines = ['Следующее по плану %s (строк %d%s%s; возьми первое, аренда занята — следующее):'
                 % (result['product'], result['rows'], rail, late)]
        for i in result['next']:
            lines.append('  %s · %s · %s · строка %s (#%d) · %s' % (i['key'], i['why'], i['status'], i['row'],
                                                                  i['rank'], i['title'][:70]))
    for r in result.get('deferredRows') or []:
        lines.append('  отложено до %s: строка %s' % (r['planStart'], r['row']))
    return '\n'.join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('files', nargs='*')
    ap.add_argument('--plan', action='store_true', help='next cards from the owner-queue plan rows (SE-65)')
    ap.add_argument('--product', help='product slug for --plan (default $TAIBE_PRODUCT, else the default product)')
    ap.add_argument('--track', action='append', default=[], help='only plan rows with this track (repeatable, SE-206)')
    ap.add_argument('--top', type=int, default=7)
    ap.add_argument('--wip', type=int, default=3, help='open in-progress/review cards before new starts stop')
    ap.add_argument('--session', default=os.environ.get('TAIBE_LINEAGE'),
                    help='own lineage id (default $TAIBE_LINEAGE): cards held by other sessions leave the focus and '
                         'the WIP count; descendants of this lineage count as own')
    ap.add_argument('--json', action='store_true')
    args = ap.parse_args(argv)
    if args.plan:
        result = plan(args.product, min(args.top, 5), tracks=args.track)
        print(json.dumps(result, ensure_ascii=False, indent=1) if args.json else render_plan(result))
        return 0
    if not args.files:
        ap.error('files or --plan')
    result = focus(load(args.files), args.top, args.wip, args.session)
    print(json.dumps(result, ensure_ascii=False, indent=1) if args.json else render(result))
    return 0


if __name__ == '__main__':
    sys.exit(main())
