"""SE-240: очередь владельца других продуктов — ключом продукта (`OQ_TOKEN_<slug>`). Консоль скрывает документы продукта
от чужого ключа, поэтому проход продукта по умолчанию не видел ни одного ответа и входящего на пункт `<slug>-…`.

Первый опрос будит только ответами за FRESH. Более старые ответы и все входящие (в том числе «стоп» — он идёт всем
ролям) пишутся в журнал без адресата, а coord получает одно событие с их числом и указанием, как их прочитать.
"""
from datetime import datetime, timedelta

import sources
from journal import NERVOUS

FRESH = timedelta(hours=24)


def poll_product_queue(ctx):
    if not ctx.state.get("seeded"):  # первый проход нового продукта: события ещё пишутся без адресата (R-4)
        return
    slug = ctx.cfg["slug"]
    own = f"OQ_TOKEN_{slug}"
    ctx.oq_token()
    if ctx.token_name == "OQ_TOKEN":  # до запроса: чужой ключ сдвинул бы курсор мимо ответов продукта, даже без документов
        raise RuntimeError(f"нет ключа {own} — очередь {slug} не читается, проверить связку ключей")
    lists = sources._oq_lists(ctx)
    alien = sorted({str(d.get("product")) for docs, _ in lists.values() for d in docs} - {slug})
    if alien:  # под именем ключа продукта лежит чужой: сбой источника, а не пустая очередь
        _forget(slug)
        raise RuntimeError(f"ключ {own} видит {', '.join(alien)} вместо {slug} — проверить связку ключей")
    st = ctx.state.setdefault("queue", {})
    if st.get("seeded"):
        sources._route_queue(ctx, lists)
        return
    muted = sources._route_queue(ctx, lists, lambda at: _old(at, ctx.now - FRESH))
    st["seeded"] = ctx.now.isoformat(timespec="seconds")
    if muted:
        ctx.emit(f"oq:seed:{slug}:{st['seeded']}", "owner.inbox", NERVOUS, ["coord"],
                 f"очередь {slug}: первый опрос своим ключом, без побудки записано {muted} (ответы старше 24 ч и "
                 f"входящие) — прочитать через oq_list", "queue")


def _forget(slug):
    """Чужой ответ уже влит в память процесса, и курсор сдвинут: без сброса очередь стояла бы и после возврата ключа, до
    следующего полного списка (12 ч)."""
    sources._OQ_DELTA.pop(slug, None)
    for slot in [s for s in sources._OQ_CACHE if s.startswith(f"{slug} ")]:
        del sources._OQ_CACHE[slot]


def _old(at, edge):
    """Время не разобрать — старый: число таких ответов увидит coord."""
    try:
        return datetime.fromisoformat(str(at).replace("Z", "+00:00")) < edge
    except (ValueError, TypeError):
        return True
