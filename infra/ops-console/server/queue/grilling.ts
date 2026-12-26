/**
 * Grilling-карточка: серия вопросов с вариантами и своим ответом. После ответа сервер считает
 * предварительную оценку согласованности (все вопросы отвечены, нет пар-противоречий из grilling.conflicts).
 */
export type GrillingOption = { id: string; label: string; hint?: string }
export type GrillingQuestion = { id: string; title: string; hint?: string; options: GrillingOption[] }
export type GrillingConflict = { a: { q: string; option?: string }; b: { q: string; option?: string }; message?: string }
export type GrillingSpec = { questions: GrillingQuestion[]; conflicts?: GrillingConflict[] }
export type GrillingAnswer = { option?: string; text?: string }
export type GrillingAnswers = Record<string, GrillingAnswer>
export type GrillingAssessment = { ok: boolean; issues: string[]; summary: string; at: string }

export const CUSTOM_ANSWER = '__custom'

/** Ответ дан: выбран допустимый вариант или вписан свой непустой текст. */
export function answered(q: GrillingQuestion, a: GrillingAnswer | undefined): boolean {
  if (!a) return false
  if (a.option === CUSTOM_ANSWER || (!a.option && typeof a.text === 'string' && a.text.trim())) return !!a.text?.trim()
  return !!a.option && q.options.some((o) => o.id === a.option)
}

export function assessGrilling(spec: unknown, answers: unknown, at: string): GrillingAssessment {
  const s = (spec && typeof spec === 'object' ? spec : {}) as GrillingSpec
  const questions = Array.isArray(s.questions) ? s.questions : []
  const a = (answers && typeof answers === 'object' ? answers : {}) as GrillingAnswers
  const issues: string[] = []
  for (const q of questions) {
    if (!answered(q, a[q.id])) issues.push(`Вопрос «${q.title}»: нет ответа`)
  }
  for (const c of Array.isArray(s.conflicts) ? s.conflicts : []) {
    const av = a[c.a?.q], bv = a[c.b?.q]
    const aOk = !!av && (c.a.option ? av.option === c.a.option : true)
    const bOk = !!bv && (c.b.option ? bv.option === c.b.option : true)
    if (aOk && bOk) issues.push(c.message || 'Ответы противоречат друг другу')
  }
  return { ok: issues.length === 0, issues, summary: issues.length ? 'Есть расхождения' : 'Противоречий не найдено', at }
}
