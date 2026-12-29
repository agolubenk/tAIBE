#!/bin/bash
# Вспомогательные функции пуска роли (spawn_session.sh): ключ роли и база второй сессии, линия потомка,
# строка запуска, имя сессии, первое сообщение, примечание второй сессии (SE-190: файл больше 500 строк).
# Подключается через `. "$TOOLS/spawn_lib.sh"` после разбора аргументов; глобалы — из spawn_session.sh.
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
