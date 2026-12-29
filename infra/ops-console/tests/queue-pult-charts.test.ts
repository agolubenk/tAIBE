/**
 * «Пульт»: графики и паритет с классической страницей (п.5,6 владельца).
 * Проверяем, что клиент содержит интерактивный движок графиков (кроссхейр, подсказка со всеми
 * сериями, гибкий период с пресетами и своим диапазоном дат) и перенесённые с классики графики.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const clientJs = readFileSync(join(process.cwd(), 'server/queue/pult-client.js'), 'utf8')
const pultHtml = readFileSync(join(process.cwd(), 'server/queue/pult.html'), 'utf8')

describe('«Пульт»: интерактивные графики и кроссхейр', () => {
  it('движок рисует линии, столбцы и точки, показывает линию пересечения и все серии под курсором', () => {
    expect(clientJs).toContain('function renderLine(')
    expect(clientJs).toContain('function renderBars(')
    expect(clientJs).toContain('function renderScatter(')
    expect(clientJs).toContain('function mountCharts(')
    expect(clientJs).toContain('class="xh"')
    expect(clientJs).toContain('class="xband"')
    expect(clientJs).toContain("data-dot=")
    expect(clientJs).toContain('function pTipRows(')
    expect(clientJs).toContain('ct-row')
    expect(clientJs).toContain('pointermove')
    expect(clientJs).toContain('pointerleave')
    expect(clientJs).toContain('ArrowLeft')
    expect(clientJs).toContain('ArrowRight')
    // Подсказка строится по всем сериям слева и справа, а не только по одной.
    expect(clientJs).toContain('pTipRows(cfg.series')
    expect(clientJs).toContain('pTipRows(R.series')
    expect(clientJs).toContain('pTipRows(series')
  })

  it('стили подсказки, кроссхейра и полосы периода заданы в разметке', () => {
    expect(pultHtml).toContain('.chart-tip')
    expect(pultHtml).toContain('.chart .xh')
    expect(pultHtml).toContain('.chart .xband')
    expect(pultHtml).toContain('.chart .hdot')
    expect(pultHtml).toContain('.range-bar')
    expect(pultHtml).toContain('.range-presets')
  })
})

describe('«Пульт»: гибкий период графиков', () => {
  it('есть пресеты 7/14/30/90 и произвольный диапазон дат с проверкой', () => {
    expect(clientJs).toContain('function periodRange()')
    expect(clientJs).toContain('data-range-preset=')
    expect(clientJs).toContain("['7', '7 дней'], ['14', '14 дней'], ['30', '30 дней'], ['90', '90 дней']")
    expect(clientJs).toContain('data-range-from')
    expect(clientJs).toContain('data-range-to')
    expect(clientJs).toContain('data-range-apply')
    expect(clientJs).toContain('Дата «с» должна быть не позже «по»')
    expect(clientJs).toContain('Слишком длинный период')
    expect(clientJs).toContain('metricsRange')
    expect(clientJs).toContain('periodBarHtml()')
  })
})

describe('«Пульт»: паритет графиков с классикой', () => {
  it('перенесены прогнозы, пересчитанный план, PR и очередь задач', () => {
    expect(clientJs).toContain('function pMedianForecast(')
    expect(clientJs).toContain('function pMeanForecast(')
    expect(clientJs).toContain('function pReplan(')
    expect(clientJs).toContain('function pPrPoints(')
    expect(clientJs).toContain('function pPrCap(')
    expect(clientJs).toContain('function ownerChartHtml(')
    expect(clientJs).toContain('function planChartData(')
    expect(clientJs).toContain('function closureWeeksData(')
    expect(clientJs).toContain("/api/oq/v1/prs")
    expect(clientJs).toContain('task-queue')
    expect(clientJs).toContain('Пересчитанный план')
    expect(clientJs).toContain('Медиана за 14 дн.')
  })

  it('все разделы «Хода работ» и метрик получили свои графики и таблицы', () => {
    expect(clientJs).toContain('Ваша очередь по дням')
    expect(clientJs).toContain('Задачи агентов: план и факт')
    expect(clientJs).toContain('Сколько PR ждали мёржа')
    expect(clientJs).toContain('Закрыто за неделю')
    expect(clientJs).toContain('План и факт по версиям')
    expect(clientJs).toContain('Отставание от плана')
    expect(clientJs).toContain('Карточки t-boards в плане')
    expect(clientJs).toContain('Очередь задач и номер версии')
    expect(clientJs).toContain('Отчёт по строкам плана')
    expect(clientJs).toContain('Накопительный итог закрытых')
    expect(clientJs).toContain('Время ответа владельца')
  })
})
