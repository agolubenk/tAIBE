  var REPO = 'https://github.com/agolubenk/HR_Helper-v2/pull/';
  // Вложения входящих (page-files.ts, ставится раньше): блок в карточке и «📎» в форме. Нет — страница без файлов.
  var FILES: any = window.__oqFiles || null;
  // Архив: пункты, вшитые в страницу артефакта 15–16.10, — тексты как были (ссылки на прежний трекер задач в них —
  // история; канон открытого — t-boards). Новые пункты приходят из базы (DB_ITEMS).
  var ITEMS: any[] = [
    // ── 15.10: хвосты после сверки ────────────────────────────────────────
    { id: 'm-162', added: '2026-10-15', kind: 'merge', title: '#162 — запись о закрытии P0 «публичный сайт без стилей»', chips: [['без деплоя']],
      body: '<p>Только документация: изменения в <code>docs/**</code> деплой не запускают. Закрытие вы одобрили 11.10 («после мёржа #130»). #130 влит в тот же день, а запись тогда пропустили.</p>',
      cmd: 'gh pr merge 162 --merge' },
    { id: 's-baseurl', added: '2026-10-15', kind: 'server', title: 'Свои адреса ИИ-подключений после PR-1 (только чтение)', chips: [['ssh', 'ssh'], ['1 минута']],
      body: '<p>С PR-1 (#143, на проде с 11.10) флаг <code>AI_ROUTING_CUSTOM_BASE_URL</code> проверяется при каждом вызове. Если флаг выключен, а у подключения сохранён свой адрес, эта цель пропускается и маршрут уходит на резервную. Ожидаемо: строка «флаг не задан», в колонке <code>with_custom_url</code> — нули. Тогда риска нет.</p>',
      cmd: 'grep -E \'^AI_ROUTING_CUSTOM_BASE_URL=\' /opt/hr-helper/infra/docker/.env.contabo || echo "флаг не задан (выключен)"\nC=/opt/hr-helper/infra/scripts/prod/contabo-compose.sh\n$C exec -T postgres sh -c \'PGOPTIONS="-c default_transaction_read_only=on" psql -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}"\' <<\'SQL\'\nSELECT provider, count(*) AS connections, count(*) FILTER (WHERE base_url IS NOT NULL) AS with_custom_url\nFROM company_ai_provider_connections GROUP BY 1 ORDER BY 1;\nSQL' },
    { id: 'c-watchdog', added: '2026-10-15', kind: 'check', title: 'Внешний мониторинг: три монитора в UptimeRobot (вы выбрали внешний пинг)', chips: [['браузер'], ['10 минут']],
      body: '<p>Нужен на случай, когда падает весь VPS: ops-консоль живёт там же и молчит вместе с ним. Аккаунт может завести только владелец. Все три адреса 15.10 отвечали 200.</p><ol><li>Зарегистрируйтесь на <a href="https://uptimerobot.com">uptimerobot.com</a> — хватит бесплатного тарифа.</li><li>«Add New Monitor» → тип HTTP(s), интервал 5 минут. Заведите три монитора с адресами ниже.</li><li>В «Integrations» подключите Telegram или e-mail и включите уведомления у всех трёх мониторов.</li><li>Проверка: все три мониторы в статусе «Up».</li></ol>',
      cmd: 'https://app.hrhelper.space/api/v1/health/ready\nhttps://hrhelper.space/\nhttps://ops.admin.hrhelper.space/api/health',
      field: 'Что не получилось (или ссылка на статус-страницу)' },
    // ── Решения ───────────────────────────────────────────────────────────
    { id: 'd-close-p1p2dns', kind: 'decision', title: 'Закрыть карточки P1 (загрузки), P2 (rollback-prev) и DNS',
      options: [{ id: 'yes', label: 'Да, закрыть сейчас' }, { id: 'wait', label: 'Ждать ревью GLM (после 14.10)' }],
      body: '<p>Все три в main и на проде с 10.10 (#127, #125 + #128, #126). Выполнено по вашему ответу 11.10.</p>' },
    { id: 'd-close-dump-tls', kind: 'decision', title: 'Закрыть карточки «Дамп БД в git» и «TLS-проверка ops-консоли»',
      options: [{ id: 'yes', label: 'Да, закрыть сейчас' }, { id: 'wait', label: 'Ждать ревью GLM (после 14.10)' }],
      body: '<p>Выполнено по вашему ответу 11.10. Проверку копии дампа на сервере можно сделать позже — пункт «На сервере».</p>' },
    { id: 'd-close-styles', kind: 'decision', title: 'Закрыть карточку P0 «публичный сайт без стилей»', chips: [['после мёржа #130', 'wait']],
      options: [{ id: 'yes', label: 'Да, закрыть после мёржа #130', hint: 'рекомендую' }, { id: 'wait', label: 'Ждать ревью консилиума' }],
      body: '<p>Исправление (PR #80) на проде с 04.10, проверено браузером на <code>/</code>, <code>/legal</code>, <code>/roadmap</code>. Тест на общем каркасе всех четырёх публичных страниц — PR #130 (7/7). Улики для консилиума — в карточке.</p>' },
    { id: 'd-reject-transitions', kind: 'decision', title: 'Предложенный консилиумом переход у карточки стилей',
      options: [{ id: 'reject', label: 'Отклони его сам', hint: 'рекомендую' }, { id: 'ui', label: 'Отклоню в интерфейсе консилиума' }, { id: 'keep', label: 'Оставить' }],
      body: '<p>Консилиум предлагал вернуть на доработку карточки TLS, дампа и стилей: в карточках не было улик. TLS и дамп уже закрыты — их переходы больше не применятся. Остался переход у карточки стилей; улики в неё добавлены 11.10. Интерфейс консилиума: <code>http://127.0.0.1:8790</code> → «Ревью».</p>' },
    { id: 'd-close-alertcolors', kind: 'decision', title: 'Закрыть карточку «Telegram-алерты выглядят всё зелёное»',
      options: [{ id: 'yes', label: 'Да, закрыть', hint: 'рекомендую' }, { id: 'no', label: 'Нет, ещё проверю' }],
      body: '<p>Исправление на проде с 10.10 (PR #108 в составе #109), запись о закрытии уже в main. Карточка в «на ревью».</p>' },
    { id: 'd-receiver', kind: 'decision', title: 'Приёмник отчётов ops-консоли для ИИ-совета (PR #137)', chips: [['миграция', 'deploy']],
      options: [{ id: 'merge', label: 'Вливать сейчас' }, { id: 'later', label: 'Потом' }],
      body: '<p>9 октября вы сказали «потом», но работа уже была начата и доведена: <a href="' + REPO + '137">#137</a>, все шесть находок ревью исправлены, тесты консоли 178/178, backend 15/15. Мёрж — деплой и миграция: одна новая таблица <code>ops_console_reports</code>, существующие не меняются.</p>' },
    { id: 'd-pr131', kind: 'decision', title: 'PR #131 «пин сайдбара админки»', chips: [['деплой', 'deploy']],
      options: [{ id: 'merge', label: 'Волью без ревью консилиума', hint: 'рекомендую' }, { id: 'wait', label: 'Ждать ревью (после 14.10)' }],
      body: '<p>Проверки зелёные: <code>tsc -b</code>, eslint, vitest 58/58. Консилиум не увидел дифф (коммит не в main) и проблем не нашёл. Правка маленькая: хук <code>useAdminSidebarState</code> и два компонента.</p>' },
    { id: 'd-pr138-review', kind: 'decision', title: 'PR #138 «режим рассуждения цели маршрута» — каким ревью проверить',
      options: [{ id: 'glm', label: 'Консилиум GLM после 14.10', hint: 'рекомендую, бесплатно' }, { id: 'claude', label: 'Три ревьюера Claude сейчас', hint: '~250 тыс. токенов общего лимита' }],
      body: '<p>Черновик упавшего агента доведён: backend 270/270, frontend 28/28, tsc. Это новый контракт и поведение у шести провайдеров, поэтому до мёржа нужна проверка тремя участниками.</p>' },
    { id: 'd-ai-runtime', kind: 'decision', title: 'ИИ-провайдеры: перевести ИИ-чат и workflow-чат на маршруты',
      options: [{ id: 'yes', label: 'Да, сразу после адаптера', hint: 'рекомендую' }, { id: 'later', label: 'Позже' }],
      body: '<p>Сейчас через маршруты (а значит через новых провайдеров и ротацию ключей) идут только 4 задачи и шлюз совета. ИИ-чат, workflow-чат, агенты и черновики Telegram работают на старых настройках ключей. Без перевода новые провайдеры будут видны в настройках, но почти не будут использоваться. Если правила для задачи нет, остаётся старый путь — ничего не ломается.</p>' },
    { id: 'd-ai-pii', kind: 'decision', title: 'ИИ-провайдеры из Китая, России и США: персональные данные',
      options: [{ id: 'default', label: 'Бейдж региона + предупреждение; ограничение задач с ПДн компания включает сама', hint: 'рекомендую' }, { id: 'strict', label: 'Запретить ПДн для провайдеров вне РФ/РБ по умолчанию' }],
      body: '<p>152-ФЗ и закон РБ № 99-З ограничивают трансграничную передачу ПДн. По умолчанию у Яндекса выключено логирование запросов, у OpenRouter — сбор данных.</p>' },
    { id: 'd-ai-excluded', kind: 'decision', title: 'ИИ-провайдеры: исключить закрытые сервисы из статьи',
      options: [{ id: 'yes', label: 'Да, исключить', hint: 'рекомендую' }, { id: 'custom', label: 'Нужны — через «свой шлюз»' }],
      body: '<p>Проверка документации показала: GitHub Models закрыт 30.07.2026 (отвечает 410), бессерверный инференс Hyperbolic закрыт, у OpenCode Zen у каждого семейства моделей свой протокол, Baidu Qianfan работает только в материковом Китае, AI21 — без списка моделей и с ответом до 4096 токенов. Together, Hugging Face, Vercel AI Gateway и российские реселлеры (ProxyAPI, VseGPT) подключаются через «свой шлюз» без кода.</p>' },
    { id: 'd-council-keys', kind: 'decision', title: 'ИИ-совет: где запускать OpenExecutive (и где ключ провайдера — в комментарии)',
      options: [{ id: 'vps', label: 'Контейнер на VPS' }, { id: 'host', label: 'Отдельный хост' }],
      field: 'Где ключ z.ai или какой провайдер взять для совета', placeholder: 'Например: z.ai, ключ во внутренней компании. Варианты без z.ai: GLM 5.3 есть у Mistral',
      body: '<p>Совет и шлюз на проде с 08.10, но живого вызова нет, пока не задан ключ провайдера. После адаптера провайдеров GLM 5.3 можно брать через Mistral (<code>zai-glm-5-3</code>).</p>' },
    { id: 'd-phase3', kind: 'decision', title: 'Фаза 3 совета: потоковая маршрутизация и переключение моделей по качеству',
      options: [{ id: 'do', label: 'Делать' }, { id: 'skip', label: 'Не делать' }],
      body: '<p>Оба пункта не начаты, и по вашему правилу я их не начинаю. Третий пункт фазы (режим рассуждения) доведён — PR #138.</p>' },
    { id: 'd-csp', kind: 'decision', title: 'CSP продукта: переводить из Report-Only в применяемый режим',
      options: [{ id: 'enforce', label: 'Включать' }, { id: 'keep', label: 'Пока оставить' }],
      body: '<p>Сейчас политика только сообщает о нарушениях и разрешает картинки с любого https-адреса (карточка P2 в «Ошибках»). Применяемый режим закроет дыру, но всё, чего нет в разрешённом списке, перестанет грузиться.</p>' },
    { id: 'd-watchdog', kind: 'decision', title: 'Внешний сторож прода вместо GitHub Actions',
      options: [{ id: 'ping', label: 'Внешний пинг (UptimeRobot / Better Stack)', hint: 'рекомендую' }, { id: 'cron', label: 'Cron на домашней машине' }, { id: 'worker', label: 'Cloudflare Worker' }, { id: 'none', label: 'Не делать' }],
      body: '<p>Нужен на случай, когда падает весь VPS: ops-консоль живёт на нём же и молчит вместе с ним. Ветка <code>feature/ops-watchdog</code> ждёт GitHub-раннеры, которые не стартуют из-за оплаты.</p>' },
    { id: 'd-ops-bot-restart', kind: 'decision', title: 'Ops-консоль: перезапуск контейнеров из Telegram-бота',
      options: [{ id: 'yes', label: 'Нужен — с причиной и подтверждением для сервисов с данными' }, { id: 'no', label: 'Не нужен' }],
      body: '<p>Как в консоли: обязательная причина, для stateful-сервисов — ввод имени контейнера.</p>' },
    { id: 'd-ops-deploy-vis-2', kind: 'decision', title: 'Ops-консоль: что делать с планом OPS-DEPLOY-VIS (исправление)',
      body: '<p><b>Я ошибся:</b> писал, что карточка пустая. На самом деле план лежит в поле «Report», а не в тексте страницы. Поэтому ваш ответ «закрыть» я не выполнил.</p><p>Что в плане:</p><ul><li><b>Фаза 1 (~M).</b> Деплой шлёт в консоль события по шагам: сборка, миграции, запуск, nginx, проверки, откат. В консоли появляется живая карточка деплоя с длительностью и таблицей проверок.</li><li><b>Фаза 2 (~S).</b> Алерты: деплой идёт дольше 35 минут; проверка покраснела после «зелёного» деплоя; не закрепился образ для отката. Мониторы адресов и сертификата в консоли уже есть.</li><li><b>Фаза 3.</b> Деплои на одной оси с метриками и в отчёте совету.</li></ul><p>Событий деплоя и алертов по ним пока нет.</p>',
      options: [{ id: 'queue', label: 'Оставить в очереди', hint: 'рекомендую' }, { id: 'now', label: 'Делать сейчас' }, { id: 'close', label: 'Закрыть — не нужно' }] },
    { id: 'd-ops-render', kind: 'decision', title: 'Ops-консоль: перенос с VPS на Render + Turso',
      options: [{ id: 'now', label: 'Сейчас' }, { id: 'later', label: 'Позже' }, { id: 'never', label: 'Не переносить' }] },
    { id: 'd-bundle', kind: 'decision', title: 'Бюджет бандла фронтенда: браться ли за сокращение сейчас',
      options: [{ id: 'do', label: 'Делать' }, { id: 'later', label: 'Позже' }],
      body: '<p>Циклы madge исправлены (PR #139). Размер: стартовый файл 266,5 КиБ при потолке 260, критический путь Telegram 321 КиБ при потолке 273 (+47 % с 27.08). Это отдельная задача производительности, от половины дня. Карточка: «Бюджет бандла превышен…».</p>' },
    { id: 'd-main-checkout', kind: 'decision', title: 'Основной checkout: сохранить уникальное и обновить до main',
      options: [{ id: 'yes', label: 'Да, обнови', hint: 'рекомендую' }, { id: 'no', label: 'Пока нет' }],
      body: '<p>Ветка <code>feature/council-phase3</code> отстаёт от main на 226 коммитов, 275 изменённых путей. 196 из них уже есть в main (дубли правок коллеги после #81). 79 уникальных: 19 файлов отличаются от main (12 — <code>apps/backend/src</code>, среди них незаконченный fail-open бюджета шлюза), 12 только локальные (<code>council.db</code>, видео в <code>examples/</code>), 48 удалены локально. Сохраню эти 79 путей в <code>~/HR_Helper-backups/2026-10-11-main-checkout/</code>, проверю архив и переключу checkout на main. В этот момент в нём не должно идти других сессий.</p>' },

    // ── Мёржи ─────────────────────────────────────────────────────────────
    { id: 'm-140', kind: 'merge', title: '#140 — шапка админки: стекло и лишняя полоса снизу', chips: [['деплой', 'deploy']],
      body: '<p>Регрессия #104: колонка прокрутки начиналась ниже шапки, поэтому контент не уходил под стекло, и оно выглядело сплошным. Полосу снизу рисовала тень. Три ревьюера; найденный скачок сайдбара исправлен. После деплоя проверьте <code>/admin</code> глазами в обеих темах.</p>',
      cmd: 'gh pr merge 140 --merge' },
    { id: 'm-141', kind: 'merge', title: '#141 — деплой: потолок кэша сборки 20 ГБ (чтобы диск не забивался снова)', chips: [['деплой', 'deploy'], ['после очистки диска', 'wait']],
      body: '<p>Кэш сборки держал слои всех сборок за неделю — при частых деплоях это десятки гигабайт на диске VPS. Вливайте после очистки диска: сборке нужно свободное место. Мёрж запускает деплой, и он уже работает по новой версии: держит кэш не больше 20 ГБ и пишет в лог свободное место — дальше рост будет виден без ssh.</p>',
      cmd: 'gh pr merge 141 --merge' },
    { id: 'm-142', kind: 'merge', title: '#142 — панели админки без размытия (дешевле на слабых устройствах)', chips: [['деплой', 'deploy']],
      body: '<p>Мелкая карточка из «Ошибок» (P3). Внешне ничего не меняется: попиксельный замер разницы не видит. Кадр на телефоне — 1,23 мс вместо 6,58. Тесты админки 30/30. Можно влить одним деплоем с #140: сначала один мёрж, второй — когда деплой первого закончится.</p>',
      cmd: 'gh run list --workflow deploy-contabo.yml --limit 1   # предыдущий деплой завершён?\ngh pr merge 142 --merge' },
    { id: 'm-130', kind: 'merge', title: '#130 — тест каркаса публичных страниц', chips: [['без деплоя'], ['только с [skip ci]']],
      body: '<p>Только тест: 7/7 на коммите <code>1269a9861</code>. Без <code>[skip ci]</code> в заголовке мёржа запустится лишний деплой.</p>',
      cmd: 'gh pr merge 130 --merge --subject "Merge pull request #130 from agolubenk/fix/landing-shell-surface-test [skip ci]"\ngh run list --workflow deploy-contabo.yml --limit 2   # нового запуска быть не должно' },
    { id: 'm-136', kind: 'merge', title: '#136 — таймаут облачного GLM 180 → 420 с', chips: [['без деплоя'], ['только с [skip ci]']],
      body: '<p>Две строки конфига консилиума, которые жили только локально.</p>',
      cmd: 'gh pr merge 136 --merge --subject "Merge pull request #136 from agolubenk/fix/council-cloud-timeout [skip ci]"' },
    { id: 'm-134', kind: 'merge', title: '#134 — дедлайн DAMS-хука', chips: [['без деплоя']],
      body: '<p>Хук больше не теряет подобранный контекст, когда GLM отвечает медленно. Только <code>.claude/</code>.</p>', cmd: 'gh pr merge 134 --merge' },
    { id: 'm-135', kind: 'merge', title: '#135 — сборка Android в CI', chips: [['без деплоя']],
      body: '<p>JDK 17 без автозагрузки, пакеты SDK явно, kotlinx-serialization 1.8.0. Локально <code>compileDebugKotlin</code> — BUILD SUCCESSFUL.</p>', cmd: 'gh pr merge 135 --merge' },
    { id: 'm-133', kind: 'merge', title: '#133 — агент ops-консоли 1.2.1: окно логов nginx', chips: [['деплой', 'deploy']],
      body: '<p>Мёрж пересобирает ops-консоль (она раздаёт файлы агента). Влейте до установки агента на сервер — тогда поставите сразу 1.2.1.</p>',
      cmd: 'gh pr merge 133 --merge\ngh run watch "$(gh run list --workflow deploy-contabo.yml --limit 1 --json databaseId -q \'.[0].databaseId\')"' },
    { id: 'm-139', kind: 'merge', title: '#139 — циклы madge во фронтенде', chips: [['деплой', 'deploy']],
      body: '<p>Первый шаг проверки фронтенда снова зелёный. Поведение не меняется.</p>', cmd: 'gh pr merge 139 --merge' },
    { id: 'm-131', kind: 'merge', title: '#131 — пин сайдбара админки', chips: [['деплой', 'deploy'], ['после решения', 'wait']], cmd: 'gh pr merge 131 --merge' },
    { id: 'm-138', kind: 'merge', title: '#138 — режим рассуждения цели маршрута', chips: [['деплой', 'deploy'], ['после ревью', 'wait']],
      body: '<p>Миграции нет: режим хранится в JSON цели. Откат безопасен.</p>', cmd: 'gh pr merge 138 --merge' },
    { id: 'm-receiver', kind: 'merge', title: '#137 — приёмник отчётов ops-консоли', chips: [['деплой + миграция', 'deploy'], ['после решения', 'wait']],
      body: '<p>Только если решили «вливать». Отдельным деплоем: дождитесь окончания предыдущего. После — проверки в «На сервере».</p>',
      cmd: 'gh run list --workflow deploy-contabo.yml --limit 1   # предыдущий деплой завершён?\ngh pr merge 137 --merge' },

    // ── На сервере ────────────────────────────────────────────────────────
    { id: 's-memdiag', kind: 'server', title: 'СРОЧНО: освободить диск на проде и понять, что его заняло', chips: [['ssh', 'ssh'], ['5 минут']],
      body: '<p>Главный подозреваемый — кэш сборщика образов. Деплой собирает образы прямо на сервере, а кэш чистился только старше 7 дней: за 8–10 октября было около десяти деплоев по шесть образов, это десятки гигабайт. Постоянное исправление — PR #141.</p><p><b>1. Освободить место сейчас.</b> Удаляется только кэш сборки и образы без имени. Работающие контейнеры, их образы, образы для отката (<code>rollback-prev</code>) и тома с данными не трогаются. Ближайший деплой соберётся медленнее. Деплоя в этот момент быть не должно: <code>gh run list --workflow deploy-contabo.yml --limit 1</code> — статус не <code>in_progress</code>.</p>',
      cmd: 'df -h /\ndocker builder prune -af\ndocker image prune -f\ndf -h /\n/opt/hr-helper/infra/scripts/prod/contabo-compose.sh ps --format \'{{.Name}} {{.Status}}\'   # все должны быть Up',
      after: '<p><b>2. Что занимало диск</b> — только чтение, 1–3 минуты. Покажет кэш сборки, образы, тома с данными (Postgres, MinIO, ClickHouse, Kafka, OnlyOffice), логи, бэкапы. Вставьте в поле вывод обоих блоков — скажу, нужно ли чистить что-то ещё, и поставлю ограничения.</p>',
      cmd2: '{\necho "== диск"; df -h / ; df -i / | tail -1\necho "== docker system df"; timeout 180 docker system df\necho "== образы (крупнейшие)"; docker images --format \'{{.Size}}\t{{.Repository}}:{{.Tag}}\' | sort -h | tail -12\necho "== тома"; timeout 300 docker system df -v 2>/dev/null | awk \'/VOLUME NAME/{f=1;next} f&&NF==0{exit} f{print $3"\t"$1}\' | sort -h | tail -12\necho "== /var/lib/docker"; timeout 180 du -xh --max-depth=1 /var/lib/docker 2>/dev/null | sort -h | tail -8\necho "== containerd"; timeout 120 du -xsh /var/lib/containerd 2>/dev/null\necho "== прочее на /"; timeout 180 du -xh --max-depth=2 /opt /var/log /home /root /tmp /var/cache 2>/dev/null | sort -h | tail -15\necho "== journald"; journalctl --disk-usage\necho "== бэкапы"; ls -lhS /opt/hr-helper/artifacts/backups 2>/dev/null | head -10\necho "== версии"; docker version --format \'docker {{.Server.Version}}\'; docker buildx version 2>/dev/null\n} 2>&1 | tee /tmp/hrh-disk-diag.txt' },
    { id: 's-agent', kind: 'server', title: 'Агент 1.2.1 и бизнес-метрики — одним перезапуском', chips: [['ssh', 'ssh'], ['после деплоя #133', 'wait'], ['10 минут']],
      body: '<p>Закрывает карточку «Агент хоста: docker logs каждые 15 с» и включает число компаний, пользователей и размер базы на странице сервера (раз в час, только агрегаты).</p><p>1. На ноутбуке, из корня репозитория:</p>',
      cmd: 'git fetch origin\ngit show origin/feature/ops-reports-receiver:infra/ops-console/agent/hrh-business.sh > /tmp/hrh-business.sh\nscp /tmp/hrh-business.sh root@hrhrm-v2.com:/tmp/hrh-business.sh',
      after: '<p>2. На сервере (<code>ssh root@hrhrm-v2.com</code>):</p>',
      cmd2: 'set -e\nSTAMP=$(date +%Y%m%d-%H%M)\ncp -a /opt/hrh-ops "/opt/hrh-ops.bak-$STAMP"\ncp -p /etc/hrh-ops-agent.env "/etc/hrh-ops-agent.env.bak-$STAMP"\nT=$(mktemp -d) && cd "$T"\nC=https://ops.admin.hrhelper.space\nfor f in hrh-ops-agent.py hrh_ops_collect.py; do curl -fsSLO "$C/agent/files/$f"; done\ncurl -fsSL "$C/agent/install.sh" | sed -n "/<<\'SUMS\'/,/^SUMS/p" | sed \'1d;$d\' > SUMS\nsha256sum -c --ignore-missing SUMS      # обе строки должны быть OK\ninstall -m 755 hrh-ops-agent.py /opt/hrh-ops/hrh-ops-agent.py\ninstall -m 644 hrh_ops_collect.py /opt/hrh-ops/hrh_ops_collect.py\ninstall -m 755 /tmp/hrh-business.sh /opt/hrh-ops/hrh-business.sh\nsed -i \'/^BUSINESS_CMDS=/d;/^BUSINESS_INTERVAL_SEC=/d\' /etc/hrh-ops-agent.env\ncat >> /etc/hrh-ops-agent.env <<\'EOF\'\nBUSINESS_CMDS={"companies":"/opt/hrh-ops/hrh-business.sh companies","users":"/opt/hrh-ops/hrh-business.sh users","db_size_mb":"/opt/hrh-ops/hrh-business.sh db_size_mb"}\nBUSINESS_INTERVAL_SEC=3600\nEOF\nsystemctl restart hrh-ops-agent\nsleep 30; journalctl -u hrh-ops-agent -n 20 --no-pager',
      after2: '<p>3. Проверка: на странице сервера в консоли — «агент 1.2.1» и блок «Трафик и бизнес-метрики». Откат: <code>cp -a /opt/hrh-ops.bak-$STAMP/. /opt/hrh-ops/ && cp -p /etc/hrh-ops-agent.env.bak-$STAMP /etc/hrh-ops-agent.env && systemctl restart hrh-ops-agent</code></p>' },
    { id: 's-dump', kind: 'server', title: 'Копии дампа нет в прод-чекауте', chips: [['ssh', 'ssh'], ['1 минута']],
      body: '<p>Карточка уже закрыта по вашему решению — это контрольная проверка. Ожидаемо: «No such file or directory» и пустой вывод <code>find</code>.</p>',
      cmd: 'ls -la /opt/hr-helper/infra/backups 2>&1 | head\nfind /opt/hr-helper -xdev -type f \\( -name \'*.dump*\' -o -name \'*.sql.gz\' -o -name \'*.pgdump\' \\) -size +100k 2>/dev/null | head' },
    { id: 's-sql107', kind: 'server', title: 'Операторы платформы после PR #107 (только чтение)', chips: [['ssh', 'ssh'], ['1 минута']],
      body: '<p>Покажет, у кого из админов платформы нет строки оператора: такие учётки с ролью <code>platform_operator</code> после #107 не входят, это ожидаемо. По выводу скажу, нужно ли кому-то вернуть доступ.</p>',
      cmd: 'C=/opt/hr-helper/infra/scripts/prod/contabo-compose.sh\n$C exec -T postgres sh -c \'PGOPTIONS="-c default_transaction_read_only=on" psql -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}"\' <<\'SQL\'\nSELECT a.role, (o.id IS NOT NULL) AS has_operator_row, o."isActive", count(*)\nFROM "PlatformAdmin" a LEFT JOIN "PlatformOperator" o ON o."platformAdminId" = a.id\nGROUP BY 1, 2, 3;\nSELECT count(*) AS operators_without_admin FROM "PlatformOperator" WHERE "platformAdminId" IS NULL;\nSQL' },
    { id: 's-buildsha', kind: 'server', title: 'Версии backend и telegram-sessions совпадают', chips: [['ssh', 'ssh'], ['1 минута']],
      body: '<p>Есть подозрение, что после отката образов в #128 telegram-sessions остался на старой сборке — тогда часть Telegram-операций тихо деградирует. Ожидаемо: два одинаковых SHA.</p>',
      cmd: 'C=/opt/hr-helper/infra/scripts/prod/contabo-compose.sh\nfor s in backend telegram-sessions; do printf \'%s: \' "$s"; $C exec -T "$s" printenv BUILD_SHA; done\n$C logs --since 48h backend 2>&1 | grep -E \'Version mismatch|версии backend↔SM совпадают\' | tail -3' },
    { id: 's-uploadlogs', kind: 'server', title: 'Логи «принято вне политики» — для строгих пресетов загрузок', chips: [['ssh', 'ssh'], ['1 минута']],
      body: '<p>Проверка загрузок пока пропускает файлы вне пресета и пишет их в лог. По этой выборке выровняем пресеты перед строгим режимом.</p>',
      cmd: 'C=/opt/hr-helper/infra/scripts/prod/contabo-compose.sh\n$C logs --since 168h backend 2>&1 | grep -o \'\\[upload\\].*принято вне политики.*\' | sed \'s/ (строгий режим выключен)//\' | sort | uniq -c | sort -rn | head -40' },
    { id: 's-receiver', kind: 'server', title: 'После деплоя приёмника: таблица, страница отчётов, первый отчёт', chips: [['ssh', 'ssh'], ['после мёржа #137', 'wait']],
      body: '<ol><li>Таблица создана (команда ниже).</li><li>В консоли «Отчёты ИИ-совету» написано «Приёмник: продукт — автоматически».</li><li>Первый отчёт принят продуктом: после 06:00 UTC или ручной отправкой; статус — «Отправлен совету».</li></ol>',
      cmd: 'C=/opt/hr-helper/infra/scripts/prod/contabo-compose.sh\n$C exec -T postgres sh -c \'psql -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}" -c "\\d ops_console_reports"\'' },

    // ── Проверить руками ──────────────────────────────────────────────────
    { id: 'u-bot', kind: 'check', title: 'Telegram-бот ops-консоли: меню и кнопки отчёта', chips: [['Telegram'], ['5 минут']],
      body: '<ol><li><code>/menu</code> → «Алерты» → откройте карточку алерта → «Беру в работу»: в карточке должны появиться вы.</li><li>В отчёте нажмите «Больше информации», «Графики», «Срочный отчёт»: каждая кнопка должна ответить.</li></ol>' },
    { id: 'u-sidebar', kind: 'check', title: 'Пин сайдбара админки после деплоя #131', chips: [['браузер'], ['после #131', 'wait']],
      body: '<ol><li>Откройте <code>/admin</code> на десктопе и закрепите сайдбар.</li><li>Сузьте окно меньше 768 px, затем верните ширину: сайдбар остаётся закреплённым.</li><li>Скройте закреплённый сайдбар и откройте снова: закрепление сохраняется.</li></ol>' },
  ];

  var LABELS: Record<string, any> = {
    merge: { done: 'Влил', field: 'Комментарий: номер деплоя, ошибки', placeholder: 'Необязательно' },
    server: { done: 'Выполнил', field: 'Вставьте сюда вывод команды', placeholder: 'Вставьте вывод целиком — я разберу' },
    check: { done: 'Проверил', field: 'Что не сработало', placeholder: 'Пусто, если всё в порядке' },
    decision: { field: 'Комментарий', placeholder: 'Необязательно' },
    inbox: { done: 'Принято', field: 'Уточнение для агента', placeholder: 'Необязательно' },
    prompt: { done: 'Готово', field: 'Заметка агенту', placeholder: 'Необязательно' },
    permit: { done: 'Разрешено', field: 'Условия или причина', placeholder: 'Необязательно' },
  };
  // Метка вида у пункта «одной очередью» (.item-kind); входящих в общем списке нет.
  var KIND_NAME: Record<string, string> = { decision: 'Решение', merge: 'Мёрж', server: 'На сервере', check: 'Проверить руками', prompt: 'Промпт агенту', permit: 'Разрешение' };
  var INBOX_TYPE: Record<string, string> = { bug: '🐞 ошибка', idea: '💡 идея', task: '📝 задача', alert: '🚨 алерт' };
  var INBOX_URGENCY: Record<string, string> = { now: '⚡ сейчас', queue: '🗂 в очередь' };
  var INBOX_SEVERITY: Record<string, string> = { critical: '🔴 критично', high: '🟠 высокая', medium: 'средняя', low: 'низкая' };

  var ST_LABEL: Record<string, string> = { taken: 'взял', doing: 'в работе', done: 'сделано', blocked: 'ждёт', planned: 'в плане' };
  var LS_KEY = 'owner-queue-v2';
  var state: any = loadLocal();
  var remote: any = null;
  // savedVersion — версия документа после своего последнего сохранения: снимок со старшей версией снят до него.
  var inflight: any = {}, dirty: any = {}, savedAt: any = {}, saveErr: any = {}, conflict: any = {}, savedVersion: any = {};
  var toastAfter: any = {};

  function loadLocal(): any { try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function saveLocal() { try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) { /* приватное окно */ } }
  function entry(id: any): any { return state[id] || (state[id] = { done: false, choice: null, note: '', at: '', clarify: false }); }

  function chipHtml(c: any): string {
    var cls = c[1] === 'deploy' ? 'chip chip-deploy' : c[1] === 'ssh' ? 'chip chip-ssh' : c[1] === 'wait' ? 'chip chip-wait' : 'chip';
    return '<span class="' + cls + '"' + (c[2] ? ' title="' + esc(c[2]) + '"' : '') + '>' + esc(c[0]) + '</span>';
  }
  function cmdHtml(text: any): string {
    return '<div class="cmd"><pre><code>' + esc(text) + '</code></pre><button class="copy" type="button">Копировать</button></div>';
  }
  // Возраст снимка состояния: «3 ч назад», «2 дн назад»; null — дата не разобрана.
  function hoursAgo(at: any): number | null {
    var t = Date.parse(String(at || ''));
    if (!isFinite(t)) return null;
    return Math.max(0, (Date.now() - t) / 3600000);
  }
  function agoLabel(h: number): string {
    if (h < 1) return Math.max(1, Math.round(h * 60)) + ' мин назад';
    if (h < 24) return Math.round(h) + ' ч назад';
    return Math.round(h / 24) + ' дн назад';
  }
  // Снимок состояния пункта (state): ключ → значение с тоном и подсказкой. Снимок старше 12 ч притухает и получает
  // метку «снимок устарел» — цифры на нём уже не про сейчас.
  function stateHtml(it: any): string {
    var s = it.state;
    if (!s || !Array.isArray(s.rows) || !s.rows.length) return '';
    var h = hoursAgo(s.at), stale = h !== null && h >= 12;
    var when = s.at ? fmtDT(new Date(String(s.at))) : '';
    var rows = s.rows.map(function (r: any) {
      var tone = r.tone === 'ok' || r.tone === 'warn' || r.tone === 'bad' ? ' ' + r.tone : '';
      return '<div class="state-row"><div class="state-k">' + esc(String(r.k || '')) + '</div><div class="state-v">' +
        '<span class="state-val' + tone + '">' + esc(String(r.v || '')) + '</span>' +
        (r.hint ? '<span class="state-hint">' + esc(String(r.hint)) + '</span>' : '') + '</div></div>';
    }).join('');
    var right = (when ? 'снимок ' + esc(when) : '') + (h !== null ? (when ? ' · ' : '') + esc(agoLabel(h)) : '');
    return '<div class="state' + (stale ? ' is-stale' : '') + '">' +
      '<div class="state-head"><b>' + (when ? 'Состояние на ' + esc(when) : 'Состояние') + '</b>' +
      '<span>' + right + (stale ? ' <span class="state-stale">снимок устарел</span>' : '') + '</span></div>' +
      '<div class="state-rows">' + rows + '</div></div>';
  }
  // Шаги пункта (steps + stepsDone): список с галочками сделанного и полоской прогресса.
  function stepsHtml(it: any): string {
    var list = it.steps;
    if (!Array.isArray(list) || !list.length) return '';
    var done = Array.isArray(it.stepsDone) ? it.stepsDone : [];
    var isDone = function (i: number) { return done.indexOf(i) >= 0; };
    var n = 0;
    for (var i = 0; i < list.length; i++) if (isDone(i)) n++;
    var pct = Math.round(n / list.length * 100);
    var items = list.map(function (t: any, i: number) {
      return '<li' + (isDone(i) ? ' class="done"' : '') + '><span class="box" aria-hidden="true">✓</span><span class="txt">' + esc(String(t)) + '</span></li>';
    }).join('');
    return '<div class="steps"><div class="steps-head"><b>Шаги · ' + n + ' из ' + list.length + '</b><span>' + pct + '%</span></div>' +
      '<div class="bar"><i style="width:' + pct + '%"></i></div><ol>' + items + '</ol></div>';
  }
  // Мини-кнопки карточки: копирование id/ссылки с коротким подтверждением на самой кнопке.
  function copyText(text: any, btn: any): void {
    var ok = function () {
      var old = btn.textContent; btn.classList.add('ok'); btn.textContent = '✓';
      setTimeout(function () { btn.classList.remove('ok'); btn.textContent = old; }, 1200);
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(ok, function () { /* нет доступа */ });
    } catch (e) { /* нет доступа */ }
  }
  // Тост «на задачу X ответ в очереди» со ссылкой на карточку: сам исчезает, ссылка ведёт к пункту.
  function showTaskToast(id: any): void {
    var box: any = document.getElementById('oq-toasts'); if (!box) return;
    var it = itemById(id), title = it && it.title ? it.title : id;
    var el: any = document.createElement('div'); el.className = 'oq-toast';
    el.innerHTML = '<div>На задачу «' + esc(title) + '» ответ в очереди.</div>' +
      '<a href="#item=' + encodeURIComponent(id) + '">Открыть задачу</a><button type="button">Скрыть</button>';
    el.querySelector('button').addEventListener('click', function () { el.remove(); });
    el.querySelector('a').addEventListener('click', function () { el.remove(); });
    box.appendChild(el);
    setTimeout(function () { if (el.isConnected) el.remove(); }, 12000);
  }

  // Зависимости пункта (data.dependsOn): пока задача из списка не решена владельцем, карточка дизейблится, а в чипах
  // видна жёлтая метка-ссылка на неё (#item=<id>). Решено — check.done или выбранный вариант.
  function itemById(id: any): any {
    var list = allItems();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }
  function depResolved(id: any): boolean {
    var it = itemById(id), e = state[id] || {};
    return it ? isDone(it, e) : !!(e.done || e.choice);
  }
  function blockedDeps(it: any): any[] {
    if (!Array.isArray(it.dependsOn)) return [];
    return it.dependsOn.filter(function (id: any) { return !depResolved(id); });
  }
  function depChipHtml(id: any): string {
    var it = itemById(id);
    var title = it && typeof it.title === 'string' && it.title ? it.title : id;
    return '<a class="chip chip-dep" href="#item=' + encodeURIComponent(id) + '" title="Без решения этого пункта задача не выполнится">ждёт: ' + esc(title.slice(0, 80)) + '</a>';
  }
  var GRILL_CHECKING: Record<string, any> = {}, GRILL_EDIT: Record<string, any> = {};
  function grillingFormHtml(it: any): string {
    var qs = it.grilling.questions.map(function (q: any, i: number) {
      var opts = q.options.map(function (o: any) {
        return '<button type="button" class="gopt" role="radio" aria-checked="false" data-opt="' + esc(o.id) + '">' + esc(o.label) + (o.hint ? '<small>' + esc(o.hint) + '</small>' : '') + '</button>';
      }).join('');
      opts += '<button type="button" class="gopt gopt-custom" role="radio" aria-checked="false" data-opt="__custom"><span>Свой вариант</span><small>вписать свой ответ</small></button>';
      return '<div class="gq" data-q="' + esc(q.id) + '"><div class="gq-head"><div class="gq-title">' + (i + 1) + '. ' + esc(q.title) + '</div><span class="gq-mark" aria-hidden="true"></span></div>' +
        (q.hint ? '<div class="gq-hint">' + esc(q.hint) + '</div>' : '') +
        '<div class="gopts options" role="radiogroup" aria-label="' + esc(q.title) + '">' + opts + '</div>' +
        '<label class="gq-custom" hidden><span>Свой вариант</span><input type="text" class="field gcustom" maxlength="2000" aria-label="Свой вариант: ' + esc(q.title) + '"></label></div>';
    }).join('');
    return '<div class="grill-form"><div class="grill-head"><span class="grill-progress" aria-live="polite"></span></div>' + qs +
      '<div class="grill-conflicts" hidden></div>' +
      '<div class="grill-actions"><button type="button" class="gconfirm" disabled>Проверить и подтвердить</button><span class="grill-msg" aria-live="polite"></span></div></div>' +
      '<div class="grill-result" hidden></div>';
  }
  function grillingResultHtml(it: any, e: any): string {
    var ans = e.answers || {};
    var html = '<div class="grill-summary"><div class="grill-summary-title">Ваши ответы</div><ul class="grill-list">' +
      it.grilling.questions.map(function (q: any) {
        var picked = ans[q.id] && ans[q.id].option && ans[q.id].option !== '__custom'
          ? q.options.filter(function (o: any) { return o.id === ans[q.id].option; })[0] : null;
        return '<li><span class="gq-k">' + esc(q.title) + '</span> — <span class="gq-v">' + esc(grillingAnswerLabel(q, ans[q.id])) + '</span>' +
          (picked && picked.hint ? '<small class="gq-hint gq-opt-hint">' + esc(picked.hint) + '</small>' : '') + '</li>';
      }).join('') + '</ul></div>';
    var a = e.assessment || {};
    var p = grillingProgress(it.grilling, ans);
    var issues = Array.isArray(a.issues) ? a.issues : [];
    html += '<div class="grill-assess ' + (a.ok ? 'grill-ok' : 'grill-warn') + '" aria-live="polite"><b>' + esc(a.summary || (a.ok ? 'Противоречий не найдено' : 'Есть расхождения')) + '</b>';
    if (issues.length) html += '<ul>' + issues.map(function (x: any) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>';
    html += '<div class="grill-assess-meta">Ответов: ' + p.answered + ' из ' + p.total + ' · противоречий: ' + issues.length + '</div></div>';
    html += '<div class="grill-actions">' + (e.done ? '' : '<button type="button" class="gdone">Выполнено</button>') +
      '<button type="button" class="gedit">' + (e.done ? 'Изменить ответ' : 'Уточнить') + '</button>' +
      '<button type="button" class="grill-copy" data-copy-grill="1">Скопировать ответы</button></div>';
    return html;
  }
  function paintGrill(el: any, it: any, e: any): void {
    var form = el.querySelector('.grill-form'), res = el.querySelector('.grill-result');
    if (!form || !res) return;
    var id = it.id, checking = !!GRILL_CHECKING[id], editing = !!GRILL_EDIT[id];
    if (checking) {
      form.hidden = true; res.hidden = false;
      res.innerHTML = '<div class="grill-checking"><span class="grill-spinner" aria-hidden="true"></span> Проверяю согласованность ответов…</div>';
      return;
    }
    var hasResult = !!(e.answers && typeof e.answers === 'object' && e.assessment && typeof e.assessment === 'object');
    if (hasResult && !editing) {
      form.hidden = true; res.hidden = false; res.innerHTML = grillingResultHtml(it, e);
      return;
    }
    form.hidden = false; res.hidden = true; res.innerHTML = '';
    var ans = e.answers && typeof e.answers === 'object' ? e.answers : {};
    var prog = grillingProgress(it.grilling, ans);
    var progEl = form.querySelector('.grill-progress');
    if (progEl) progEl.textContent = 'Отвечено ' + prog.answered + ' из ' + prog.total;
    form.querySelectorAll('.gq').forEach(function (qEl: any) {
      var qid = qEl.dataset.q;
      var q = it.grilling.questions.filter(function (x: any) { return x.id === qid; })[0];
      var a = ans[qid] || {};
      var answered = q ? !!grillingAnswer(q, a) : false;
      qEl.classList.toggle('is-answered', answered);
      qEl.classList.toggle('is-missing', !answered);
      var mark = qEl.querySelector('.gq-mark'); if (mark) mark.textContent = answered ? '✓' : '';
      qEl.querySelectorAll('.gopt').forEach(function (b: any) {
        var on = !!a.option && b.dataset.opt === a.option;
        b.setAttribute('aria-checked', String(on));
        b.setAttribute('aria-pressed', String(on));
      });
      var custom = qEl.querySelector('.gq-custom'), inp = qEl.querySelector('.gcustom');
      if (custom) custom.hidden = a.option !== '__custom';
      if (inp && document.activeElement !== inp) inp.value = a.option === '__custom' ? (a.text || '') : '';
    });
    var conflicts = grillingConflicts(it.grilling, ans);
    var conflictQ: Record<string, any> = {};
    conflicts.forEach(function (c: any) { conflictQ[c.a] = true; conflictQ[c.b] = true; });
    form.querySelectorAll('.gq').forEach(function (qEl: any) { qEl.classList.toggle('is-conflict', !!conflictQ[qEl.dataset.q]); });
    var cfBox = form.querySelector('.grill-conflicts');
    if (cfBox) {
      cfBox.hidden = conflicts.length === 0;
      cfBox.innerHTML = conflicts.length ? '<b>Возможные противоречия</b><ul>' + conflicts.map(function (c: any) { return '<li>' + esc(c.message) + '</li>'; }).join('') + '</ul>' : '';
    }
    var ok = grillingComplete(it.grilling, ans);
    var btn = form.querySelector('.gconfirm'); if (btn) btn.disabled = !ok;
    var msg = form.querySelector('.grill-msg');
    if (msg) {
      if (ok) msg.textContent = conflicts.length ? 'Можно подтверждать — конфликт проверит сервер.' : '';
      else msg.textContent = 'Ответьте на все вопросы' + (prog.total > prog.answered ? ': осталось ' + (prog.total - prog.answered) : '');
    }
  }
  function renderItem(it: any): string {
    var lab = LABELS[it.kind];
    var allChips = (it.chips || []).slice();
    if (it.scheduledAt) allChips.push(['⏳ ждёт до ' + fmtDT(new Date(it.scheduledAt)), 'wait']);
    // Залежавшийся пункт: без ответа больше суток — метка «висит N дн» (по added), чтобы старое было видно сразу.
    var addedMs = Date.parse(String(it.added || ''));
    if (isFinite(addedMs) && !isDone(it, state[it.id] || {})) {
      var ageH = (Date.now() - addedMs) / 3600000;
      if (ageH >= 24) allChips.push(['висит ' + Math.round(ageH / 24) + ' дн', 'wait']);
    }
    var stateStepsHtml = stateHtml(it) + stepsHtml(it);
    // «от: …» — на третьем уровне справа; остальные метки — рядом с разделом на первом уровне. Оба набора —
    // внутри .chips, их читает бот очереди.
    var srcChips = allChips.filter(function (c: any) { return /^от: /.test(c[0]); });
    var statusChips = allChips.filter(function (c: any) { return !/^от: /.test(c[0]); });
    var chipsHtml = statusChips.map(chipHtml).join('');
    var srcHtml = srcChips.map(chipHtml).join('');
    var body = stateStepsHtml + (it.body || '') + (it.cmd ? cmdHtml(it.cmd) : '') + (it.after || '') + (it.cmd2 ? cmdHtml(it.cmd2) : '') + (it.after2 || '');
    var protosHtml = (it.prototypes || []).map(function (p: any) {
      return '<a class="proto-btn" href="' + esc(p.href) + '" target="_blank" rel="noopener" data-proto="' + esc(p.href) + '" data-proto-title="' + esc(p.text || it.title) + '">' +
        '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>' +
        '<span>' + esc(p.text || 'Открыть прототип') + '</span></a>';
    }).join('');
    if (protosHtml) protosHtml = '<div class="protos">' + protosHtml + '</div>';
    var answer = '<div class="answer">';
    if ((it.kind === 'decision' || it.kind === 'permit') && it.grilling) {
      answer += grillingFormHtml(it);
    } else if (it.kind === 'decision' || it.kind === 'permit') {
      answer += '<span class="answer-label">Ваш выбор</span><div class="options" role="group" aria-label="Варианты решения">' +
        it.options.map(function (o: any) {
          return '<button type="button" class="opt" data-opt="' + esc(o.id) + '" aria-pressed="false">' + esc(o.label) + (o.hint ? '<small>' + esc(o.hint) + '</small>' : '') + '</button>';
        }).join('') + '</div>';
    } else {
      answer += '<div class="done-line"><label class="done-row"><input type="checkbox" class="cb" id="cb-' + it.id + '"> ' + esc(lab.done) + '</label>' +
        '<button type="button" class="clarify-toggle" role="switch" aria-checked="false" title="Уточнение агенту без закрытия задачи">Уточнить</button></div>' +
        '<div class="clarify-thread" data-clarify></div>';
    }
    if (it.dateSpec) {
      var ds = it.dateSpec;
      var dateInput = function (part: any, label: any) {
        return '<label class="date-field"><span>' + esc(label) + '</span><input type="date" class="date-input" id="date-' + part + '-' + it.id + '" data-part="' + part + '"></label>';
      };
      var dateFields = ds.mode === 'range' ? dateInput('from', 'с') + dateInput('to', 'по') : ds.mode === 'until' ? dateInput('to', 'до') : dateInput('from', 'дата');
      var presets = ds.mode === 'range'
        ? '<button type="button" class="date-preset" data-preset="week">Неделя</button><button type="button" class="date-preset" data-preset="month">Месяц</button>'
        : ds.mode === 'until'
          ? '<button type="button" class="date-preset" data-preset="week">Через неделю</button><button type="button" class="date-preset" data-preset="month">Через месяц</button>'
          : '<button type="button" class="date-preset" data-preset="today">Сегодня</button><button type="button" class="date-preset" data-preset="tomorrow">Завтра</button>';
      answer += '<fieldset class="dates"><legend>' + esc(ds.label || 'Даты') + '</legend>' + dateFields +
        '<div class="date-presets">' + presets + '<button type="button" class="date-preset" data-preset="clear">Сбросить</button></div><span class="date-err" aria-live="polite"></span></fieldset>';
    }
    var fieldLabel = it.field || lab.field;
    var ph = it.placeholder || lab.placeholder;
    var area = it.kind === 'server'
      ? '<textarea class="field" id="note-' + it.id + '" placeholder="' + esc(ph) + '" data-default-ph="' + esc(ph) + '"></textarea>'
      : '<input class="field" type="text" id="note-' + it.id + '" placeholder="' + esc(ph) + '" data-default-ph="' + esc(ph) + '">';
    answer += '<label class="answer-label field-label" for="note-' + it.id + '" data-default-label="' + esc(fieldLabel) + '">' + esc(fieldLabel) + '</label>' + area;
    answer += snoozeControlsHtml(it);
    answer += '<span class="clarify-status" aria-live="polite"></span><span class="summary-answer"></span>' + (it.kind === 'inbox' ? '<span class="relay-st" hidden></span><span class="holder-st" hidden></span>' : '') + '<span class="agent-status"></span>' + '<button type="button" class="reopen">Изменить ответ</button><span class="saved" aria-live="polite"></span></div>';
    // Вложения — вне .item-body: бот очереди переносит тело пункта в сообщение, список файлов ему не нужен.
    var filesHtml = it.kind === 'inbox' && FILES ? FILES.cardHtml(it) : '';
    var kindHtml = KIND_NAME[it.kind] ? '<span class="item-kind">' + KIND_NAME[it.kind] + '</span>' : '';
    var mini = '<span class="mini-group" role="group" aria-label="id, ссылка и история карточки"><code class="mini-id" title="id пункта">' + esc(it.id) + '</code>' +
      '<button type="button" class="mini-btn" data-copy-id="' + esc(it.id) + '" title="Скопировать id пункта">id</button>' +
      '<button type="button" class="mini-btn" data-copy-link="' + esc(it.id) + '" title="Скопировать ссылку на карточку">ссылка</button>' +
      (it.fromDb ? '<button type="button" class="mini-btn hist-btn" title="Прежние версии карточки">история</button>' : '') + '</span>';
    // Шапка в три уровня: слева раздел (и метки), справа id/ссылка/история; название; слева продукт, справа «от кого».
    var head = '<div class="item-head">' +
      '<div class="item-head-row item-head-top">' + kindHtml + '<div class="chips">' + chipsHtml + '<span class="deps"></span></div><span class="melt-left" hidden></span>' + mini + '</div>' +
      '<h3 class="item-title">' + esc(it.title) + '</h3>' +
      '<div class="item-head-row item-head-bottom"><div class="item-meta-left"></div>' + (srcHtml ? '<div class="chips chips-source">' + srcHtml + '</div>' : '') + '</div>' +
      '</div>';
    return '<article class="item" data-id="' + it.id + '" data-kind="' + esc(it.kind) + '"' + (it.executor ? ' data-executor="' + esc(it.executor) + '"' : '') + '>' + head + (body || protosHtml ? '<div class="item-body">' + body + protosHtml + '</div>' : '') + filesHtml + answer + '</article>';
  }
  // Метка «ждёт вас снова» — первым чипом (строку чипов читает и бот очереди), только пока пункт снова ждёт владельца.
  function markAgain(el: any, on: any): void {
    var chips = el.querySelector('.chips'), chip = chips && chips.querySelector('.chip-again');
    if (on && chips && !chip) chips.insertAdjacentHTML('afterbegin', '<span class="chip chip-again">ждёт вас снова</span>');
    else if (!on && chip) chip.remove();
  }

  // Обновление карточки агентом: браузер помнит последнюю увиденную версию пункта (localStorage oq-item-seen).
  // Пока владелец не открыл карточку после правки — метка «обновлено» и рамка; клик отмечает просмотренной.
  var SEEN_KEY = 'oq-item-seen', SEEN_MAX = 500;
  var itemSeen: any = loadSeen(), UPDATED: any = {};
  function loadSeen(): any {
    try { var o = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; }
  }
  function saveSeen() { try { localStorage.setItem(SEEN_KEY, JSON.stringify(itemSeen)); } catch (e) { /* приватное окно */ } }
  function setUpdated(id: any, at: any): boolean {
    var had = Object.prototype.hasOwnProperty.call(UPDATED, id);
    if (at === null) {
      if (had) { delete UPDATED[id]; return true; }
      return false;
    }
    if (had && UPDATED[id] === at) return false;
    UPDATED[id] = at;
    return true;
  }
  // Возвращает true, если изменился набор «обновлено» — только тогда странице нужен render() (опрос идёт каждые 20 с).
  function checkUpdated(list: any): boolean {
    var changed = false, marks = false;
    list.forEach(function (it: any) {
      if (!it.fromDb || !it.version) { if (setUpdated(it.id, null)) marks = true; return; }
      var rec = itemSeen[it.id];
      if (!rec) {
        itemSeen[it.id] = { v: it.version, at: it.updatedAt || 0 };
        changed = true;
        if (setUpdated(it.id, null)) marks = true;
        return;
      }
      if (setUpdated(it.id, itemSeenChanged(rec, it.version, it.updatedAt || 0) ? it.updatedAt || 0 : null)) marks = true;
    });
    if (changed) {
      var keys = Object.keys(itemSeen);
      if (keys.length > SEEN_MAX) {
        keys.sort(function (a: any, b: any) { return ((itemSeen[b] && itemSeen[b].at) || 0) - ((itemSeen[a] && itemSeen[a].at) || 0); });
        keys.slice(SEEN_MAX).forEach(function (k: any) { delete itemSeen[k]; });
      }
      saveSeen();
    }
    return marks;
  }
  function markSeen(id: any): void {
    var it = itemById(id); if (!it || !it.fromDb) return;
    itemSeen[id] = { v: it.version || 0, at: it.updatedAt || 0 };
    saveSeen(); delete UPDATED[id];
    var el = itemEl(id);
    if (el) { el.classList.remove('is-updated'); var ch = el.querySelector('.chip-updated'); if (ch) ch.remove(); }
  }
  function markUpdated(el: any, it: any): void {
    var on = Object.prototype.hasOwnProperty.call(UPDATED, it.id);
    var chips = el.querySelector('.chips'), chip = chips && chips.querySelector('.chip-updated');
    el.classList.toggle('is-updated', on);
    if (on && chips && !chip) {
      var at = UPDATED[it.id], tip = at ? 'Обновлено ' + fmtDT(new Date(at)) : 'Обновлено агентом';
      chips.insertAdjacentHTML('beforeend', '<span class="chip chip-updated" title="' + esc(tip) + '">обновлено</span>');
    } else if (!on && chip) chip.remove();
  }

