"""Общий CLI-хелпер сервисов forge: чистые ошибки конфига/IO/БД в main()."""
from __future__ import annotations

import functools
import sqlite3
import sys

CONFIG_ERRORS = (ValueError, TypeError, OSError, sqlite3.Error)


def cli_main(service: str):
    """Декоратор main(): на ошибке конфига/IO/БД печатает «forge <service>: <e>» и отдаёт 2."""
    def wrap(fn):
        @functools.wraps(fn)
        def inner(argv=None):
            try:
                return fn(argv)
            except CONFIG_ERRORS as e:
                print(f"forge {service}: {e}", file=sys.stderr)
                return 2
        return inner
    return wrap
