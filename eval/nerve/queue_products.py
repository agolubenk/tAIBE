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
    slug = ctx.cfg["slug"]
    lists = sources._oq_lists(ctx)
    alien = sorted({str(d.get("product")) for docs, _ in lists.values() for d in docs} - {slug})
    if alien:  # ключа продукта нет, и Ctx.oq_token взял OQ_TOKEN: это сбой источника, а не пустая очередь
        raise RuntimeError(f"ключ {ctx.token_name} видит {', '.join(alien)} вместо {slug} — проверить связку ключей")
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


def _old(at, edge):
    """Время не разобрать — старый: число таких ответов увидит coord."""
    try:
        return datetime.fromisoformat(str(at).replace("Z", "+00:00")) < edge
    except (ValueError, TypeError):
        return True
