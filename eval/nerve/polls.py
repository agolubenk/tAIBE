# -*- coding: utf-8 -*-
"""Источники прохода Нерва: имя (пульс, `sources.<имя>` в config.json) → функция poll(ctx).

Вынесено из nerve.py без изменений (предел 500 строк, 01-base); nerve.py импортирует оба списка под прежними
именами — тесты подменяют nerve.POLLS и nerve.PRODUCT_POLLS. `guard` (TB-45 S45-4b) работает только у продукта
с блоком github.guard в instances/<slug>.json, у остальных ничего не делает (guard_wire.poll_guard).
"""
import actions
import asleep
import board_columns
import gh_source
import guard_wire
import mem_health
import queue_products
import release
import review_wire
import role_watch
import sources

POLLS = [("github", gh_source.poll_github), ("release", release.poll_release), ("queue", sources.poll_queue),
         ("system", sources.poll_system), ("budget", actions.poll_budget), ("role_watch", role_watch.poll),
         ("asleep", asleep.poll),
         ("mem", mem_health.poll_mem_health), ("guard", guard_wire.poll_guard),
         ("review", review_wire.poll_review),          # TB-172: ИИ-ревью по кнопке
         ("boards", board_columns.poll_board_columns)]  # IDEA-38: смена колонок доски — ролям

# ---------- Продукты (OPS-25) ----------
# Свой репо и своя очередь продукта: чужим ключом её не видно (SE-240). Бюджет аккаунта общий — его считает проход по
# умолчанию и раздаёт продуктам (Ф2b).
PRODUCT_POLLS = [("github", gh_source.poll_github), ("release", release.poll_release),   # S60-2
                 ("queue", queue_products.poll_product_queue), ("guard", guard_wire.poll_guard),
                 ("review", review_wire.poll_review),
                 ("boards", board_columns.poll_board_columns)]  # IDEA-38
