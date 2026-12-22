# -*- coding: utf-8 -*-
"""Поезд мёржей, Ф1 (SE-60, срез S60-1, `docs/specs/merge-train.md`): перед `pr.quorum` Нерв сверяет mergeable, базу
и стопку PR по свежему `gh pr view`.

- `CONFLICTING` — автору `pr.conflict` вместо `pr.quorum` (кворум уже ушёл — и Контролю).
- База — ветка другого открытого PR («ждёт #N») или не ветка по умолчанию — `pr.quorum` нет, координатору `pr.stacked`.
- База сменилась при прежней голове (база влита squash) — автору `pr.rebase`, approve этой головы — старые.
- `UNKNOWN` (GitHub ещё считает) — повтор каждый проход; дольше 30 мин — одно `pr.mergeable_unknown` координатору.
- После мёржа любого PR — перечитать PR, которым ушёл `pr.quorum`: чужой мёрж даёт конфликт при прежней голове.

Вынесен из gh_source.py: тот близок к пределу 500 строк. Команды идут через sources.run — одна точка подмены в тестах.
"""
from urllib.parse import quote

import quorum
import sources
from journal import DIGEST, NERVOUS

FIELDS = "mergeable,mergeStateStatus,changedFiles"   # changedFiles — для Ф2 (строка документа, «m-пункт»)
VIEW = "statusCheckRollup," + FIELDS                  # перепроверка CI и свежий взгляд перед pr.quorum
UNKNOWN_AFTER = 1800                                  # с: mergeable UNKNOWN дольше — событие координатору


def _iso(ctx):
    return ctx.now.strftime("%Y-%m-%dT%H:%M:%SZ")


def _authors(ctx, p):
    author = p.get("author")
    return quorum.author_roles(author, ctx.cfg["team"]["roles"]) if author else ["coord"]


def note(ctx, p, d, head):
    """Поля S60-1 из ответа gh pr view. Нет mergeable — UNKNOWN. Отсчёт UNKNOWN — от первой встречи на этой голове."""
    m = d.get("mergeable") or "UNKNOWN"
    p["mergeable"], p["merge_state"] = m, d.get("mergeStateStatus") or ""
    if d.get("changedFiles") is not None:
        p["changed_files"] = d["changedFiles"]
    if m != "UNKNOWN":
        p.pop("unknown", None)
    elif (p.get("unknown") or [""])[0] != head:
        p["unknown"] = [head, _iso(ctx)]


def default_branch(ctx):
    """Ветка по умолчанию — origin/HEAD копии продукта (как `wt_gc.default_branch`); не прочиталась — ""."""
    try:
        code, out, _ = sources.run(["git", "-C", ctx.cfg["repo_root"], "symbolic-ref", "--short",
                                    "refs/remotes/origin/HEAD"])
    except Exception:  # noqa: BLE001 — нет git или копии: стопку видно только по веткам открытых PR
        return ""
    out = (out or "").strip() if code == 0 else ""
    return out[len("origin/"):] if out.startswith("origin/") else out


def stack(p, branches, n):
    """Номер открытого PR, чья ветка — база этого PR (стопка), или None. branches — {ветка: номер} списка прохода."""
    up = branches.get(p.get("base") or "")
    if up and up != n:
        p["stack"] = up
    else:
        p.pop("stack", None)


def behind(repo, base, head):
    """Сколько коммитов базы нет в голове (`gh api compare`, behind_by). Сбой gh — исключение."""
    code, out, err = sources.run(["gh", "api", "--jq", ".behind_by",
                                  f"repos/{repo}/compare/{quote(base, safe='/')}...{head}"])
    if code != 0:
        raise RuntimeError(f"gh compare {base}...{head[:9]}: {err.strip()[:200]}")
    return int(out.strip())


def rebased(ctx, n, p, old, repo):
    """База сменилась, голова прежняя. Squash базы: GitHub перевёл PR на ветку по умолчанию, в диффе PR — коммиты
    базы, — автору pr.rebase; кворум этой головы не уходит, approve на ней — старые. Новая база уже в голове (OPS-83:
    автор влил базу и запушил, затем `gh pr edit --base`) — не rebase: кворум обычным путём. Запрос — только при смене
    базы."""
    head, base = p["head"], p.get("base") or ""
    if behind(repo, base, head) == 0:
        p.pop("rebase_head", None)
        return
    p["rebase_head"] = head
    ctx.emit(f"gh:rebase:{n}:{head}:{base}", "pr.rebase", NERVOUS, _authors(ctx, p),
             f"#{n}: база {old} → {base} при прежней голове {head[:9]} — rebase или слияние {base}; approve на "
             f"{head[:9]} — старые, линзы переносят по дельте", "github", pr=n, sha=head)


def conflict(ctx, n, p, head):
    """CONFLICTING: автору pr.conflict; кворум этой головы уже ушёл (чужой мёрж после него) — и Контролю."""
    to = _authors(ctx, p)
    if p.get("quorum_head") == head:
        to = to + [r for r in ctx.cfg["github"]["quorum_to"] if r not in to]
    ctx.emit(f"gh:conflict:{n}:{head}", "pr.conflict", NERVOUS, to,
             f"#{n}: конфликт с базой {p.get('base') or ''} на {head[:9]} — pr.quorum нет; влить базу, линзы "
             f"переносят approve по дельте", "github", pr=n, sha=head)


def unknown(ctx, n, p, head):
    """UNKNOWN держится дольше UNKNOWN_AFTER — одно событие координатору на голову; повторы чтения продолжаются."""
    since = sources._ts((p.get("unknown") or ["", ""])[1])
    if since and (ctx.now - since).total_seconds() > UNKNOWN_AFTER:
        ctx.emit(f"gh:unknown:{n}:{head}", "pr.mergeable_unknown", DIGEST, ["coord"],
                 f"#{n}: GitHub не досчитал mergeable головы {head[:9]} дольше {UNKNOWN_AFTER // 60} мин — "
                 f"pr.quorum нет, повтор каждый проход", "github", pr=n, sha=head)


def hold(ctx, n, p, head):
    """Причина не слать pr.quorum (rebase, stack, conflict, unknown) или None — по полям свежего gh pr view.
    UNKNOWN ставит await_merge: PR перечитывается каждый проход и без изменений. Причину пишет в p["hold"] (Ф2)."""
    p.pop("await_merge", None)
    p.pop("hold", None)
    if p.get("rebase_head") == head:
        p["hold"] = "rebase"
        return "rebase"   # pr.rebase ушёл при смене базы
    base, why = p.get("base") or "", None
    if p.get("stack"):
        why = f"ждёт #{p['stack']}"
    elif base:
        main = default_branch(ctx)
        why = f"база {base} — не {main}" if main and base != main else None
    if why:
        # причина в ключе: родитель влит, а ветка базы осталась, — «ждёт #N» сменилось на «база X — не main»
        ctx.emit(f"gh:stacked:{n}:{head}:{base}:{p.get('stack') or ''}", "pr.stacked", DIGEST, ["coord"],
                 f"#{n}: линзы собраны на {head[:9]}, PR в стопке: {why} — pr.quorum после мёржа базы и rebase",
                 "github", pr=n, sha=head)
        p["hold"] = why
        return "stack"
    m = p.get("mergeable") or "UNKNOWN"
    if m == "CONFLICTING":
        p["hold"] = "конфликт"
        conflict(ctx, n, p, head)
        return "conflict"
    if m != "MERGEABLE":
        p["hold"] = "mergeable UNKNOWN"
        p["await_merge"] = True
        unknown(ctx, n, p, head)
        return "unknown"
    return None


def watch(ctx, n, p):
    """PR, которому pr.quorum уже ушёл, после чужого мёржа: конфликт — событие, UNKNOWN — ждать дальше."""
    m, head = p.get("mergeable"), p["head"]
    if m == "UNKNOWN":
        unknown(ctx, n, p, head)
        return
    p.pop("await_merge", None)
    if m == "CONFLICTING":
        p["ready"], p["hold"] = False, "конфликт"   # документ релиза (Ф2): строка больше не готова к мёржу
        conflict(ctx, n, p, head)


def after_merge(known):
    """Мёрж в проходе: PR, которым ушёл pr.quorum на нынешней голове, перечитываются со следующего прохода."""
    for p in known.values():
        if p.get("quorum_head") and p.get("quorum_head") == p.get("head"):
            p["await_merge"] = True
