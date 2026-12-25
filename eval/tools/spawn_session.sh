#!/bin/bash
# Открыть новую сессию Claude Code в отдельном окне терминала: наследник по handoff или запуск роли Т3.
#
#   bash eval/tools/spawn_session.sh --handoff FILE [--role KEY]     наследник (бюджет окна, хук context-threshold);
#                                         роль сверх доли владельца (team_plan.py keep) — код 5, наследника нет:
#                                         в том числе вторая сессия (backend-2, frontend-2), открытая руками при 6-6
#   bash eval/tools/spawn_session.sh --launch --role KEY             запуск роли по её пусковому файлу
#   bash eval/tools/spawn_session.sh --launch --roles all|coord,release,…   несколько ролей, по порядку 1→5→4→3→2→6
#   bash eval/tools/spawn_session.sh --status | --stop                 роли продукта и пульс нерва | команды kill для владельца
#
# Вторая сессия роли — backend-2 (роль 7) и frontend-2 (роль 8), номера — по team.roles: свой ключ в Нерве, тапе,
# work_state и метке session, а геном и пусковой файл — базовой роли (4-backend.md). --roles all их не открывает:
# --roles backend-2,frontend-2.
# --launch идемпотентен (OPS-24): сначала поднимает нерв (не загружен → bootstrap, молчит → kickstart), живую роль
# продукта пропускает («жива: …»), после открытия ждёт сессию новой линии до SPAWN_WAIT с (90), затем следующую роль;
# в конце печатает итог. --force — открыть и при живой роли. Продукт — основной checkout папки --cwd (team_status.py).
# Пропуск (OPS-82): перед каждой ролью team_status.py gate — свободно памяти < system.mem_warn или сессий Claude на Mac
# ≥ system.max_sessions (instances/_shared.json) → роль и следующие не открываются, причина с цифрами — в итог.
# SPAWN_GATE=off — открыть всё равно. --handoff пропуск не проверяет: наследник сменяет предшественника.
# (в инстансе HR_Helper-v2 скрипт лежит в supertick-eval/tools/ — работает так же; корень дерева берётся из его места)
# Продукт (OPS-25): --product SLUG, иначе $TAIBE_PRODUCT (его ставит геном роли — наследник берёт продукт
# предшественника), иначе продукт по умолчанию из instances/. У продукта не по умолчанию — геном
# genome/<slug>/<роль>.json, пусковые файлы eval/prompts/<slug>/roles/, а --launch без --cwd открывается в его repo_root.
# Пусковой скрипт экспортирует TAIBE_PRODUCT.
# Опции: --cwd DIR (по умолчанию текущая папка: наследник открывается в том же worktree) · --terminal terminal|iterm|tmux|print (print — только напечатать
# команду для вкладки терминала VS Code; без опции — $SPAWN_TERMINAL, иначе system.terminal в instances/_shared.json)
# · --prompt-dir DIR (пусковые файлы ролей) · --dry-run (ничего не открывать)
# tmux (OPS-82): роль — окно сервера `tmux -L agents` (tmux_host.py: LaunchAgent, сессия tmux на продукт, окно на роль),
# все роли — в одном окне Terminal с attach (открывается само, если к серверу никто не подключён). Сервер не отвечает —
# окно Terminal, как раньше. Окно tmux закрывается само, когда пусковой скрипт вышел; код ≠ 0, Enter в отсчёте и
# --keep-window оставляют в нём оболочку. Сторож retire закрывает панель предшественника по записи линии (id панели,
# pid пусковой оболочки, сервер).
# · --no-retire (или SPAWN_RETIRE=off): после --handoff предшественник не снимается сам
# · --keep-window (или SPAWN_AUTOCLOSE=off): окно Terminal не закрывается само после выхода claude.
# Окно открыто, только если пусковой скрипт стартовал за SPAWN_START_WAIT с (30; он удаляет свою папку). Иначе — код 4,
# подсказка --terminal print, линия не записана, сторож retire не запущен, --launch дальше не открывает (SE-93).
# · --wake human|peer|timer — причина пробуждения (TB-131): по умолчанию peer у --handoff, иначе human.
# Строка запуска (TB-131) идёт сразу за меткой линии: «Запуск: parent=<линия родителя> genome=<sha> prompt=<sha>
# wake=<причина>.» parent у поколения 1 — «-». sha — первые 12 знаков sha256: геном — файла --settings («-» без
# генома), промпт — пускового файла или handoff вместе с шаблоном сообщения (launch_line). Тексты промптов не уходят
# никуда; запись значений — шаг 2.
# Окно Terminal закрывается само, когда claude в нём вышел с кодом 0: 10 с отсчёта (Enter — оставить), затем
# lineage.py autoclose — окно этой линии, одна вкладка, в ней только shell; настройка Terminal «When the shell exits»
# не важна. Код ≠ 0 — окно остаётся. Код выхода пишется в запись линии (lineage.py exited) для автоуборки.
# Handoff: наследник после приёма пишет квитанцию (lineage.py ack), сторож lineage.py retire проверяет его и снимает
# предшественника — процессы и окно Terminal (id окна записан при открытии). Уборка остальных — reap_sessions.sh.
# Предшественник — Контроль (его sessionId в .claude/merge-guard.local.json основной папки $CWD или tAIBE): до снятия
# сторож заменяет эту запись sessionId наследника из окна, которое открыл этот скрипт (копия
# merge-guard.local.json.before-handover — одна на папку, перезаписывается).
# Не вышло — Контроль и предшественник остаются как были, владельцу — прежний s-пункт (lineage_guard.py, IS-233).
# Роль Т3 получает свой геном (--settings genome/<ключ>.json; в нём модель opus[1m] и сжатие на 300K без наследника —
# SE-62, SE-55; обёртка CLAUDE_BIN для окна не нужна) и первое сообщение «Сборка Т3, ключ реестра <ключ>…» —
# по нему включается правило 90 и Нерв узнаёт роль. Каждая сессия получает имя claude --name <продукт>-<роль>-<хвост
# линии> (session_name): оно в заголовке окна терминала, в строке ввода и в ListAgents. Окно открывает osascript: первый раз macOS спросит разрешение
# на управление Terminal. Только bash 3.2 (системный на macOS): без ассоциативных массивов.
set -euo pipefail

TOOLS="$(cd "$(dirname "$0")" && pwd)"
# Главный исполнитель (владелец 16.12, harness.py): claude или glm-code — роль на GLM запускает glm_role.sh.
# CLAUDE_BIN, унаследованный от роли (glm_role.sh, сам claude: glm-code ставит путь claude), решает не он, а выбор
# владельца — иначе наследник роли GLM открылся бы на Claude, а линия после смены исполнителя — на прежнем. Своя
# обёртка вызывающего (другое имя файла: --settings для сессии без генома) главнее.
case "${CLAUDE_BIN:-}" in
  "" | claude | */claude | */glm_role.sh)
    if [ -f "$TOOLS/harness.py" ]; then CLAUDE_BIN="$(python3 -I "$TOOLS/harness.py" bin 2>/dev/null || true)"; fi ;;
esac
# Старт GLM дольше (glm-sync, прокси, проба ключа до 20 с): ждать сессию роли дольше, иначе Контроль не сядет.
case "${CLAUDE_BIN:-}" in */glm_role.sh) SPAWN_WAIT="${SPAWN_WAIT:-180}" ;; esac
CWD="$PWD"
TERMINAL="${SPAWN_TERMINAL:-}"
PROMPT_DIR=""
HANDOFF="" ROLE="" ROLES="" LAUNCH=0 DRY=0 RETIRE="${SPAWN_RETIRE:-on}" FORCE=0 INFO=""
PRODUCT="" CWD_SET=0 WAKE=""
CLOSE="${SPAWN_AUTOCLOSE:-on}"
DELAY="${SPAWN_CLOSE_DELAY:-10}"  # с отсчёта перед закрытием окна (Enter — оставить)
case "$DELAY" in ''|*[!0-9]*) DELAY=10 ;; esac
SPAWNED_LINE=""  # линия последней открытой сессии (bash 3.2: из функции — только через глобальную)
SPAWNED_TTY=""   # tty её окна Terminal — сторожу аргументом, не из записи линии (папку линий могут править агенты)
ORDER="coord release backend frontend plan boards"

die() { echo "spawn_session: $*" >&2; exit 2; }
sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }  # строка в одинарных кавычках для bash

while [ $# -gt 0 ]; do
  case "$1" in
    --handoff) HANDOFF="${2:?}"; shift 2 ;;
    --role) ROLE="${2:?}"; shift 2 ;;
    --roles) ROLES="${2:?}"; shift 2 ;;
    --launch) LAUNCH=1; shift ;;
    --cwd) CWD="${2:?}"; CWD_SET=1; shift 2 ;;
    --product) PRODUCT="${2:?}"; shift 2 ;;
    --terminal) TERMINAL="${2:?}"; shift 2 ;;
    --prompt-dir) PROMPT_DIR="${2:?}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --no-retire) RETIRE=off; shift ;;
    --keep-window) CLOSE=off; shift ;;
    --force) FORCE=1; shift ;;
    --wake) [ $# -ge 2 ] || die "--wake: human, peer или timer"; WAKE="$2"; shift 2 ;;
    --status) INFO=status; shift ;;
    --stop) INFO=stop; shift ;;
    -h|--help) awk 'NR>1{if(/^#/)print;else exit}' "$0"; exit 0 ;;  # шапка до первой строки кода — без номеров строк
    *) die "неизвестный аргумент: $1" ;;
  esac
done
# Причина пробуждения: human — запустил владелец, peer — сессия (handoff), timer — расписание.
if [ -z "$WAKE" ]; then
  if [ -n "$HANDOFF" ]; then WAKE=peer; else WAKE=human; fi
fi
case "$WAKE" in human|peer|timer) ;; *) die "--wake: human, peer или timer" ;; esac

# Продукт и его поля — из instances/ через products.py; без них (копия слоя в хосте) — как до OPS-25.
PRODUCTS_PY="$TOOLS/../nerve/products.py"
DEFAULT_PRODUCT=""
if [ -f "$PRODUCTS_PY" ] && [ -d "$TOOLS/../../instances" ]; then
  # instances/ есть, но не читается — стоп с причиной: иначе наследник tAIBE молча получил бы геном HR.
  DEFAULT_PRODUCT="$(python3 -I "$PRODUCTS_PY" get default slug)" || die "instances/ не читается (см. ошибку выше)"
  INHERITED="${TAIBE_PRODUCT:-$DEFAULT_PRODUCT}"
  [ -n "$PRODUCT" ] || PRODUCT="$INHERITED"
  python3 -I "$PRODUCTS_PY" get "$PRODUCT" slug >/dev/null 2>&1 || die "нет продукта $PRODUCT в instances/"
  # Наследник — того же продукта, что и сессия: иначе сторож снял бы живую роль другого продукта.
  if [ -n "$HANDOFF" ] && [ "$PRODUCT" != "$INHERITED" ]; then
    die "--handoff наследует продукт сессии ($INHERITED); роль продукта $PRODUCT — через --launch --product $PRODUCT"
  fi
  # Продукт не включён (instances/<slug>.json active: false) — роли не открываются: Нерв ещё не ведёт его журнал.
  if [ "$LAUNCH" = 1 ] && [ "$DRY" = 0 ] && [ "$(python3 -I "$PRODUCTS_PY" get "$PRODUCT" active)" != true ]; then
    die "продукт $PRODUCT не включён (active: false в instances/$PRODUCT.json) — роли не открываю; проверка — --dry-run"
  fi
  # --launch и --status без --cwd — в папке продукта (из tAIBE открылись бы роли HR в папке tAIBE).
  if [ "$CWD_SET" = 0 ] && { [ "$LAUNCH" = 1 ] || [ -n "$INFO" ]; }; then
    CWD="$(python3 -I "$PRODUCTS_PY" get "$PRODUCT" repo_root)" || die "у продукта $PRODUCT нет repo_root"
  fi
else
  [ -z "$PRODUCT" ] || die "--product: нет instances/ и eval/nerve/products.py рядом со скриптом"
fi
# Своё у продукта не по умолчанию: папка генома и пусковых файлов.
PRODUCT_SUB=""
[ -n "$PRODUCT" ] && [ "$PRODUCT" != "$DEFAULT_PRODUCT" ] && PRODUCT_SUB="$PRODUCT/"

[ -d "$CWD" ] || die "нет папки $CWD"
CWD="$(cd "$CWD" && pwd)"
# Геномы и пусковые файлы — из рабочей папки, иначе из основного checkout (в свежем worktree их может не быть).
MAIN="$(git -C "$CWD" rev-parse --path-format=absolute --git-common-dir 2>/dev/null | sed 's#/\.git$##')" || MAIN=""
in_tree() { if [ -e "$CWD/$1" ] || [ -z "$MAIN" ]; then echo "$CWD/$1"; else echo "$MAIN/$1"; fi; }
# Корень дерева продукта — родитель папки скрипта: supertick-eval/ (инстанс HR) или eval/ (канонический дом).
TREE_REL="$(basename "$(cd "$TOOLS/.." && pwd)")"
# Дом слоя — настоящая папка скрипта, без ссылок (05.11: в хосте ссылок на tAIBE больше нет).
LAYER="$(cd "$TOOLS/.." && pwd -P)"
# Своя копия дерева в рабочей папке (worktree tAIBE) — её; дерево хоста через ссылку или без дерева — дом слоя:
# геном и пусковые файлы тогда не идут через ссылку, которую снимут под живой сессией.
in_tree_product() {
  if [ -d "$CWD/$TREE_REL" ] && [ ! -L "$CWD/$TREE_REL" ]; then in_tree "$TREE_REL/$1"; else echo "$LAYER/$1"; fi
}
if [ -n "$PRODUCT_SUB" ]; then
  PROMPT_DIR="${PROMPT_DIR:-$(in_tree_product "prompts/${PRODUCT_SUB}roles")}"
else
  PROMPT_DIR="${PROMPT_DIR:-$(in_tree_product prompts/launch-3010/roles)}"
fi
# Терминал по умолчанию — system.terminal в instances/_shared.json (tmux_host.py default-terminal); без него — terminal.
[ -n "$TERMINAL" ] || TERMINAL="$(python3 -I "$TOOLS/tmux_host.py" default-terminal 2>/dev/null)" || TERMINAL=""
[ -n "$TERMINAL" ] || TERMINAL=terminal
case "$TERMINAL" in terminal|iterm|tmux|print) ;; *) die "--terminal: terminal, iterm, tmux или print" ;; esac

# Номер — место ключа в team.roles instances/<slug>.json (тест сверяет): так роль 7 и в Нерве (emit 7), и в подписи линзы.
ROLE_LIST="coord plan frontend backend release boards backend-2 frontend-2 backend-3"
role_num() {
  case "$1" in
    coord) echo 1 ;; plan) echo 2 ;; frontend) echo 3 ;; backend) echo 4 ;; release) echo 5 ;; boards) echo 6 ;;
    backend-2) echo 7 ;; frontend-2) echo 8 ;; backend-3) echo 9 ;;
    *) return 1 ;;
  esac
}
# Базовая роль второй сессии: backend-2 → backend (то же правило — base_role в eval/nerve/products.py).
role_base() { case "$1" in *-[2-9]) printf '%s' "${1%-*}" ;; *) printf '%s' "$1" ;; esac; }

# Линия потомков: у каждой новой сессии свой id — id родителя (TAIBE_LINEAGE, корень «r») + 4 случайных символа;
# поколение — число точек. Один шаблон запуска делает сессии единообразными, id — различимыми в журналах, на
# карточках (метка session) и в handoff: наследник не путает свою работу с работой предка или сиблинга.
child_lineage() {
  local tail parent
  tail="$(LC_ALL=C tr -dc 'a-z0-9' </dev/urandom 2>/dev/null | head -c 4)" || true
  [ -n "$tail" ] || tail="$$"
  # Сессия после --resume теряет TAIBE_LINEAGE: линию даёт её первый промпт (lineage.py line), иначе корень «r».
  parent="${TAIBE_LINEAGE:-}"
  [ -n "$parent" ] || parent="$(python3 -I "$TOOLS/lineage.py" line 2>/dev/null)" || parent=""
  printf '%s.%s' "${parent:-r}" "$tail"
}
generation() { printf '%s' "$1" | tr -cd '.' | wc -c | tr -d ' '; }

# Файл, который новая сессия читает первым, → stdout: handoff или пусковой файл роли ($1).
first_file() {
  local base
  if [ -n "$HANDOFF" ]; then printf '%s' "$HANDOFF"; return; fi
  base="$(role_base "$1")"
  printf '%s' "$PROMPT_DIR/$(role_num "$base")-$base.md"
}

# Строка запуска (TB-131, launch_line.py) → stdout. $1 — геном (пусто — без), $2 — линия, $3 — роль, $4 — шаблон.
launch_line() {
  printf '%s' "$4" | python3 -I "$TOOLS/launch_line.py" --genome "$1" --lineage "$2" --file "$(first_file "$3")" \
    --tools "$TOOLS" --wake "$WAKE"
}

# Имя сессии для claude --name: продукт, роль и хвост линии (hr-helper-boards-ab12, taibe-coord-k3z4). Claude Code
# показывает его в заголовке окна терминала, в строке ввода и в ListAgents: владелец видит, кто в окне, как его зовут
# и к какому продукту он относится (15.11; без имени заголовок — тема разговора, у двух продуктов одинаковая).
# Хвост линии свой у каждой сессии, поэтому предшественник и наследник одной роли не путаются. Наследник без роли
# получает тему по папке handoff (…/queue-lane/HANDOFF-….md → queue-lane), папка-дата или пусто — «session».
session_name() {
  local role="$1" lineage="$2" who
  who="$role"
  if [ -z "$who" ]; then
    who="$(basename "$(dirname "${HANDOFF:-/}")")"
    case "$who" in ''|.|/|[0-9][0-9][0-9][0-9]-[0-9]*) who=session ;; esac
  fi
  printf '%s-%s-%s' "${PRODUCT:-$(basename "$CWD")}" "$who" "${lineage##*.}" \
    | tr 'A-Z_ ' 'a-z--' | LC_ALL=C tr -cd 'a-z0-9.-'
}

# Линия предшественника той же роли и продукта: своя линия при --handoff, иначе последняя запись линии
# (lineage.py predecessor). Только имя линии: текста пакета в первом сообщении нет — его читает наследник.
predecessor_line() {
  local role="$1" line=""
  if [ -n "$HANDOFF" ]; then
    line="${TAIBE_LINEAGE:-}"
    [ -n "$line" ] || line="$(python3 -I "$TOOLS/lineage.py" line 2>/dev/null)" || line=""
    case "$line" in r.*) ;; *) line="" ;; esac
  fi
  python3 -I "$TOOLS/lineage.py" predecessor ${line:+--line "$line"} ${role:+--role "$role"} \
    ${PRODUCT:+--product "$PRODUCT"} ${TAIBE_LINEAGE:+--exclude "$TAIBE_LINEAGE"} 2>/dev/null || true
}

# Первое сообщение новой сессии → stdout. $2 — id линии новой сессии, $3 — её имя (session_name), $4 — строка запуска
# (сразу за меткой линии), $5 — линия предшественника (если есть).
first_message() {
  local role="$1" lineage="$2" name="$3" launch="${4:-}" pred="${5:-}" num file tag
  tag=" Линия: $lineage (поколение $(generation "$lineage")) — метка session на карточках и в очереди.$launch В начале работы вызови инструмент доски forest_register_session и передай ему метку session и значения строки запуска (genome, prompt, wake, parent) — один раз на сессию. Твоё имя в списке сессий и в заголовке окна — $name."
  [ -z "$pred" ] || tag="$tag Предшественник: линия $pred."
  if [ -n "$HANDOFF" ]; then
    # Квитанция — последним шагом приёма: по ней сторож снимает предшественника, Monitor и кроны к этому времени свои.
    tag="$tag Последним шагом приёма (после Monitor, если ты его взводишь) выполни: python3 -I $TOOLS/lineage.py ack — по этой квитанции предшественник закроется сам. В песочнице Bash ack не пройдёт (ps и ~/.claude/lineage закрыты) — запусти его с выключенной песочницей (Claude Code: dangerouslyDisableSandbox) или из окна терминала."
    if [ -n "$role" ]; then
      num="$(role_num "$role")" || die "неизвестная роль: $role ($ROLE_LIST)"
      printf 'Сборка Т3, ключ реестра %s, роль %s, наследник. Handoff: %s — прочитай его первым, сверь факты с живыми источниками (скилл successor-handoff) и действуй по нему. Предшественнику не пиши: квитанция приёма — lineage.py ack (SE-41).%s%s' "$role" "$num" "$HANDOFF" "$(alias_note "$role")" "$tag"
    else
      printf 'Наследник сессии. Handoff: %s — прочитай его первым, сверь факты с живыми источниками (скилл successor-handoff) и действуй по нему. Предшественнику не пиши: квитанция приёма — lineage.py ack (SE-41).%s' "$HANDOFF" "$tag"
    fi
    return
  fi
  num="$(role_num "$role")" || die "неизвестная роль: $role ($ROLE_LIST)"
  file="$(first_file "$role")"
  [ -f "$file" ] || die "нет пускового файла $file"
  printf 'Сборка Т3, ключ реестра %s, роль %s. Пусковой файл: %s — прочитай его первым и действуй по нему.%s%s' \
    "$role" "$num" "$file" "$(alias_note "$role")" "$tag"
}

# Вторая сессия читает пусковой файл базовой роли: в нём ключ базовой роли, а тап, work_state и метка — свои.
alias_note() {
  local role="$1" base
  base="$(role_base "$role")"
  [ "$base" != "$role" ] || return 0
  printf ' Ты — вторая сессия роли %s (роль %s): пусковой файл и геном общие с ней. Где в пусковых файлах ключ %s, бери свой ключ %s — тап Нерва, work_state, метка session, source пунктов очереди задач; подпись линзы — «(роль %s)». Списки work_state и карточки роли %s — первой сессии: карточки бери только по назначению координатора.' \
    "$base" "$(role_num "$base")" "$base" "$role" "$(role_num "$role")" "$base"
}

# Одна сессия: пусковой скрипт в $TMPDIR, затем окно терминала (или печать команды).
spawn_one() {
  local role="$1" msg tmpl line genome="" dir launcher cmd lineage out="" wid tty osa name args pane ppid server att pred
  lineage="$(child_lineage)"
  pred="$(predecessor_line "$role")"
  SPAWNED_LINE="$lineage"
  SPAWNED_TTY=""
  name="$(session_name "$role" "$lineage")"
  args="--name $(sq "$name")"
  if [ -n "$role" ]; then
    genome="$(in_tree_product "pipeline/genome/$PRODUCT_SUB$(role_base "$role").json")"
    [ -f "$genome" ] || die "нет генома $genome (build.py собирает его из roles.json)"
    args="--settings $(sq "$genome") $args"
  fi
  # Шаблон — первое сообщение с линией «-» (поколение 0) и именем <name>: без линии, хвоста линии в имени и строки
  # запуска; нет пускового файла — стоп здесь.
  tmpl="$(first_message "$role" "-" "<name>" "" "$pred")"
  line="$(launch_line "$genome" "$lineage" "$role" "$tmpl")" || die "строка запуска не собрана (launch_line.py)"
  msg="$(first_message "$role" "$lineage" "$name" "$line" "$pred")"
  # Сервер tmux не отвечает (нет tmux, LaunchAgent не поднялся) — окно Terminal, как до OPS-82 (README, PR 2 п. 4).
  if [ "$TERMINAL" = tmux ] && [ "$DRY" = 0 ] && ! python3 -I "$TOOLS/tmux_host.py" ensure >&2; then
    TERMINAL=terminal
    echo "# spawn_session: сервер tmux не отвечает — окно Terminal" >&2
  fi
  if { [ "$TERMINAL" = terminal ] || [ "$TERMINAL" = iterm ]; } && [ "$DRY" = 0 ] && ! command -v osascript >/dev/null 2>&1; then
    echo "# osascript нет (Linux/SSH) — окно не открыть, команда ниже (и без autoclose)" >&2
    TERMINAL=print
  fi
  # Своя папка 700 через mktemp: в общем /tmp предсказуемое имя дало бы чужому процессу подменить скрипт.
  dir="$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/claude-spawn.XXXXXX")" || die "mktemp не создал папку"
  launcher="$dir/${role:-successor}.sh"
  # Текст — отдельным файлом: printf %q в bash 3.2 режет кириллицу по байтам.
  printf '%s' "$msg" > "$launcher.msg"
  {
    echo '#!/bin/bash'
    # Наследник — новая сессия верхнего уровня, а не дочерняя: маркеры родителя, унаследованные через окружение
    # (запуск из вкладки, открытой самой сессией, или --terminal print в её Bash), выключают у новой сессии запись
    # транскрипта («Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker»). Без транскрипта
    # не работают хук context-threshold, Stop-typecheck, замеры eval (wake_anatomy, context_audit) и claude-mem.
    echo "unset CLAUDE_CODE_CHILD_SESSION CLAUDECODE"
    echo "export TAIBE_LINEAGE=$(sq "$lineage")"
    [ -z "$PRODUCT" ] || echo "export TAIBE_PRODUCT=$(sq "$PRODUCT")"
    # Свой claude (обёртка с --settings, например антигены для сессии без генома) — в лаунчер: окно Terminal
    # стартует с чистым окружением, и CLAUDE_BIN из вызывающего скрипта туда не доходит (06.11).
    if [ -n "${CLAUDE_BIN:-}" ]; then echo "export CLAUDE_BIN=$(sq "$CLAUDE_BIN")"; fi
    echo "cd $(sq "$CWD") || exit 1"
    # текст прочитан — папка больше не нужна: временные пусковые файлы не копятся
    echo "m=\"\$(cat $(sq "$launcher.msg"))\"; rm -rf $(sq "$dir")"
    if [ "$TERMINAL" = terminal ] && [ "$CLOSE" = on ]; then
      # Без exec: после выхода claude скрипт закрывает своё окно (06.11: 33 сессии и своп 36 из 37 ГБ — окна
      # закончившихся сессий висели с zsh). set -m — claude лидер своей группы на переднем плане, как при exec:
      # Ctrl-C и сторож retire снимают его группу. Код ≠ 0 (сбой, KILL) — окно остаётся, видна причина. Закрывает
      # отцепленный lineage.py autoclose после выхода скрипта: только окно этой линии и только если в нём один shell.
      echo "set -m"
      echo "\"\${CLAUDE_BIN:-claude}\" $args \"\$m\"; rc=\$?"
      # Код выхода — в запись линии: автоуборка закрывает только окна с кодом 0 и не раньше чем через 10 мин.
      echo "L=$(sq "$TOOLS/lineage.py")"
      echo "python3 -I \"\$L\" exited --rc \"\$rc\" >/dev/null 2>&1 </dev/null || true"
      echo "[ \"\$rc\" = 0 ] || { echo \"claude вышел с кодом \$rc — окно оставлено\"; exit \"\$rc\"; }"
      echo "echo \"claude вышел. Окно закроется через $DELAY с — Enter, чтобы оставить.\""
      echo "if read -r -t $DELAY _; then python3 -I \"\$L\" exited --rc 0 --keep >/dev/null 2>&1 </dev/null || true; echo \"окно оставлено\"; exit 0; fi"
      echo "python3 -I \"\$L\" autoclose --tty \"\$(tty)\" --pid \$\$ >/dev/null 2>&1 </dev/null || true"
      echo "exit 0"
    elif [ "$TERMINAL" = tmux ]; then
      # Окно tmux закрывается само, когда скрипт вышел (remain-on-exit off): отцепленный autoclose не нужен. Код ≠ 0,
      # Enter в отсчёте, --keep-window — вместо выхода оболочка входа: окно остаётся, причина видна.
      echo "set -m"
      echo "\"\${CLAUDE_BIN:-claude}\" $args \"\$m\"; rc=\$?"
      echo "L=$(sq "$TOOLS/lineage.py")"
      echo "python3 -I \"\$L\" exited --rc \"\$rc\" >/dev/null 2>&1 </dev/null || true"
      echo "keep() { echo \"\$1\"; exec \"\${SHELL:-/bin/sh}\" -l; }"
      echo "[ \"\$rc\" = 0 ] || keep \"claude вышел с кодом \$rc — окно оставлено\""
      if [ "$CLOSE" = on ]; then
        echo "echo \"claude вышел. Окно закроется через $DELAY с — Enter, чтобы оставить.\""
        echo "if read -r -t $DELAY _; then python3 -I \"\$L\" exited --rc 0 --keep >/dev/null 2>&1 </dev/null || true; keep \"окно оставлено\"; fi"
        echo "exit 0"
      else
        echo "keep \"claude вышел — окно оставлено (--keep-window)\""
      fi
    else
      echo "exec \"\${CLAUDE_BIN:-claude}\" $args \"\$m\""
    fi
  } > "$launcher"
  chmod 700 "$launcher"
  chmod 600 "$launcher.msg"
  cmd="/bin/bash $(sq "$launcher")"
  if [ "$TERMINAL" = print ] || [ "$DRY" = 1 ]; then
    echo "# ${role:-наследник}: вставить в новую вкладку терминала"
    echo "$cmd"
    if [ "$DRY" = 1 ]; then sed -n '2,$p' "$launcher"; cat "$launcher.msg"; echo; rm -rf "$dir"; return; fi
    record "$lineage" print "" "" "$role"
    return
  fi
  osa=0
  if [ "$TERMINAL" = tmux ]; then
    out="$(python3 -I "$TOOLS/tmux_host.py" open --product "${PRODUCT:-$(basename "$CWD")}" --name "$name" --cwd "$CWD" \
      --launcher "$launcher")" || { osa=$?; out=""; }
    if [ -z "$out" ]; then  # окна нет — ждать старта скрипта незачем
      rm -rf "$dir"
      echo "spawn_session: окно ${role:-наследника} не открылось (tmux, код $osa). Линия не записана, сторож не запущен." \
        "Вручную: тот же вызов с --terminal terminal" >&2
      SPAWN_FAILED=1
      return
    fi
  elif [ "$TERMINAL" = iterm ]; then
    osascript -e "tell application \"iTerm\" to create window with default profile command \"$cmd\"" >/dev/null || osa=$?
  else
    # id окна и tty вкладки — сразу при открытии: у окна нет tty, у вкладки нет id; по ним сторож закроет именно его.
    out="$(osascript -e 'tell application "Terminal"' -e "set t to do script \"$cmd\"" -e 'activate' \
      -e 'try' -e 'set w to first window whose tabs contains t' -e 'return ((id of w) as text) & " " & (tty of t)' \
      -e 'on error' -e 'return "- " & (tty of t)' -e 'end try' -e 'end tell')" || { osa=$?; out=""; }
  fi
  # Окно открыто, только если пусковой скрипт стартовал (SE-93). Код osascript — не признак: Terminal вернул -1712
  # (ответ не пришёл за 2 мин), окна не было, а скрипт писал «открыто» и запускал сторожа без наследника.
  if ! launcher_started "$dir"; then
    rm -rf "$dir"  # окно, открывшееся позже, не найдёт скрипт: наследника без записи линии не будет
    echo "spawn_session: окно ${role:-наследника} не открылось ($TERMINAL) — код $osa, пусковой скрипт не стартовал" \
      "за ${SPAWN_START_WAIT:-30} с. Линия не записана, сторож не запущен. Вручную: тот же вызов с --terminal print" >&2
    SPAWN_FAILED=1
    return
  fi
  [ "$osa" = 0 ] || echo "# spawn_session: открытие вернуло код $osa, но пусковой скрипт стартовал — окно открыто" >&2
  if [ "$TERMINAL" = iterm ]; then
    record "$lineage" iterm "" "" "$role"
  elif [ "$TERMINAL" = tmux ]; then
    # «окно панель tty pid-панели сервер»; второй строкой — attach, если к серверу никто не подключён.
    read -r wid pane tty ppid server <<< "$(printf '%s\n' "$out" | sed -n 1p)"
    case "$tty" in /dev/*) ;; *) tty="" ;; esac  # macOS /dev/ttysN, Linux /dev/pts/N
    record "$lineage" tmux "$wid" "$tty" "$role" "$pane" "$ppid" "$server"
    SPAWNED_TTY="$tty"
    att="$(printf '%s\n' "$out" | sed -n 2p)"
    if [ -n "$att" ] && command -v osascript >/dev/null 2>&1; then
      # Одно окно Terminal на все роли: владелец видит новую роль так же сразу, как раньше видел её окно.
      osascript -e 'tell application "Terminal"' -e "do script \"$att\"" -e 'activate' -e 'end tell' >/dev/null 2>&1 \
        || echo "# spawn_session: окно с attach не открылось — вручную: $att" >&2
    elif [ -n "$att" ]; then
      echo "# роли — окна tmux: $att" >&2
    fi
  else
    wid="${out%% *}"; tty="${out#* }"
    case "$wid" in *[!0-9]*|"") wid="" ;; esac
    case "$tty" in /dev/tty*) ;; *) tty="" ;; esac
    record "$lineage" terminal "$wid" "$tty" "$role"
    SPAWNED_TTY="$tty"
  fi
  echo "открыто: ${role:-наследник} ($name) → $launcher"
}

# Пусковой скрипт стартовал: прочитав текст, он удаляет свою папку. Ждём до SPAWN_START_WAIT с (30).
launcher_started() {
  local i=0 n=$(( ${SPAWN_START_WAIT:-30} * 2 ))
  while [ -d "$1" ]; do
    [ "$i" -lt "$n" ] || return 1
    sleep 0.5
    i=$((i + 1))
  done
}

# Запись линии (окно, tty; у tmux — ещё панель, pid пусковой оболочки, сервер) для сторожа и reap_sessions.sh.
# Сбой — предупреждение: окно уже открыто.
record() {
  python3 -I "$TOOLS/lineage.py" record --line "$1" --terminal "$2" --window-id "$3" --tty "$4" --role "$5" \
    ${PRODUCT:+--product "$PRODUCT"} ${6:+--pane "$6"} ${7:+--pane-pid "$7"} ${8:+--server "$8"} \
    || echo "# spawn_session: запись линии $1 не сохранена — окно закроется только по tty" >&2
}

# Одна роль в --launch: живую пропустить, иначе открыть и дождаться её сессии. Итог — строкой в SUMMARY.
SUMMARY="" SPAWN_FAILED=0 GATE_CLOSED=0
note() { SUMMARY="$SUMMARY$(printf '\n  %s' "$*")"; }
launch_role() {
  local r="$1" live rc got
  role_num "$r" >/dev/null || die "неизвестная роль: $r ($ROLE_LIST)"
  if [ "$FORCE" = 0 ]; then
    rc=0; live="$(python3 -I "$TOOLS/team_status.py" live --role "$r" --cwd "$CWD" ${PRODUCT:+--product "$PRODUCT"} 2>&1)" || rc=$?
    if [ "$rc" = 0 ]; then echo "жива: $r · $live"; note "$r — жива, не открывал: $live"; return; fi
    # Открывать только по явному «роли нет» (rc 3). Любой другой rc (1 — трейсбек Python, 2 — ошибка) — проверка
    # сломалась: вторая сессия той же роли хуже, чем пропуск, видный в итоге.
    if [ "$rc" != 3 ]; then echo "# $r: проверка живой роли не прошла: $live" >&2; note "$r — НЕ открыта: проверка не прошла (--force — открыть)"; return; fi
  fi
  # Пропуск (OPS-82): мало памяти или сессий Claude на Mac уже max_sessions — роль не открываем. Проверка — перед
  # каждой ролью: предыдущая уже заняла память. Сломанная проверка (rc ≠ 0 и ≠ 3) запуск не держит — только в итог.
  if [ "${SPAWN_GATE:-on}" != off ] && [ "$DRY" = 0 ] && [ "$TERMINAL" != print ]; then
    rc=0; gate="$(python3 -I "$TOOLS/team_status.py" gate 2>&1)" || rc=$?
    if [ "$rc" = 3 ]; then
      echo "# $r: $gate" >&2; note "$r — НЕ открыта: $gate (SPAWN_GATE=off — открыть всё равно)"; GATE_CLOSED=1; return
    elif [ "$rc" != 0 ]; then note "$r — пропуск не проверен: $gate"; fi
  fi
  spawn_one "$r"
  if [ "$SPAWN_FAILED" = 1 ]; then note "$r — НЕ открыта: окно не открылось (--terminal print — вручную)"; return; fi
  if [ "$TERMINAL" = print ] || [ "$DRY" = 1 ]; then note "$r — команда напечатана"; return; fi
  echo "жду сессию $r (до ${SPAWN_WAIT:-90} с)…"
  if got="$(python3 -I "$TOOLS/team_status.py" wait --role "$r" --line "$SPAWNED_LINE" --timeout "${SPAWN_WAIT:-90}" 2>&1)"; then
    note "$r — поднята: $got"
    [ "$r" != release ] || seat_control
  else
    note "$r — открыта, сессия НЕ появилась: $got"
  fi
}

# Контроль новому release (SE-155): мёртвую запись Контроля продукта заменяет lineage.py seat. Вызов из агентской
# сессии он отклоняет сам: вписывает только сторож команды или «ВКЛ». Итог — строкой в SUMMARY.
seat_control() {
  local g out
  [ -n "$PRODUCT" ] || { note "release — Контроль: продукт не известен (нет instances/), списки не меняю"; return; }
  g=$(cd "$TOOLS/../.." 2>/dev/null && pwd) || g=
  out="$(python3 -I "$TOOLS/lineage.py" seat --product "$PRODUCT" --line "$SPAWNED_LINE" --succ-tty "$SPAWNED_TTY" \
    --guard "$CWD" ${g:+--guard "$g"} 2>&1)" || true
  note "release — $(printf '%s\n' "$out" | tail -n 1)"
}

case "${TMPDIR:-}$CWD" in *\"*|*\\*) die "кавычка или обратный слэш в пути — osascript не примет" ;; esac

if [ -n "$INFO" ]; then
  [ -z "$HANDOFF" ] && [ "$LAUNCH" = 0 ] || die "--status/--stop не сочетаются с --handoff/--launch"
  exec python3 -I "$TOOLS/team_status.py" "$INFO" --cwd "$CWD" ${PRODUCT:+--product "$PRODUCT"}
elif [ -n "$HANDOFF" ]; then
  [ "$LAUNCH" = 0 ] && [ -z "$ROLES" ] || die "--handoff не сочетается с --launch/--roles"
  [ -f "$HANDOFF" ] || die "нет файла handoff: $HANDOFF"
  HANDOFF="$(cd "$(dirname "$HANDOFF")" && pwd)/$(basename "$HANDOFF")"
  # Handoff — только дельта: строки, которые наследник и так получит из CLAUDE.md и правил, стоят токенов зря.
  # Предупреждение, не стоп: handoff пишется на исходе контекста, переписывать его некогда.
  settings="$(cd "$TOOLS/../.." && pwd)/.claude/scripts/pipeline_settings.py"
  if [ -f "$settings" ] && ! python3 -I "$settings" enabled handoffDupes; then
    :  # выключено в настройках продукта (tAI-Boards → «Pipeline & evolution», handoffDupes)
  elif [ -f "$TOOLS/../evolve/dupes.py" ] && command -v python3 >/dev/null 2>&1; then
    python3 -I "$TOOLS/../evolve/dupes.py" --against-l1 "$HANDOFF" --max-waste "${SPAWN_MAX_WASTE:-300}" --top 5 >&2 \
      || echo "# spawn_session: handoff повторяет постоянный контекст — в следующий раз пиши только дельту" >&2
  fi
  # Роль сверх доли владельца (кнопка «Роли» в /queue сменила долю) наследника не открывает: доделывает сессию, метка
  # lineage.py surplus — сторож команды больше не считает её ролью и отдаёт место новой доле, автоуборка снимает её
  # после 30 мин простоя; дела — координатору продукта (решение d-team-surplus-1711). Доли — из кэша сторожа, без сети.
  # Сбой проверки — наследник как раньше. --dry-run проверку не делает, если не SPAWN_SURPLUS_CHECK=on; off — никогда.
  surplus_check="${SPAWN_SURPLUS_CHECK:-}"
  [ -n "$surplus_check" ] || { [ "$DRY" = 1 ] && surplus_check=off || surplus_check=on; }
  if [ -n "$ROLE" ] && [ -n "$PRODUCT" ] && [ "$surplus_check" = on ]; then
    rc=0
    split="$(python3 -I "${SPAWN_TEAM_PLAN:-$TOOLS/team_plan.py}" keep "$PRODUCT" "$ROLE" 2>/dev/null)" || rc=$?
    if [ "$rc" = 3 ]; then
      if [ "$RETIRE" = off ]; then  # --no-retire: роль будит координатор (скилл successor-handoff, «кэш окна»)
        echo "spawn_session: role $ROLE ($PRODUCT) is surplus over the owner split ($split, decision d-team-surplus-1711)." \
          "Do not wake it. Take its open work from the handoff $HANDOFF. The Mac closes its session after 30 min idle." >&2
      else
        echo "spawn_session: role $ROLE ($PRODUCT) is surplus over the owner split ($split, decision d-team-surplus-1711)." \
          "No successor opens. 1. Commit and push your WIP branch, then write work_state. Uncommitted files stay on disk;" \
          "this session closes after 30 min idle (a session whose folder is its own worktree stays open while the" \
          "worktree has uncommitted work). 2. Release your inbox claims (oq_agent_status release, note: to coord). 3. Do not start new work." \
          "4. Do not wait for a successor ack and do not run spawn_session.sh again. The Mac closes this session after" \
          "30 min idle." >&2
      fi
      mark=0
      [ "$DRY" = 1 ] || python3 -I "$TOOLS/lineage.py" surplus --handoff "$HANDOFF" --role "$ROLE" \
        --product "${PRODUCT_SUB%/}" --slug "$PRODUCT" >/dev/null 2>&1 || mark=$?
      if [ "$mark" = 3 ]; then
        echo "spawn_session: the coordinator already has your handoff." >&2
      elif [ "$DRY" = 0 ] && python3 -I "${SPAWN_NERVE:-$TOOLS/../nerve/nerve.py}" emit coord --product "$PRODUCT" \
        "Role $ROLE ($PRODUCT) ends: it is surplus over the owner split ($split, d-team-surplus-1711). No successor opens. 1. Read the handoff $HANDOFF. 2. Take its PRs, cards and work_state. 3. Take its owner-queue items: the Nerve also sends owner answers to them to you." \
        >/dev/null 2>&1; then
        python3 -I "$TOOLS/lineage.py" surplus --coord-done --role "$ROLE" --product "${PRODUCT_SUB%/}" \
          --slug "$PRODUCT" >/dev/null 2>&1 || true
        echo "spawn_session: the coordinator has your handoff." >&2
      elif [ "$DRY" = 0 ]; then
        echo "spawn_session: the event to coord failed. Run: python3 -I $TOOLS/../nerve/nerve.py emit coord" \
          "--product $PRODUCT \"Take the handoff $HANDOFF of surplus role $ROLE\"" >&2
      fi
      if [ "$mark" != 0 ] && [ "$mark" != 3 ] && [ "$mark" != 4 ]; then
        echo "spawn_session: the surplus mark failed ($mark). This session still counts as a role; the slot frees only" \
          "after «Разработка ВЫКЛ → ВКЛ». Tell coord." >&2
      fi
      exit 5
    fi
  fi
  spawn_one "$ROLE"
  [ "$SPAWN_FAILED" = 0 ] || exit 4  # наследника нет — предшественник остаётся, сторож не нужен
  # Предшественник уходит сам: сторож ждёт квитанцию наследника и проверяет его, модель в этом не участвует.
  if [ "$DRY" = 0 ] && [ "$RETIRE" != off ]; then
    # --guard: если предшественник — Контроль, сторож впишет наследника в список Контроля этих папок (IS-233).
    # Пустую папку не передаём: cd не вышел — пустой --guard стал бы текущей папкой.
    # Папка не нашлась — сторож не запускается вовсе (fail-closed): с неполным набором папок он снял бы
    # предшественника-Контроля, не передав Контроль в пропущенной папке.
    GUARD_TAIBE=$(cd "$TOOLS/../.." 2>/dev/null && pwd) || GUARD_TAIBE=
    if [ -z "$GUARD_TAIBE" ] || [ -z "$CWD" ]; then
      echo "# spawn_session: папка guard не найдена (tAIBE '${GUARD_TAIBE}', рабочая '${CWD}') — сторож не запущен," \
        "предшественник останется, уберёт reap_sessions.sh" >&2
    else
      python3 -I "$TOOLS/lineage.py" retire --child "$SPAWNED_LINE" ${ROLE:+--role "$ROLE"} \
        --guard "$CWD" --guard "$GUARD_TAIBE" --succ-tty "$SPAWNED_TTY" \
        || echo "# spawn_session: сторож не запущен — предшественник останется, уберёт reap_sessions.sh" >&2
    fi
  fi
elif [ "$LAUNCH" = 1 ]; then
  if [ -n "$ROLES" ]; then
    [ "$ROLES" = all ] && ROLES="$ORDER"
  else
    [ -n "$ROLE" ] || die "--launch: нужен --role KEY или --roles LIST"
    ROLES="$ROLE"
  fi
  # Весь список — до нерва и первой роли: опечатка в третьей не должна срывать запуск после двух открытых.
  for r in $(echo "$ROLES" | tr ',' ' '); do
    role_num "$r" >/dev/null || die "неизвестная роль: $r ($ROLE_LIST)"
  done
  # Сначала нерв: роли без него не получают назначений. Сбой — в итог, запуск ролей не останавливает.
  if [ "$DRY" = 1 ]; then nerve="$(python3 -I "$TOOLS/team_status.py" nerve 2>&1)" || true
  else nerve="$(python3 -I "$TOOLS/team_status.py" nerve --fix 2>&1)" || true; fi
  echo "$nerve"
  # Следующая роль — после того, как сессия предыдущей появилась (wait): окна не стартуют разом, MCP и индексация
  # не толкаются. Сессия не появилась — таймаут в итог, дальше по порядку.
  # Окно не открылось — остальные роли не открываем: Terminal завис, и каждая следующая ждала бы те же 2 мин.
  for r in $(echo "$ROLES" | tr ',' ' '); do
    launch_role "$r"
    [ "$SPAWN_FAILED" = 0 ] || { note "дальше не открывал: окно $r не открылось"; break; }
    [ "$GATE_CLOSED" = 0 ] || { note "дальше не открывал: пропуск закрыт"; break; }
  done
  echo "итог ($(basename "${MAIN:-$CWD}")):$SUMMARY"
  python3 -I "$TOOLS/team_status.py" nerve 2>&1 | sed 's/^/  /' || true
  [ "$SPAWN_FAILED" = 0 ] || exit 4
else
  die "нужен --handoff FILE или --launch (см. --help)"
fi
