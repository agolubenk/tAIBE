#!/usr/bin/env node
// Brings a live board to products.json over REST with a user API key: adds the
// planned cards it lacks (with their plan key in the card fields, so the seed
// later sees them as present). The board owns a card's status: a card whose
// status differs from the plan is left alone and reported.
// The seed itself only adds; this is for a board that is already in use.
// Run the seed first: it adds cards with their meta, links and sectors, and a
// card added here gets only its plan key. A description grows only while the
// board still holds the planned text's beginning: a text someone rewrote stays.
// Cards are matched by the plan key (card meta backlogId), never by number or
// title, so cards added by hand on the board are left alone.
// An API key is an agent to the guard: it rewrites no seeded text without the
// owner's «да». On the VPS the seed (install.sh) brings
// untouched cards to the plan; this is for boards without that shell.
// Dry run by default; --apply writes.
//   T_BOARDS_API_KEY=… node apply-plan.mjs [--apply] [--product aiboards-eval]
import { readFileSync } from "node:fs";

const base = (
  process.env.T_BOARDS_URL ?? "https://d4dev.admin.hrhelper.space"
).replace(/\/$/, "");
const key = process.env.T_BOARDS_API_KEY;
const apply = process.argv.includes("--apply");
const only = process.argv.includes("--product")
  ? process.argv[process.argv.indexOf("--product") + 1]
  : null;
if (!key) {
  console.error("нет T_BOARDS_API_KEY");
  process.exit(1);
}
const plan = JSON.parse(
  readFileSync(new URL("./products.json", import.meta.url), "utf8"),
);

const RETRIES = 5;
const MAX_DELAY_MS = 60_000;
const MIN_DELAY_MS = 500;
const MAX_429_STREAK = 10;
let streak429 = 0;

class RateLimitExhaustedError extends Error {}

async function api(path, init = {}) {
  const method = init.method ?? "GET";
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        ...init.headers,
      },
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (res.status === 429) {
      streak429++;
      if (streak429 > MAX_429_STREAK) {
        throw new RateLimitExhaustedError(
          `лимит запросов (${streak429} ответов 429 подряд) — прогон остановлен`,
        );
      }
    } else {
      streak429 = 0;
    }
    if (res.status === 429 && method === "GET" && attempt <= RETRIES) {
      const retryAfter = Number.parseFloat(res.headers.get("retry-after"));
      if (Number.isFinite(retryAfter) && retryAfter * 1000 > MAX_DELAY_MS) {
        throw new RateLimitExhaustedError(
          `лимит запросов: сервер просит подождать ${Math.ceil(retryAfter)} с — дольше ${MAX_DELAY_MS / 1000} с, прогон остановлен`,
        );
      }
      const delay = Number.isFinite(retryAfter)
        ? Math.max(retryAfter * 1000, MIN_DELAY_MS)
        : Math.min(1000 * attempt, MAX_DELAY_MS);
      console.log(
        `… лимит запросов (429) на ${method} ${path} — пауза ${Math.ceil(delay / 1000)} с`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    if (!res.ok)
      throw new Error(
        `${method} ${path} → ${res.status} ${text.slice(0, 300)}`,
      );
    return text ? JSON.parse(text) : null;
  }
}
const list = (x) => (Array.isArray(x) ? x : (x?.data ?? []));

async function boardTasks(projectId) {
  const tasks = [];
  for (let page = 1; ; page++) {
    const board = await api(
      `/api/task/tasks/${projectId}?limit=100&page=${page}`,
    );
    for (const column of board.data.columns) tasks.push(...column.tasks);
    tasks.push(...board.data.plannedTasks);
    if (page >= (board.pagination?.totalPages ?? 1)) return tasks;
  }
}

async function extendDescription(task, card) {
  const live = (await api(`/api/task/${task.id}`)).description ?? "";
  if (live === card.description) return;
  if (!card.description.startsWith(live)) {
    console.log(`= ${card.key}: описание правили на доске — не трогаю`);
    return;
  }
  console.log(`+ ${card.key}: описание дополнено`);
  if (!apply) return;
  await api(`/api/task/description/${task.id}`, {
    method: "PUT",
    body: JSON.stringify({ description: card.description }),
  });
}

const workspaces = list(await api("/api/workspace"));
let failed = 0;
for (const product of plan.products) {
  if (only && product.slug !== only) continue;
  const ws = workspaces.find((w) => w.slug === product.slug);
  if (!ws) {
    console.log(`${product.slug}: нет на доске — сначала seed`);
    continue;
  }
  const projects = list(await api(`/api/project?workspaceId=${ws.id}`));
  for (const planned of product.projects) {
    if (!planned.cards.length) continue;
    const project = projects.find(
      (p) => p.slug?.toLowerCase() === planned.key.toLowerCase(),
    );
    if (!project) {
      console.log(`${product.slug}/${planned.key}: проекта нет — сначала seed`);
      continue;
    }
    const byKey = new Map();
    let unread = 0;
    for (const task of await boardTasks(project.id)) {
      try {
        const meta = await api(`/api/forest/${ws.id}/cards/${task.id}/meta`);
        if (meta?.backlogId) byKey.set(meta.backlogId, task);
      } catch (error) {
        if (error instanceof RateLimitExhaustedError) throw error;
        failed++;
        unread++;
        console.error(`! ${task.id}: ${error.message}`);
      }
    }
    for (const card of planned.cards) {
      const task = byKey.get(card.key);
      try {
        if (!task && unread) {
          // The card may be on the board among the unread ones: adding it
          // would make a duplicate with the same plan key.
          throw new Error(
            `не прочитаны поля карточек проекта (${unread}) — не создаю, чтобы не сделать дубль`,
          );
        }
        if (!task) {
          console.log(`+ ${card.key} ${card.status} «${card.title}»`);
          if (!apply) continue;
          const body = {
            title: card.title,
            description: card.description,
            priority: card.priority,
            status: card.status,
          };
          const created = await api(`/api/task/${project.id}`, {
            method: "POST",
            body: JSON.stringify(body),
          });
          await api(`/api/forest/${ws.id}/cards/${created.id}/meta`, {
            method: "PUT",
            body: JSON.stringify({ backlogId: card.key }),
          });
        } else {
          if (task.status !== card.status) {
            console.log(
              `= ${card.key}: статус на доске (${task.status}) не совпадает с планом (${card.status}) — не трогаю`,
            );
          }
          await extendDescription(task, card);
        }
      } catch (error) {
        if (error instanceof RateLimitExhaustedError) throw error;
        failed++;
        console.error(`! ${card.key}: ${error.message}`);
      }
    }
  }
}
console.log(
  apply ? `применено, ошибок: ${failed}` : "сухой прогон — для записи --apply",
);
process.exit(failed ? 1 : 0);
