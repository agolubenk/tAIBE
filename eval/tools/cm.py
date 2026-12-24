#!/usr/bin/env python3
"""cm.py — рецепты code mode (SE-71, `docs/specs/code-mode.md`): один вызов вместо цепочки, модели — только итог.

    python3 -I eval/tools/cm.py pr <n> [--json] [--product <slug>] [--repo owner/repo]
    python3 -I eval/tools/cm.py inbox [--json] [--product <slug>]
    python3 -I eval/tools/cm.py brief <метка> [--json] [--product <slug>]
    python3 -I eval/tools/cm.py run - [--product <slug>] [--session <метка>] <<'PY' … PY

`pr <n>` — голова, сводка проверок и вердикт каждой линзы на голове (C-1, SE-159). Текст — до 1000 символов (R-3);
`inbox` — открытые пункты очереди владельца: id, заголовок ≤ 80 знаков, возраст, `agentStatus` (C-2, SE-160);
`brief <метка>` — сводка смены сессии: свой work state, work state доски, план и свои пункты очереди (C-3, SE-161),
до 1500 символов. `run -` — свободный режим (C-4, SE-162): скрипт агента на stdin получает объекты `board`, `queue`,
`mem`, `gh` только с чтением, печатает итог через `print`, потолок 4000 знаков (R-3). В свободном режиме
`board.card_by_key(key)` ищет карточку по ключу доски, `queue.plan()` читает строки плана продукта (S-4, SE-237).
`--json` — полный итог для
скриптов. Код выхода: 0 — готово; 3 — источник недоступен, одна строка «<источник>: недоступно (<причина>)» без
traceback (R-7): повтори прямым вызовом только этот источник; 2 — аргументы или продукт; 1 — ошибка в скрипте
`run`, с traceback. Только чтение (R-1), только stdlib (R-8)."""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from codemode import SourceDown, brief, free, out, pr, queue  # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser(prog="cm.py", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="recipe", required=True)
    p = sub.add_parser("pr", help="голова, проверки и вердикты линз на голове")
    p.add_argument("n", type=int)
    p.add_argument("--json", action="store_true", help="полный итог JSON, без потолка вывода")
    p.add_argument("--product", help="slug продукта (по умолчанию $TAIBE_PRODUCT, иначе продукт по умолчанию)")
    p.add_argument("--repo", help="owner/repo вместо github.repo продукта")
    b = sub.add_parser("inbox", help="открытые пункты очереди владельца")
    b.add_argument("--json", action="store_true", help="полный итог JSON, без потолка вывода")
    b.add_argument("--product", help="slug продукта (по умолчанию $TAIBE_PRODUCT, иначе продукт по умолчанию)")
    f = sub.add_parser("brief", help="сводка смены сессии: work state, доска, план, свои пункты очереди")
    f.add_argument("label", help="метка сессии (список work state и фильтр пунктов очереди)")
    f.add_argument("--json", action="store_true", help="полный итог JSON, без потолка вывода")
    f.add_argument("--product", help="slug продукта (по умолчанию $TAIBE_PRODUCT, иначе продукт по умолчанию)")
    r = sub.add_parser("run", help="свободный режим: скрипт агента на stdin, объекты board/queue/mem/gh, вывод ≤ 4000")
    r.add_argument("script", help="«-» — читать скрипт со stdin (heredoc)")
    r.add_argument("--product", help="slug продукта (по умолчанию $TAIBE_PRODUCT, иначе продукт по умолчанию)")
    r.add_argument("--session", help="метка сессии для доски (заголовок x-t-boards-session), как у brief")
    a = ap.parse_args(argv)
    if a.recipe == "run":
        if a.script != "-":
            ap.error("run: скрипт приходит на stdin, аргумент — «-»")
        return free.run(sys.stdin.read(), product=a.product, session=a.session)
    try:
        if a.recipe == "inbox":
            result, render, limit = queue.recipe(a.product), queue.render, out.RECIPE_LIMIT
        elif a.recipe == "brief":
            result, render, limit = brief.recipe(a.label, a.product), brief.render, brief.LIMIT
        else:
            result, render, limit = pr.recipe(a.n, product=a.product, repo=a.repo), pr.render, out.RECIPE_LIMIT
    except SourceDown as e:
        print(e, file=sys.stderr)
        return 3
    except ValueError as e:   # плохая метка brief — аргумент, не источник
        print(f"cm.py: {e}", file=sys.stderr)
        return 2
    except (pr.products.ProductError, queue.products.ProductError) as e:
        print(f"cm.py: {e}", file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False, indent=1) if a.json else out.cap(render(result), limit=limit))
    code = 3 if a.recipe == "brief" and result.get("down") else 0   # AC-5: один раздел упал — код 3, итог печатается
    return code


if __name__ == "__main__":
    sys.exit(main())
