/**
 * Мёрж и деплой из очереди задач (веб /queue и Telegram-бот очереди). Гарантии:
 *  - вливается только то, что одобрил «Контроль»: полный SHA головы (`sha`) и база PR (`base`) в пункте мёржа.
 *    Вердикта нет — кнопка неактивна, сервер отказывает; голова или база PR сменились после вердикта — отказ до
 *    нового вердикта (одна и та же голова в PR на склейку и в PR на main — разные вливания);
 *  - вливается ровно тот head SHA, который показали владельцу (GitHub сам откажет, если ветку допушили);
 *  - [skip ci] — из пункта (deploy: 'skip', команда мёржа или subject с [skip ci], [ci skip], [no ci], [skip actions],
 *    [actions skip]); иначе мёрж в main запускает деплой прода, и заголовок с текстом коммита уходят явно, без этих меток;
 *  - способ (merge|squash) и заголовок коммита — из пункта (mergeMethod, subject) или его команды (--squash, --subject);
 *  - исполнитель (executor): при 'agent' кнопку «Влить» не показывают, а POST /merge отказывает — двойного мёржа нет;
 *  - PR другого репозитория (поле repo, -R, URL PR или GH_REPO в команде) вливается в свой репозиторий тем же токеном;
 *    не хватило прав — 404/409 с готовой командой `cd <папка репо> && gh pr merge …` (без «влейте сами в терминале»);
 *    команду, которую консоль не повторит как терминал (cd, $(…), rebase, флаг без значения), — 409 с этой командой;
 *  - POST /merge несёт версию пункта с экрана подтверждения: пункт меняли после показа — 409;
 *  - пока идёт деплой, мёрж с деплоем запрещён: влитые подряд схлопнулись бы в один деплой;
 *  - не чаще одного мёржа за 30 с на консоль; каждое действие — в журнал очереди.
 * Токен — отдельный от токена опроса деплоев (Настройки → GitHub): fine-grained, только этот репозиторий,
 * contents/pull_requests/actions на запись. Выставляется CLI: `npm run oq -- merge-token`.
 */
import { z } from 'zod'
import { getGithubSettings } from '../settings/store'
import { decryptSecret } from '../lib/crypto'
import { httpRequest } from '../lib/http'
import { apiError } from '../http-types'
import { oqWrite } from './oq-write'
import { ghMergeCommand, looseRepos, mergeFlags } from './merge-cmd'
import { DEFAULT_PRODUCT, listProducts } from './products'
import { eventAfterJson, getDoc, logEvent, writeDocIn, type Actor } from './store'

export interface GithubResponse {
  status: number
  text: string
}
type Transport = (method: 'GET' | 'POST' | 'PUT', path: string, token: string, body?: unknown) => Promise<GithubResponse>

const realTransport: Transport = async (method, path, token, body) => {
  const res = await httpRequest(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    timeoutMs: 20_000,
    maxBytes: 1024 * 1024,
  })
  return { status: res.status, text: res.text }
}
let transport: Transport = realTransport
const MERGE_GAP_MS = 30_000
let lastMergeAt = 0
// Мёрж идёт (Q-35): занимается синхронно сразу после проверки интервала, до первого await, — второй POST, пришедший,
// пока первый ждёт GitHub (двойной клик, страница и бот), получает 429. Консоль — один процесс на базу (changes.ts).
let mergeInFlight = false

/** Подмена транспорта в тестах; заодно сбрасывает паузу между мёржами, чтобы тесты не зависели от порядка. */
export function setGithubTransportForTests(t: Transport | null): void {
  transport = t ?? realTransport
  lastMergeAt = 0
  mergeInFlight = false
}

const prSchema = z.object({
  number: z.number(),
  title: z.string(),
  state: z.string(),
  merged: z.boolean().optional(),
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().optional(),
  html_url: z.string(),
  head: z.object({ sha: z.string(), ref: z.string() }),
  base: z.object({ ref: z.string() }),
})
const runsSchema = z.object({ workflow_runs: z.array(z.object({ status: z.string().nullable() })) })

export interface MergePlan {
  pr: number | null
  skipCi: boolean
  deploys: boolean
  /** Голова PR, одобренная «Контролем» (поле `sha` пункта); null — вердикта нет. */
  approvedSha: string | null
  /** База PR, для которой дан вердикт (поле `base` пункта); null — вердикта нет. */
  approvedBase: string | null
  /** Репозиторий PR (`owner/name`) из поля `repo` или `-R` команды; null — репозиторий из настроек консоли. */
  repo: string | null
  /** Способ мёржа: поле `mergeMethod` или `--squash` команды; по умолчанию merge. */
  method: 'merge' | 'squash'
  /** Заголовок коммита: поле `subject` или `--subject` команды; null — заголовок GitHub по способу. */
  subject: string | null
  /** Кто вливает пункт: поле `executor`; нет поля — владелец. При agent кнопки нет, POST /merge отказывает. */
  executor: 'agent' | 'owner'
  /** Почему консоль не повторит команду пункта (cd, $(…), rebase, флаг без значения, два репозитория); null — повторит. */
  problem: string | null
}

const FULL_SHA = /^[0-9a-f]{40}$/
export const BRANCH_NAME = /^[A-Za-z0-9._/-]{1,200}$/
const SUBJECT = /^[^\r\n]{1,300}$/
/**
 * Метки, по которым GitHub Actions не запускает workflow на push (docs: «Skipping workflow runs»): пять в скобках и
 * трейлер `skip-checks: true` в конце сообщения. SKIP_MARKER — в заголовке (там трейлера не бывает), SKIP_ANY — в команде.
 */
const SKIP_MARKER = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/i
const SKIP_ANY = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]|skip-checks:\s*true/i
const SKIP_MARKERS = / ?\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/gi
const SKIP_TRAILER = /^[ \t]*skip-checks:[ \t]*true[ \t]*$/gim
/** До неподвижной точки: из «[sk[skip ci]ip ci]» один проход оставил бы «[skip ci]» (ревью безопасности). */
const unskip = (s: string): string => {
  let prev: string
  do { prev = s; s = s.replace(SKIP_MARKERS, '').replace(SKIP_TRAILER, '') } while (s !== prev)
  return s
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const sameRepo = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase()
/** Готовая команда с переходом в папку нужного репозитория — для случая, который консоль не исполнит сама. */
function manualCommand(itemData: Record<string, unknown>, plan: MergePlan, sha: string | null = plan.approvedSha): string {
  if (plan.repo && plan.pr) return ghMergeCommand({ pr: plan.pr, repo: plan.repo, sha, method: plan.method, subject: plan.subject })
  const raw = [itemData.cmd, itemData.cmd2].find((c): c is string => typeof c === 'string' && /\bgh\s+pr\s+merge\b|\bgh\s+merge\b/.test(c))
  return raw ? raw.replace(/\s*\n\s*/g, ' ').trim() : ''
}
const hint = (cmd: string): string => (cmd ? ` — выполните: ${cmd}` : '')

/** Номер PR и последствия мёржа — из полей пункта или (для пунктов из артефакта) из его команды и меток. */
export function mergePlan(item: Record<string, unknown>): MergePlan {
  const cmd = typeof item.cmd === 'string' ? item.cmd : ''
  const flags = mergeFlags(cmd)
  const pr = typeof item.pr === 'number' ? item.pr : flags.pr
  const approvedSha = typeof item.sha === 'string' && FULL_SHA.test(item.sha) ? item.sha : null
  const approvedBase = typeof item.base === 'string' && BRANCH_NAME.test(item.base) ? item.base : null
  // Поле пункта главнее команды; противоречие команде — отказ, а не выбор одного из двух.
  const itemRepo = str(item.repo)
  // Репозиторий, названный вне команды мёржа о том же PR: команда мёржа в cmd2, `gh pr … <pr>` с -R/--repo или URL PR,
  // GH_REPO= (merge-cmd.ts looseRepos). Без него GET /merge читал бы PR консоли с тем же номером (карточка HR c1nr0ih5,
  // F4). Репозиторий самой команды мёржа сюда не входит: его противоречие полю repo — отказ выше, а не второй такой же.
  const cmd2 = typeof item.cmd2 === 'string' ? item.cmd2 : ''
  // Команда мёржа в cmd2 о другом PR — следующий шаг (мёрж зеркала), не вариант этой: её репозиторий и отказы не в счёт.
  // Без номера (ветка) — в счёт: репозиторий не ясен, отказ — безопасная сторона (линза backend #364, M1).
  const parsed2 = mergeFlags(cmd2)
  const flags2 = parsed2.pr === null || parsed2.pr === pr ? parsed2 : mergeFlags('')
  const loose = [looseRepos(cmd, pr), looseRepos(cmd2, pr)]
  const elsewhere = [...new Map([flags2.repo, ...loose.flatMap((l) => l.repos)]
    .filter((r): r is string => !!r && r.toLowerCase() !== flags.repo?.toLowerCase())
    .map((r) => [r.toLowerCase(), r])).values()]
  const named = itemRepo ?? flags.repo
  // Вне команды мёржа репозиторий не ясен (подстановка shell, cd или два репозитория в команде мёржа cmd2) — отказ,
  // пока его не назвали полем repo или в самой команде мёржа.
  const unclear = named ? [] : [...loose.flatMap((l) => l.problems), flags2.segment ? flags2.problems.repo : undefined]
  const stray = elsewhere.filter((r) => !named || r.toLowerCase() !== named.toLowerCase())
  // Не проверяем формат здесь: кривое имя не совпадёт с репозиторием консоли, и mergeInfo откажет (fail-closed).
  const repo = named ?? (elsewhere.length === 1 ? elsewhere[0]! : null)
  const problems = [
    itemRepo && flags.repo && itemRepo.toLowerCase() !== flags.repo.toLowerCase()
      ? `поле repo (${itemRepo}) и команда (${flags.repo}) называют разные репозитории`
      : itemRepo ? null : flags.problems.repo,
    named && stray.length ? `репозиторий PR — ${named}, а вне команды мёржа (cmd2, -R, GH_REPO) назван ${stray.join(', ')}` : null,
    !named && elsewhere.length > 1 ? `вне команды мёржа названы разные репозитории: ${elsewhere.join(', ')}` : null,
    ...unclear.map((p) => (p ? `вне команды мёржа: ${p}` : null)),
    item.mergeMethod === undefined ? flags.problems.method : null,
    str(item.subject) ? null : flags.problems.subject,
    flags.problems.other,
    typeof item.pr === 'number' && flags.pr !== null && flags.pr !== item.pr ? `поле pr (#${item.pr}) и команда (#${flags.pr}) называют разные PR` : null,
  ].filter((p): p is string => !!p)
  const method = item.mergeMethod === 'squash' || (item.mergeMethod === undefined && flags.method === 'squash') ? 'squash' : 'merge'
  const subjectRaw = str(item.subject) ?? flags.subject
  const subject = subjectRaw && SUBJECT.test(subjectRaw.trim()) ? subjectRaw.trim() : null
  // Заголовок задан, но не годится — отказ, а не тихий заголовок по умолчанию (линза корректности #543, F3).
  if (subjectRaw && !subject) problems.push(`заголовок коммита (${str(item.subject) ? 'поле subject' : 'флаг --subject'}) — нужна одна строка до 300 символов`)
  const skipCi = item.deploy === 'skip' || SKIP_ANY.test(flags.segment) || SKIP_MARKER.test(subject ?? '')
  // Мёрж в main с кодом деплоит прод — поэтому деплой ожидается, если пункт не говорит обратное:
  // [skip ci], deploy: 'none' (только docs/md — paths-ignore) или метка «без деплоя».
  const chips = Array.isArray(item.chips) ? (item.chips as unknown[][]) : []
  const saysNoDeploy = chips.some((c) => Array.isArray(c) && typeof c[0] === 'string' && /без деплоя/i.test(c[0]))
  const deploys = item.deploy ? item.deploy === 'deploy' : !skipCi && !saysNoDeploy
  const executor = item.executor === 'agent' ? 'agent' : 'owner'
  return { pr, skipCi, deploys, approvedSha, approvedBase, repo, method, subject, executor, problem: problems.length ? problems.join('; ') : null }
}

/**
 * Тело PUT /pulls/N/merge. Заголовок и текст коммита — всегда явно: иначе GitHub собрал бы их сам (у squash — из
 * сообщений коммитов ветки, у HR так настроено), и `[skip ci]` из любого коммита ветки молча отменил бы деплой, который
 * консоль обещает. Без деплоя — метка в заголовке; с деплоем — метки вычищены и из заголовка, и из текста.
 */
export function mergeRequestBody(
  info: Pick<MergeInfo, 'pr' | 'title' | 'headRef' | 'skipCi' | 'method' | 'subject' | 'repo'>,
  sha: string,
  commits: string[] | null = null,
): Record<string, unknown> {
  const squash = info.method === 'squash'
  let title = info.subject ?? (squash ? `${info.title} (#${info.pr})` : `Merge pull request #${info.pr} from ${info.repo.split('/')[0]}/${info.headRef}`)
  title = info.skipCi ? (SKIP_MARKER.test(title) ? title : `${title} [skip ci]`) : unskip(title).trim()
  // Текст: у squash — сообщения коммитов ветки (как GitHub по умолчанию), у merge — заголовок PR (тоже как GitHub).
  const message = squash && commits?.length ? commits.map((m) => `* ${m.trim()}`).join('\n\n') : info.title
  return { sha, merge_method: info.method, commit_title: title, commit_message: unskip(message) }
}

const commitsSchema = z.array(z.object({ commit: z.object({ message: z.string() }) }))

/** Сообщения коммитов PR (до 100 — одна страница) для текста squash; не прочитались — null, текст будет заголовком PR. */
async function prCommits(repo: string, pr: number, token: string): Promise<string[] | null> {
  const res = await call('GET', `/repos/${repo}/pulls/${pr}/commits?per_page=100`, token)
  if (res.status !== 200) return null
  try {
    const parsed = commitsSchema.safeParse(JSON.parse(res.text))
    return parsed.success ? parsed.data.map((c) => c.commit.message) : null
  } catch {
    return null
  }
}

/** Вердикт против PR на GitHub: нет вердикта (нужны оба поля), сменилась голова, сменилась база — или всё совпало. */
function approvalOf(plan: MergePlan, headSha: string, baseRef: string): MergeInfo['approval'] {
  if (!plan.approvedSha || !plan.approvedBase) return 'missing'
  if (plan.approvedSha !== headSha) return 'mismatch'
  return plan.approvedBase === baseRef ? 'ok' : 'base'
}

async function settings() {
  const gh = await getGithubSettings()
  if (!/^[\w.-]+\/[\w.-]+$/.test(gh.repo) || !/^[\w.-]+$/.test(gh.workflow)) throw apiError(503, 'GitHub не настроен: репозиторий или workflow')
  if (!gh.mergeTokenEnc) throw apiError(503, 'Нет токена для мёржей: на сервере выполните npm run oq -- merge-token (README очереди)')
  return { repo: gh.repo, workflow: gh.workflow, token: decryptSecret(gh.mergeTokenEnc) }
}

async function call(method: 'GET' | 'POST' | 'PUT', path: string, token: string, body?: unknown): Promise<GithubResponse> {
  const res = await transport(method, path, token, body)
  if (res.status === 401 || res.status === 403) throw apiError(503, `GitHub отказал (${res.status}): проверьте токен для мёржей и его права`)
  return res
}

/**
 * Чтение GraphQL репозитория консоли токеном мёржей — для графика PR на /queue (queue/prs.ts). REST /pulls несёт
 * описания и объекты репозиториев (~20 КБ на PR, сотня — за потолком 1 МБ), GraphQL — только запрошенные поля.
 * Переменные owner и name — из настроек консоли.
 */
export async function githubGraphql(query: string, variables: Record<string, unknown>): Promise<{ repo: string; data: unknown }> {
  const { repo, token } = await settings()
  const [owner, name] = repo.split('/')
  const res = await call('POST', '/graphql', token, { query, variables: { ...variables, owner, name } })
  if (res.status !== 200) throw apiError(503, `GitHub GraphQL ответил ${res.status}`)
  const j = JSON.parse(res.text) as { data?: unknown; errors?: Array<{ message?: string }> }
  if (j.errors?.length) throw apiError(503, `GitHub GraphQL: ${String(j.errors[0]?.message ?? 'ошибка').slice(0, 200)}`)
  return { repo, data: j.data }
}

async function deployRunning(repo: string, workflow: string, token: string): Promise<boolean> {
  const res = await call('GET', `/repos/${repo}/actions/workflows/${workflow}/runs?branch=main&per_page=5`, token)
  if (res.status !== 200) return false
  return runsSchema.parse(JSON.parse(res.text)).workflow_runs.some((r) => r.status !== 'completed')
}

export interface MergeInfo extends Omit<MergePlan, 'repo'> {
  itemId: string
  /** Версия пункта, по которой построен экран: POST /merge с другой версией — 409 (пункт меняли после показа). */
  version: number
  /** Репозиторий, где лежит PR: из пункта (`repo`, -R, URL) или репозиторий консоли по умолчанию. */
  repo: string
  title: string
  url: string
  headSha: string
  headRef: string
  baseRef: string
  state: string
  mergeable: boolean | null
  mergeableState: string
  deployRunning: boolean
  /**
   * ok — голова и база PR те, что одобрил «Контроль»; missing — вердикта в пункте нет (нужны sha и base);
   * mismatch — после вердикта ветку меняли; base — после вердикта сменили базу PR.
   */
  approval: 'ok' | 'missing' | 'mismatch' | 'base'
}

/** Всё для экрана подтверждения: что вливаем, какой SHA, будет ли деплой и не идёт ли он сейчас. */
export async function mergeInfo(itemId: string, shownVersion?: number): Promise<MergeInfo> {
  const item = await getDoc('items', itemId, '*')
  if (!item || item.data.kind !== 'merge') throw apiError(404, 'Нет такого пункта мёржа')
  // Версия экрана — до запросов к GitHub: устаревший клик не тратит два вызова API (линза ресурсов #543).
  if (shownVersion !== undefined && item.version !== shownVersion) {
    throw apiError(409, 'Пункт изменился после показа (способ, заголовок или деплой могли стать другими) — откройте мёрж заново')
  }
  // Репозиторий и токен мёржа — пока только HR (настройки консоли): пункт другого продукта влил бы PR не в тот
  // репозиторий. Мёрж по продукту — после точки невозврата PNR-1 (план, фаза 7), отдельным «да».
  if (item.product !== DEFAULT_PRODUCT) throw apiError(409, `Мёрж из очереди для продукта «${item.product}» ещё не подключён`)
  const plan = mergePlan(item.data)
  if (!plan.pr) throw apiError(422, 'В пункте нет номера PR (поле pr или команда gh pr merge N)')
  if (plan.problem) throw apiError(409, `PR #${plan.pr}: ${plan.problem}${hint(manualCommand(item.data, plan))}`)
  const { repo, workflow, token } = await settings()
  // Репозиторий PR — из пункта (repo / -R / URL); токен мёржа может покрывать несколько репозиториев. Чужой PR
  // читается в своём репозитории, а не подменяется одноимённым PR консоли (Q-29).
  const target = sameRepo(plan.repo, repo) ? repo : plan.repo ?? repo
  const res = await call('GET', `/repos/${target}/pulls/${plan.pr}`, token)
  if (res.status === 404) throw apiError(404, `PR #${plan.pr} не найден в ${target} (токен мёржа без доступа?)${hint(manualCommand(item.data, { ...plan, repo: target }))}`)
  if (res.status !== 200) throw apiError(503, `GitHub: HTTP ${res.status}`)
  const pr = prSchema.parse(JSON.parse(res.text))
  return {
    ...plan,
    repo: target,
    itemId,
    version: item.version,
    title: pr.title,
    url: pr.html_url,
    headSha: pr.head.sha,
    headRef: pr.head.ref,
    baseRef: pr.base.ref,
    state: pr.merged ? 'merged' : pr.state,
    mergeable: pr.mergeable ?? null,
    mergeableState: pr.mergeable_state ?? '',
    deployRunning: sameRepo(target, repo) ? await deployRunning(repo, workflow, token) : false,
    approval: approvalOf(plan, pr.head.sha, pr.base.ref),
  }
}

export async function mergeItem(actor: Actor, itemId: string, sha: string, version?: number): Promise<{ sha: string; message: string }> {
  if (!actor.scopes.includes('owner')) throw apiError(403, 'Вливает только владелец')
  if (!/^[0-9a-f]{40}$/.test(sha)) throw apiError(422, 'Нужен полный SHA, показанный на экране подтверждения')
  // Способ, заголовок и деплой берутся из пункта заново: без версии экрана агент мог бы поменять их между показом и кликом.
  if (version === undefined) {
    throw apiError(422, 'Нужна версия пункта с экрана подтверждения — откройте мёрж заново (на странице — после обновления; в Telegram — после обновления бота очереди)')
  }
  if (mergeInFlight) throw apiError(429, 'Мёрж уже идёт — дождитесь его итога')
  if (Date.now() - lastMergeAt < MERGE_GAP_MS) throw apiError(429, 'Мёржи не чаще раза в 30 секунд — подождите')
  mergeInFlight = true
  try {
    return await mergeChecked(actor, itemId, sha, version)
  } finally {
    mergeInFlight = false
  }
}

/** Мёрж после проверок входа и интервала; слот mergeInFlight держит вызывающий mergeItem. */
async function mergeChecked(actor: Actor, itemId: string, sha: string, version: number): Promise<{ sha: string; message: string }> {
  const info = await mergeInfo(itemId, version)
  if (info.state !== 'open') throw apiError(409, info.state === 'merged' ? `PR #${info.pr} уже влит` : `PR #${info.pr} закрыт`)
  if (info.executor === 'agent') {
    throw apiError(409, `PR #${info.pr} вливает агент (executor: agent) — кнопка владельцу скрыта; если вливает владелец, смените executor пункта на owner`)
  }
  if (info.approval === 'missing') {
    throw apiError(409, `В пункте нет вердикта «Контроля» по PR #${info.pr} (поля sha и base) — вливать нельзя до вердикта`)
  }
  if (info.approval === 'mismatch') {
    throw apiError(409, `Голова PR #${info.pr} — ${info.headSha.slice(0, 7)}, а «Контроль» одобрил ${info.approvedSha?.slice(0, 7)}: после вердикта ветку меняли — нужен новый вердикт`)
  }
  if (info.approval === 'base') {
    throw apiError(409, `«Контроль» одобрил PR #${info.pr} для базы «${info.approvedBase}», а сейчас база «${info.baseRef}» — нужен новый вердикт`)
  }
  if (info.headSha !== sha) throw apiError(409, `В ветку допушили после показа (было ${sha.slice(0, 7)}, сейчас ${info.headSha.slice(0, 7)}) — откройте пункт заново`)
  if (info.mergeable === false) throw apiError(409, `GitHub не даёт влить: ${info.mergeableState || 'конфликт'}`)
  const { repo: consoleRepo, token } = await settings()
  const deployMain = sameRepo(info.repo, consoleRepo) && info.baseRef === 'main'
  if (info.deploys && !info.skipCi && info.deployRunning && deployMain) throw apiError(409, 'Сейчас идёт деплой — дождитесь его окончания, затем вливайте')
  const target = sameRepo(info.repo, consoleRepo) ? consoleRepo : info.repo
  // До чтения коммитов: интервал считается от попытки мёржа; отказ до PUT его снимает.
  lastMergeAt = Date.now()
  const commits = info.method === 'squash'
    ? await prCommits(target, info.pr as number, token).catch((e: unknown) => { lastMergeAt = 0; throw e })
    : null
  const body = mergeRequestBody(info, sha, commits)
  const res = await call('PUT', `/repos/${target}/pulls/${info.pr}/merge`, token, body)
  if (res.status !== 200) {
    lastMergeAt = 0
    const msg = (() => { try { return String(JSON.parse(res.text).message ?? '') } catch { return '' } })()
    const cmd = ghMergeCommand({ pr: info.pr as number, repo: target, sha: info.headSha, method: info.method, subject: info.subject })
    throw apiError(409, `GitHub не влил PR #${info.pr}: ${msg || `HTTP ${res.status}`} — выполните: ${cmd}`)
  }
  const merged = JSON.parse(res.text) as { sha?: string }
  const consequence = info.skipCi
    ? 'без деплоя ([skip ci])'
    : info.deploys && deployMain ? 'запущен деплой прода' : sameRepo(target, consoleRepo) ? 'деплой не ожидается' : 'деплой консоли не ожидается'
  const message = `Влит PR #${info.pr} (${sha.slice(0, 7)}, ${info.method}), ${consequence}`
  // Ответ и событие мёржа — одной транзакцией (TB-153): заметка дописывается к сохранённой на момент записи.
  const all = await listProducts()
  await oqWrite(async (w) => {
    const prev = await w.doc('checks', itemId)
    const prevNote = prev ? (JSON.parse(prev.dataJson) as Record<string, unknown>).note : undefined
    const note = typeof prevNote === 'string' && prevNote.trim() ? `${prevNote}\n${message}` : message
    const owner: Actor = { name: actor.name, scopes: ['owner'], products: '*' }
    await writeDocIn(w, owner, 'checks', itemId, { done: true, note: note.slice(-20_000), at: w.now.toISOString() }, { merge: true }, all)
    // Продукт события — продукт пункта, а не продукт по умолчанию: дельта /changes (queue/changes.ts) показывает id по
    // продукту события, и чужой пункт попал бы в removed у токена HR (линза Контроля #623). Сейчас mergeInfo пропускает
    // только пункты HR (:382) — правка на день, когда мёрж подключат другим продуктам.
    const itemProduct = (await w.doc('items', itemId))?.product ?? DEFAULT_PRODUCT
    const after = { pr: info.pr, sha, mergeSha: merged.sha, skipCi: info.skipCi, method: info.method, repo: target }
    await w.event({ actor: actor.name, collection: 'items', docId: itemId, action: 'merge', afterJson: eventAfterJson(after), product: itemProduct })
  })
  return { sha: merged.sha ?? '', message }
}

/** Перезапуск деплоя: workflow_dispatch на main. */
export async function redeploy(actor: Actor): Promise<string> {
  if (!actor.scopes.includes('owner')) throw apiError(403, 'Деплой запускает только владелец')
  const { repo, workflow, token } = await settings()
  if (await deployRunning(repo, workflow, token)) throw apiError(409, 'Деплой уже идёт')
  const res = await call('POST', `/repos/${repo}/actions/workflows/${workflow}/dispatches`, token, { ref: 'main' })
  if (res.status !== 204) throw apiError(409, `GitHub не запустил деплой: HTTP ${res.status}`)
  await logEvent(actor.name, 'deploy', 'main', 'redeploy', undefined, null)
  return 'Деплой main запущен'
}
