#!/usr/bin/env python3
"""ast-move-check.py <старый> <новый> — чистый перенос кода: общие определения должны совпасть по AST.

Сравнивает функции, классы и методы двух файлов по полному имени без номеров строк. «Только в старом» и «только
в новом» — перенесённые/добавленные определения, это не ошибка. Код 1 — хоть одно общее определение изменилось или
общих определений нет при непустом старом файле (это не перенос).
"""
import ast
import sys


def defs(source, filename="<ast>"):
    """{полное имя: ast-узел} для функций, классов и методов верхнего уровня."""
    out = {}

    def walk(nodes, prefix):
        for node in nodes:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                name = prefix + node.name
                out[name] = node
                if isinstance(node, ast.ClassDef):
                    walk(node.body, name + ".")

    walk(ast.parse(source, filename=filename).body, "")
    return out


def compare(old_source, new_source, old_name="<old>", new_name="<new>"):
    """(ok, строки отчёта): общие определения совпадают с точностью до ast.dump без атрибутов."""
    old, new = defs(old_source, old_name), defs(new_source, new_name)
    shared = sorted(set(old) & set(new))
    changed = [name for name in shared if ast.dump(old[name]) != ast.dump(new[name])]
    lines = [f"совпало: {len(shared) - len(changed)}"]
    only_old, only_new = sorted(set(old) - set(new)), sorted(set(new) - set(old))
    if only_old:
        lines.append("только в старом: " + ", ".join(only_old))
    if only_new:
        lines.append("только в новом: " + ", ".join(only_new))
    if changed:
        lines.append("изменено: " + ", ".join(f"{name} ({old_name}:{old[name].lineno} → "
                                              f"{new_name}:{new[name].lineno})" for name in changed))
    if old and not shared:
        lines.append("переноса нет: ни одно определение старого файла не нашлось в новом")
        return False, lines
    return not changed, lines


def main(argv):
    if len(argv) != 3:
        print("usage: ast-move-check.py <старый> <новый>", file=sys.stderr)
        return 2
    try:
        with open(argv[1], encoding="utf-8") as f:
            old_source = f.read()
        with open(argv[2], encoding="utf-8") as f:
            new_source = f.read()
        ok, lines = compare(old_source, new_source, argv[1], argv[2])
    except (OSError, SyntaxError) as e:
        print(f"ast-move-check: {e}", file=sys.stderr)
        return 2
    print("\n".join(lines))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
