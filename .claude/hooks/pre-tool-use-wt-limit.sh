#!/usr/bin/env bash
# PreToolUse (Bash): `git worktree add` сверх предела worktree продукта (OPS-52) — блок с подсказкой.
# Логика — в pre-tool-use-wt.sh (режим limit): оба гейта worktree зовутся одним процессом, чтобы каждый Bash
# не платил за два хука. Имя сохранено для правил, команд и прямых вызовов из тестов.
exec bash "$(dirname "$0")/pre-tool-use-wt.sh" limit
