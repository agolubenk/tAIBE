"""Потолок вывода (R-3): рецепт — до 1000 символов, свободный режим — до 4000. Обрезка — по символам (строка Python —
символы, а не байты UTF-8, поэтому кириллица не рвётся) на границе строки, с меткой «…+N строк: <совет>»: у рецепта
совет — `--json > файл`, у свободного режима — писать полный вывод в файл из скрипта (у `run` нет `--json`).
Метка входит в потолок."""
RECIPE_LIMIT = 1000
FREE_LIMIT = 4000
RECIPE_ADVICE = "`--json > файл`"
FREE_ADVICE = "полный вывод — в файл из скрипта"


def _label(rest, advice):
    return f"…+{rest} строк: {advice}"


def cap(text, limit=RECIPE_LIMIT, advice=RECIPE_ADVICE):
    if len(text) <= limit:
        return text
    lines = text.split("\n")
    if lines[-1] == "":   # хвостовой перевод строки — не отдельная строка, отброшенной не считаем
        lines.pop()
    used, kept = 0, 0
    for i, line in enumerate(lines):
        need = used + len(line) + (1 if i else 0)   # строка и перевод строки перед ней
        if need + 1 + len(_label(len(lines) - i - 1, advice)) > limit:
            break
        used, kept = need, i + 1
    if kept == 0:   # первая строка длиннее потолка: её начало, остальное — в метке
        if len(lines) == 1:   # строка одна: режем её, в метке — не влезшие символы, не «+0 строк»
            room = limit - 1 - len(f"…+0 симв.: {advice}")
            while room > 0 and len(lines[0][:room]) + 1 + len(f"…+{len(lines[0]) - room} симв.: {advice}") > limit:
                room -= 1
            return lines[0][:room] + "\n" + f"…+{len(lines[0]) - room} симв.: {advice}"
        room = max(0, limit - 1 - len(_label(len(lines) - 1, advice)))
        return lines[0][:room] + "\n" + _label(len(lines) - 1, advice)
    return "\n".join(lines[:kept]) + "\n" + _label(len(lines) - kept, advice)
