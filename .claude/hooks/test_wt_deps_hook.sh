#!/usr/bin/env bash
# Тест гейта зависимостей worktree (.claude/hooks/pre-tool-use-wt-deps.sh → pre-tool-use-wt.sh deps).
# Запуск: bash .claude/hooks/test_wt_deps_hook.sh — секунда, без сети.
# Проверка зависимостей подменена заглушкой, которая всегда отвечает «не свои» (код 1): хук должен остановить гейт
# и пропустить установку зависимостей — саму починку (SE-124).
set -u
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/.claude/hooks" "$tmp/infra/scripts/dev" "$tmp/wt/boards"
cp "$here/pre-tool-use-wt-deps.sh" "$here/pre-tool-use-wt.sh" "$tmp/.claude/hooks/"
printf '#!/usr/bin/env bash\necho "lockfile newer than install" >&2\nexit 1\n' >"$tmp/infra/scripts/dev/wt-deps.sh"
hook="$tmp/.claude/hooks/pre-tool-use-wt-deps.sh"
fail=0
run() { # <команда> — код хука для Bash-вызова из каталога wt
  jq -n --arg c "$1" --arg d "$tmp/wt" '{tool_input: {command: $c}, cwd: $d}' | env -u WT_DEPS_CHECK bash "$hook" 2>/dev/null
}
expect() { # <код> <команда>
  run "$2"
  local rc=$?
  if [ "$rc" -eq "$1" ]; then echo "ok - $1: $2"; else echo "not ok - ждали $1, получили $rc: $2"; fail=1; fi
}

# Гейты — стоп.
expect 2 "pnpm typecheck"
expect 2 "pnpm -C boards test"
expect 2 "npm run typecheck"
expect 2 "npx tsc --noEmit"
expect 2 "pnpm --dir boards run build"
# Установка — проходит, в том числе с каталогом и флагами.
expect 0 "pnpm install --frozen-lockfile"
expect 0 "pnpm -C boards install --frozen-lockfile"
expect 0 "pnpm --dir=boards install"
expect 0 "pnpm i"
expect 0 "pnpm ci"
expect 0 "(cd boards && pnpm install --frozen-lockfile)" # точная команда починки из wt-deps.sh
expect 0 "cd boards && pnpm install --frozen-lockfile"
# Слово install не подкомандой — гейт остаётся гейтом.
expect 2 "pnpm run install-check"
expect 2 "pnpm test -- --grep install"
# Установка не первой командой не снимает стоп с гейта перед ней (линза backend #352).
expect 2 "pnpm typecheck; pnpm install"
expect 2 "pnpm typecheck && pnpm i"
expect 0 "pnpm install --frozen-lockfile && pnpm typecheck"
# Прежний обход работает.
expect 0 "WT_DEPS_CHECK=0 pnpm typecheck"
# IDEA-45: read-only и всё без Node/пакетов — не гейт; node/npm/turbo и гейт досок — гейт.
expect 0 "git grep auth"
expect 0 "ps aux"
expect 0 "gh pr view 42"
expect 0 "ls boards"
expect 0 "git log --oneline -5"
expect 0 "grep -n pnpm README.md"
expect 0 "echo npm install"
expect 2 "node -e 1"
expect 2 "yarn test"
expect 2 "turbo run build"
expect 2 "cd boards && pnpm test"
expect 2 "make check-boards"
# if-фильтры в settings.json префиксные и не ловили env/cd-формы и bare-запуск — хук зовётся на любой Bash.
expect 2 "tsc"
expect 2 "vitest"
expect 2 "cd boards && yarn test"
expect 2 "CI=1 turbo run build"
expect 2 "FOO=1 vitest run"

# settings.json обязан звать хук wt-deps на любой Bash-вызов: if-паттерны префиксные по строке команды и не
# матчат `cd boards && yarn test`, `CI=1 turbo run build`, `FOO=1 vitest run` и bare `tsc` — фильтрует сам
# needs_deps внутри хука. Матчер Bash без if (или эквивалент) обязателен.
settings="$here/../settings.json"
callers="$(jq '[.hooks.PreToolUse[] | select(.matcher == "Bash") | .hooks[]
  | select(.command | contains("pre-tool-use-wt"))] | length' "$settings")"
unfiltered="$(jq '[.hooks.PreToolUse[] | select(.matcher == "Bash") | .hooks[]
  | select((.command | contains("pre-tool-use-wt")) and (has("if") | not))] | length' "$settings")"
if [ "$callers" -eq 1 ] && [ "$unfiltered" -eq 1 ]; then
  echo "ok - settings зовёт гейты worktree одним хуком на любой Bash (без if-фильтра)"
else
  echo "not ok - settings.json должен звать гейты worktree одним хуком без if на Bash (вызовов $callers, без if $unfiltered)"; fail=1
fi

# Список инструментов сверяем с needs_deps в самом хуке (не хардкодом): каждый инструмент списка должен
# останавливать и bare-запуск, и форму с префиксом env/cd; make check-boards — отдельной строкой.
tools_line="$(sed -nE 's/.*split\("([^"]+)", t, " "\).*/\1/p' "$here/pre-tool-use-wt.sh" | head -1)"
if [ -n "$tools_line" ]; then
  echo "ok - список needs_deps прочитан: $tools_line"
else
  echo "not ok - не удалось прочитать список инструментов из needs_deps"; fail=1
fi
for tool in $tools_line; do
  expect 2 "$tool"
  expect 2 "cd boards && $tool run x"
  expect 2 "FOO=1 $tool run x"
done
expect 2 "make check-boards"

exit "$fail"
