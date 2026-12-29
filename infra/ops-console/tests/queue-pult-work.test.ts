/**
 * «Пульт»: «Ход работ» — паритет с классикой (сессии, готовность по разделам, полный отчёт, KPI-плитки,
 * полный набор отчётов в правой колонке).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { freshApp, login } from './helpers'
import { createToken } from '../server/queue/auth'

type App = Awaited<ReturnType<typeof freshApp>>
let app: App
let owner: string

beforeAll(async () => {
  app = await freshApp()
  await login(app)
  owner = (await createToken('test-owner', ['owner'])).token
})

const clientJs = readFileSync(join(process.cwd(), 'server/queue/pult-client.js'), 'utf8')
const pultHtml = readFileSync(join(process.cwd(), 'server/queue/pult.html'), 'utf8')

describe('«Пульт»: «Ход работ» — блок «Сессии»', () => {
  it('клиент читает снимок сессий Mac из /api/oq/v1/sessions и рисует дерево как классика', () => {
    expect(clientJs).toContain('/api/oq/v1/sessions')
    expect(clientJs).toContain('function loadSessions')
    expect(clientJs).toContain('function pultSessionsHtml')
    expect(clientJs).toContain('function pultSessSessionHtml')
    expect(clientJs).toContain('function pultSessHealth')
    expect(clientJs).toContain('function pultSessHand')
    expect(clientJs).toContain('Сессии без роли')
    expect(clientJs).toContain('снимок ')
    expect(clientJs).toContain('Mac не на связи')
    expect(pultHtml).toContain('details.sess-pult')
    expect(pultHtml).toContain('.sess-prod')
    expect(pultHtml).toContain('.sess-bar')
  })

  it('снимок сессий доступен по API очереди', async () => {
    const res = await app.request('/api/oq/v1/sessions', { headers: { Authorization: `Bearer ${owner}` } })
    expect(res.status).toBe(200)
    expect(typeof (await res.json())).toBe('object')
  })
})

describe('«Пульт»: «Готовность по разделам» — разрез project/sector/track', () => {
  it('клиент группирует карточки t-boards по продукту и разрезу, как lanes.ts классики', () => {
    expect(clientJs).toContain("if (how === 'project')")
    expect(clientJs).toContain("if (how === 'sector')")
    expect(clientJs).toContain("if (how === 'track')")
    expect(clientJs).toContain('function pultCardsBy')
    expect(clientJs).toContain('function pultStatusHtml')
    expect(clientJs).toContain('Готовность по разделам')
    expect(clientJs).toContain('data-split-status')
    expect(clientJs).toContain('по секторам t-boards')
    expect(clientJs).toContain('по блокам (направлениям)')
    expect(clientJs).toContain('Вне секторов')
    expect(clientJs).toContain('Без карточек t-boards')
    expect(pultHtml).toContain('.hb-bar.rd')
    expect(pultHtml).toContain('.rd-plan')
  })

  it('API продуктов отдаёт доски продукта — по ним строки относятся к продукту', async () => {
    const res = await app.request('/api/oq/v1/products', { headers: { Authorization: `Bearer ${owner}` } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { default: string; products: Array<{ slug: string; boards: string[] }> }
    expect(typeof body.default).toBe('string')
    expect(body.products.every((p) => Array.isArray(p.boards))).toBe(true)
  })
})

describe('«Пульт»: «Ход работ» — полный отчёт и KPI-плитки', () => {
  it('отчёт по строкам плана показывает все строки и прокручивается, без обрезки', () => {
    expect(clientJs).not.toContain('rows.slice(0, 40)')
    expect(clientJs).toContain('class="tbl-scroll"')
    expect(clientJs).toContain('Все строки плана')
    expect(clientJs).toContain('не успевает на ')
    expect(clientJs).toContain('Отчёт по строкам плана')
    expect(pultHtml).toContain('.tbl-scroll')
  })

  it('KPI-плитки выровнены с классикой: очередь, задачи агентов, просрочки, медиана PR, вехи, карточки t-boards', () => {
    expect(clientJs).toContain('Ваша очередь')
    expect(clientJs).toContain('Задачи агентов')
    expect(clientJs).toContain('Просрочено сейчас')
    expect(clientJs).toContain('Медиана ожидания мёржа')
    expect(clientJs).toContain('Вехи')
    expect(clientJs).toContain('Ошибок открыто на досках')
    expect(clientJs).toContain('Задач открыто на досках')
    expect(clientJs).toContain('Открытых карточек со сроком')
    expect(clientJs).toContain('вех достигнуто')
    expect(clientJs).toContain('закрыто с опозданием')
    expect(clientJs).toContain('function pultCardStats')
  })
})

describe('«Пульт»: правая колонка «Ход работ» — полный набор отчётов', () => {
  it('вкладки показывают настоящие отчёты классики, а не три сводные карточки', () => {
    expect(clientJs).toContain("['owner', 'Очередь']")
    expect(clientJs).toContain("['plan', 'План']")
    expect(clientJs).toContain("['versions', 'Версии']")
    expect(clientJs).toContain("['pr', 'PR']")
    expect(clientJs).toContain("['gantt', 'Гант']")
    expect(clientJs).toContain('ownerChartHtml(range)')
    expect(clientJs).toContain('planChartData()')
    expect(clientJs).toContain('closureWeeksData(d.rows, d.now, 8)')
    expect(clientJs).toContain('pultPrBlock(d)')
    expect(clientJs).toContain('Диаграмма Ганта')
    expect(clientJs).toContain('Открытых PR ждут мёржа')
    expect(pultHtml).toContain('.rblock')
  })
})
