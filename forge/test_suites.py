"""Общий прогон тестов forge: `python3 -I -m unittest discover -s forge -p 'test_*.py'`.

Тесты лежат по подпроектам (`forge/<часть>/test_*.py`), каждый со своим набором
коротких импортов (`import gate`, `import policy`). Обычный discovery с корня `forge`
в подкаталоги не заходит (там нет пакетов), поэтому `load_tests` обходит подпроекты
и запускает discovery в каждом отдельно, с его каталогом в качестве top-level.
"""
import os
import unittest

ROOT = os.path.dirname(os.path.abspath(__file__))


def _has_tests(path: str) -> bool:
    return any(name.startswith("test_") and name.endswith(".py") for name in os.listdir(path))


def load_tests(loader, tests, pattern):
    suite = unittest.TestSuite()
    for name in sorted(os.listdir(ROOT)):
        path = os.path.join(ROOT, name)
        if os.path.isdir(path) and _has_tests(path):
            suite.addTests(loader.discover(path, pattern=pattern or "test_*.py", top_level_dir=path))
    return suite
