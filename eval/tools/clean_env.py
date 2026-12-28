"""Окружение подпроцессов тестов без продукта и линии живой сессии (SE-129, SE-130, SE-132).

Один общий помощник для тестов eval/tools, eval/nerve и .claude/hooks: геном роли кладёт в окружение
TAIBE_PRODUCT и TAIBE_LINEAGE, и без фильтра подпроцесс теста берёт продукт сессии и её линию как родителя.
"""
import os

SESSION_ENV = ("TAIBE_PRODUCT", "TAIBE_LINEAGE")


def clean_env(*knobs, **extra):
    """os.environ без SESSION_ENV и ручек теста (knobs), затем extra: явные значения теста важнее фильтра."""
    drop = set(SESSION_ENV) | set(knobs)
    return {**{k: v for k, v in os.environ.items() if k not in drop}, **extra}
