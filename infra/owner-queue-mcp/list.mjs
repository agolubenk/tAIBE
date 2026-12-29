// Отбор и страницы oq_list — чистые функции без сети: фильтры, offset/next_offset и потолок размера ответа.
// На 30.10 в checks 504 документа, а ответ вмещал 83: ответы владельца старше этих 83 агенту не были видны вовсе.

// Ответ инструмента — не больше OUT_MAX символов. Список урезается по документам, а не по символам: обрезанный
// посередине JSON клиенты не разбирают (строки «Хода работ» несут списки карточек досок).
export const OUT_MAX = 95_000;
// SE-45: без limit — 20, потолок — 30. Замер 11–13.11: крупные ответы (26–34 тыс. символов) — checks с limit 60 и без
// limit; их перечитывание — основная цена oq_list. С ids агент назвал документы сам — окно до IDS_MAX.
export const LIMIT_DEFAULT = 20;
export const LIMIT_MAX = 30;
export const IDS_MAX = 500;
const BRIEF_TEXT = 200;
// Отметки времени в данных документов: checks — ответ и записи агента, items — added, work — факт начала и конца.
const TIME_FIELDS = ['at', 'ownerAt', 'agentAt', 'blockedAt', 'added', 'start', 'end'];

/** Последняя отметка времени документа; NaN — отметок нет. */
function lastTime(data) {
  let max = NaN;
  for (const k of TIME_FIELDS) {
    const t = typeof data[k] === 'string' ? Date.parse(data[k]) : NaN;
    if (!Number.isNaN(t) && !(max >= t)) max = t;
  }
  return max;
}

/**
 * Ответы, которые читает не роль, а программа: агенту их отмечать нечем, а его статус в пункте будит владельца ботом.
 * d-team-split — доли команды ролей, их переключает кнопка «Роли» в шапке /queue, читает сторож Mac
 * (system.team.split_item в instances/_shared.json; Нерв их тоже не пересылает — eval/nerve/sources.py).
 */
export const QUIET_ANSWERS = new Set(['d-team-split']);

/**
 * Владелец ответил (done или choice), а агент после ответа ничего не записал. Отметки — серверные, как в open-rule.ts
 * консоли: ownerAt — сохранение ответа (у старых документов — at), agentAt — последняя запись агента.
 */
export function ownerAnswerUnread(c, id) {
  if (!c || !(c.done || c.choice || c.clarify === true) || QUIET_ANSWERS.has(id)) return false;
  const agentAt = typeof c.agentAt === 'string' ? Date.parse(c.agentAt) : NaN;
  if (Number.isNaN(agentAt)) return true;
  const answeredAt = Date.parse(typeof c.ownerAt === 'string' ? c.ownerAt : c.at);
  return !Number.isNaN(answeredAt) && agentAt < answeredAt;
}

/** Чьё это поле «сессия»: items — source, work — session, checks — agentBy. */
const SESSION_FIELD = { items: 'source', work: 'session', checks: 'agentBy' };

/** Фильтры oq_list поверх документов консоли ({id, version, data}); порядок консоли сохраняется. */
export function filterDocs(collection, docs, { ids, prefix, kind, session, since, unread } = {}) {
  if (unread && collection !== 'checks') throw new Error('unread — только для checks: ответ владельца, который агент не прочёл');
  const sinceMs = since === undefined || since === '' ? NaN : Date.parse(String(since));
  if (since !== undefined && since !== '' && Number.isNaN(sinceMs)) throw new Error(`since — не дата: ${since} (YYYY-MM-DD или ISO)`);
  const idSet = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
  const sessionKey = SESSION_FIELD[collection];
  return docs.filter((d) => {
    const x = d.data || {};
    if (idSet && !idSet.has(d.id)) return false;
    if (prefix && !String(d.id).startsWith(prefix)) return false;
    if (kind && x.kind !== kind) return false;
    if (session && x[sessionKey] !== session) return false;
    if (!Number.isNaN(sinceMs) && !(lastTime(x) >= sinceMs)) return false;
    if (unread && !ownerAnswerUnread(x, d.id)) return false;
    return true;
  });
}

/** Окно списка: offset — с какого документа, limit — сколько (1…LIMIT_MAX, по умолчанию LIMIT_DEFAULT; с ids — до IDS_MAX). */
export function pageList(list, { offset, limit, ids } = {}) {
  const from = Math.max(0, Math.floor(Number(offset) || 0));
  const max = Array.isArray(ids) && ids.length ? IDS_MAX : LIMIT_MAX;
  const n = limit === undefined ? (max === IDS_MAX ? max : LIMIT_DEFAULT) : Math.min(Math.max(1, Math.floor(Number(limit) || 1)), max);
  return { from, docs: list.slice(from, from + n) };
}

/** brief: строки длиннее BRIEF_TEXT — начало и длина рядом (<поле>Len); целиком — oq_get. */
export function briefDoc(doc) {
  const out = {};
  for (const [k, v] of Object.entries(doc)) {
    if (typeof v === 'string' && v.length > BRIEF_TEXT) {
      out[k] = `${v.slice(0, BRIEF_TEXT)}…`;
      out[`${k}Len`] = v.length;
    } else out[k] = v;
  }
  return out;
}

/**
 * Снимки коллекций для обхода страницами. Первая страница (offset 0) читает консоль и кладёт снимок; следующие
 * (offset > 0) берут снимок с тем же asOf — или последний, если asOf не передан, — пока не истёк ttl. Так next_offset
 * идёт по одному списку: вставка или удаление между страницами ничего не сдвигает. И обход 500 документов — один GET
 * консоли, а не по одному на страницу (линза GLM «ресурсы», карточка A). На ключ — не больше perKey снимков: хаб
 * отдаёт один процесс нескольким сессиям, чужой обход не должен вытеснить ваш.
 */
export function snapshots(ttlMs, { now = Date.now, perKey = 2 } = {}) {
  const store = new Map();
  return async function read(key, load, { reuse = false, asOf } = {}) {
    const t = now();
    for (const [k, list] of store) {
      const live = list.filter((s) => t - s.at <= ttlMs);
      if (live.length) store.set(k, live); else store.delete(k);
    }
    const live = store.get(key) || [];
    const want = asOf === undefined || asOf === '' ? NaN : Date.parse(String(asOf));
    const hit = reuse ? (Number.isNaN(want) ? live[0] : live.find((s) => s.at === want)) : undefined;
    if (hit) return { value: hit.value, at: hit.at, reused: true };
    const value = await load();
    // asOf — ключ снимка: два чтения в одну миллисекунду не должны получить один asOf.
    let at = t;
    while (live.some((s) => s.at === at)) at += 1;
    store.set(key, [{ at, value }, ...live].slice(0, perKey));
    return { value, at, reused: false };
  };
}

/**
 * Ответ oq_list. total — документов после фильтров; offset — начало окна (если не 0); next_offset — откуда продолжить,
 * пока документы остались (за limit или за потолком размера). shown и truncated — только когда окно урезал потолок
 * размера, а не limit. Документ больше потолка целиком не влезет ни в какое окно: его id — в oversized, next_offset
 * шагает дальше, сам документ — через oq_get.
 */
export function fitList(total, docs, from = 0, extra = {}) {
  const shape = (k) => {
    const oversized = k === 0 && docs.length > 0;
    const next = from + (oversized ? 1 : k);
    return {
      total,
      ...(from ? { offset: from } : {}),
      ...(k < docs.length ? { shown: k, truncated: true } : {}),
      ...(oversized ? { oversized: [docs[0].id] } : {}),
      // «ещё N»: агент видит, что список не весь, не считая total − offset сам.
      ...(next < total ? { next_offset: next, more: `ещё ${total - next}` } : {}),
      ...extra,
      docs: docs.slice(0, k),
    };
  };
  let n = docs.length;
  while (n > 0 && JSON.stringify(shape(n), null, 1).length > OUT_MAX) n = Math.floor(n * 0.8);
  return shape(n);
}

/**
 * Ответ oq_history: события новыми первыми и только целиком — не влезли старые, их нет в events, а shown и truncated
 * это говорят (раньше ответ резался по символам посреди JSON). Одно событие больше потолка — shown: 0, нужен brief.
 */
export function fitEvents(events, { brief = false, briefAuto = false } = {}) {
  const list = brief ? events.map((e) => (e && e.after && typeof e.after === 'object' ? { ...e, after: briefDeep(e.after) } : e)) : events;
  const shape = (k) => ({
    total: list.length,
    ...(briefAuto ? { briefAuto: true } : {}),
    ...(k < list.length ? { shown: k, truncated: true, hint: brief ? 'старые события — в консоли, /history' : 'не влезли — brief: true (длинные строки — начало и длина, большие массивы — их длина)' } : {}),
    events: list.slice(0, k),
  });
  const all = shape(list.length);
  if (JSON.stringify(all, null, 1).length <= OUT_MAX) return all;
  // Сколько влезает — один проход по длинам событий (линзы #111: шаг ×0,8 показывал 40 из 48 влезающих и
  // сериализовал до 11 МБ на 50 событий). Событие внутри ответа — свой JSON, 2 пробела отступа на строку и «,\n»;
  // запас 8 — скобки массива и цифры shown. Оценка сверху, проверка ниже — страховка.
  let size = JSON.stringify(shape(0), null, 1).length + 8;
  let n = 0;
  for (const e of list) {
    const s = JSON.stringify(e, null, 1) ?? 'null';
    size += s.length + 2 * s.split('\n').length + 2;
    if (size > OUT_MAX) break;
    n += 1;
  }
  while (n > 0 && JSON.stringify(shape(n), null, 1).length > OUT_MAX) n -= 1;
  return shape(n);
}

/**
 * Ответ oq_history: полные события не влезли все — сразу brief с briefAuto: true. Линза ресурсов #543: агент на
 * 3 из 50 событий (84 тыс. символов) повторял вызов с brief — 121 тыс. символов вместо 37 тыс.
 */
export function historyReply(events, { brief = false } = {}) {
  const r = fitEvents(events, { brief });
  return brief || !r.truncated ? r : fitEvents(events, { brief: true, briefAuto: true });
}

/**
 * Ответ oq_history по ответу консоли r (GET /history с limit=n): окно — не больше n. Консоль старой версии параметры
 * не знает и отдаёт 50 полных событий — окно режется здесь, before и keys_only не работают (пометка console). Окно
 * урезал потолок ответа — next не отдаётся: он указывает за последнее событие окна консоли, а не за последнее
 * показанное, и агент пропустил бы события (линза Claude #360, B2).
 */
export function historyOut(r, { n, keysOnly = false, brief = false }) {
  const all = Array.isArray(r?.events) ? r.events : [];
  const legacy = all.length > n || (keysOnly && all.some((e) => e && 'after' in e && !('keys' in e)));
  const out = historyReply(all.slice(0, n), { brief });
  if (legacy) return { ...out, console: 'консоль старой версии: before и keys_only не поддерживает, страниц нет — свежие события' };
  if (out.truncated) return { ...out, hint: `не влезли все ${n} — тот же вызов с меньшим limit (или keys_only)` };
  return typeof r?.next === 'string' ? { ...out, next: r.next } : out;
}

/**
 * brief для события истории: строки длиннее BRIEF_TEXT — начало и <поле>Len; массив, чей JSON длиннее BRIEF_TEXT
 * (cards строки плана), — его длина <поле>Count, как cardsCount в oq_list; вложенный объект (inbox) — то же правило,
 * глубже двух уровней — число ключей <поле>Keys. Линзы #111: briefDoc не трогал вложенное, и строка плана со 150
 * карточками давала shown 0–1 и в brief.
 */
export function briefDeep(doc, depth = 2) {
  const out = {};
  for (const [k, v] of Object.entries(doc)) {
    if (typeof v === 'string' && v.length > BRIEF_TEXT) {
      out[k] = `${v.slice(0, BRIEF_TEXT)}…`;
      out[`${k}Len`] = v.length;
    } else if (Array.isArray(v)) {
      if (JSON.stringify(v).length > BRIEF_TEXT) out[`${k}Count`] = v.length;
      else out[k] = v;
    } else if (v && typeof v === 'object') {
      if (depth > 0) out[k] = briefDeep(v, depth - 1);
      else out[`${k}Keys`] = Object.keys(v).length;
    } else out[k] = v;
  }
  return out;
}

/** Текст ответа инструмента: JSON целиком или ошибка с размером — обрезанный JSON агент не разберёт. */
export function replyText(out, max = 100_000) {
  const text = JSON.stringify(out, null, 1);
  if (text === undefined || text.length <= max) return { text: text ?? 'null' };
  return { text: `Ответ ${text.length} символов больше потолка ${max} — сузьте запрос (oq_list — фильтры, limit, brief; oq_history — brief).`, isError: true };
}

/**
 * Ответ oq_put и oq_patch (OPS-18, AC-1): только то, что нужно для следующей правки, — {id, version, updatedAt}
 * и итоговый status строки работ, если он есть (SE-164). Документ целиком (у s-пункта с командами — до 12 КБ)
 * агент перечитывает oq_get, если он ему нужен.
 */
export function writeAck(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return doc;
  const status = doc.data && typeof doc.data === 'object' ? doc.data.status : undefined;
  return { id: doc.id, version: doc.version, updatedAt: doc.updatedAt, ...(status !== undefined ? { status } : {}) };
}

/**
 * Ответ oq_agent_status (SE-164): своя отметка коротко — {id, version, updatedAt, agentStatus, agentBy}, без ответа
 * владельца и заметок; документ checks целиком — oq_get checks/<id>.
 */
export function statusAck(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return doc;
  const d = doc.data && typeof doc.data === 'object' ? doc.data : {};
  return {
    ...writeAck(doc),
    ...(d.agentStatus !== undefined ? { agentStatus: d.agentStatus } : {}),
    ...(d.agentBy !== undefined ? { agentBy: d.agentBy } : {}),
  };
}

// Поля data в кратком oq_get: что это за документ, чей он и в каком он состоянии. body, cmd, cmd2, after, options,
// inbox.text и списки карточек — только в полном ответе.
const GET_BRIEF_FIELDS = ['kind', 'title', 'source', 'status', 'session', 'track'];

/**
 * Краткий oq_get (OPS-18, AC-1): версия и время документа, GET_BRIEF_FIELDS из data и отметка checks пункта
 * (ответил ли владелец, статус агента, прочитан ли ответ). Строки длиннее BRIEF_TEXT — начало и длина, как в brief списка.
 * check — документ checks/<id> пункта или null (ответа и статуса ещё нет).
 */
export function getBrief(doc, check) {
  const data = doc?.data && typeof doc.data === 'object' ? doc.data : {};
  const picked = {};
  for (const k of GET_BRIEF_FIELDS) if (data[k] !== undefined) picked[k] = data[k];
  const out = { id: doc?.id, version: doc?.version, updatedAt: doc?.updatedAt, ...(doc?.product ? { product: doc.product } : {}), ...briefDoc(picked) };
  if (check !== undefined) {
    const c = check?.data ?? null;
    out.check = c
      ? briefDoc({
        ...(c.done !== undefined ? { done: c.done } : {}),
        ...(c.choice !== undefined ? { choice: c.choice } : {}),
        ...(c.agentStatus !== undefined ? { agentStatus: c.agentStatus } : {}),
        ...(c.agentBy !== undefined ? { agentBy: c.agentBy } : {}),
        unread: ownerAnswerUnread(c, doc?.id),
      })
      : null;
  }
  return out;
}

/** Строка списка work: у плана cards — числом, у памятки (окно «Памятки» на /queue) текст и команды — размерами. */
export function workBrief(d) {
  const { cards, ...data } = d.data;
  // Памятка владельцу (окно «Памятки» на /queue): текст и команды — через oq_get, в списке только размеры.
  if (data.kind === 'memo') {
    const { body, cmds, ...rest } = data;
    return { id: d.id, version: d.version, ...rest, bodyLen: typeof body === 'string' ? body.length : 0, cmdsCount: Array.isArray(cmds) ? cmds.length : 0 };
  }
  return { id: d.id, version: d.version, ...data, ...(Array.isArray(cards) ? { cardsCount: cards.length } : {}) };
}
