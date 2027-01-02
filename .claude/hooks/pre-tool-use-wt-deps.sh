#!/usr/bin/env bash
# PreToolUse (Bash): гейт в linked worktree без своих зависимостей — блок с командой починки.
# Логика — в pre-tool-use-wt.sh (режим deps): оба гейта worktree зовутся одним процессом, чтобы каждый Bash
# не платил за два хука. Имя сохранено для правил, команд и прямых вызовов из тестов.
exec bash "$(dirname "$0")/pre-tool-use-wt.sh" deps
