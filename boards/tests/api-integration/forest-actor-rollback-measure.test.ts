import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import {
  agentProfileTable,
  cardHistoryTable,
} from "../../apps/api/src/database/forest-schema";
import { resetTestDatabase } from "./helpers/database";
import { createForest } from "./helpers/forest";

// R-023 S43-1 acceptance 11 (TB-43): 50 000 history rows on 2 000 cards. The
// actor made one edit on each card in the period; 48 000 rows are other
// actors' noise. Both actor forms: the exact agent:<userId> and the prefix
// key:K:<label>. The numbers go to the PR from the CI log.

type Forest = Awaited<ReturnType<typeof createForest>>;

const CARDS = 2000;
const NOISE = 48_000;
const PLAN_RUNS = 20;
const PLAN_P95_MS = 300;
const ROLLBACK_MS = 15_000;

async function seed(forest: Forest, actorOf: (card: number) => string) {
  const projectId = forest.project.id;
  await db.execute(sql`
    insert into task (id, project_id, title, status, priority, number, position)
    select 'm-' || g, ${projectId}, 't' || g, 'to-do', 'high', null, g
    from generate_series(1, ${CARDS}) g`);
  await db.execute(sql`
    insert into card_history (task_id, kind, revision, changes, actor_id, created_at)
    select 'm-' || (1 + g % ${CARDS}), 'task', 1,
      '{"description": {"from": "a", "to": "b"}}'::jsonb,
      case when g % 5 = 0 then null else 'key:noise' || (g % 40) || ':s' end,
      (clock_timestamp() at time zone 'utc') - (g || ' seconds')::interval
    from generate_series(1, ${NOISE}) g`);
  const rows = Array.from({ length: CARDS }, (_, i) => ({
    taskId: `m-${i + 1}`,
    kind: "task",
    revision: 1,
    changes: { priority: { from: "low", to: "high" } },
    actorId: actorOf(i),
  }));
  for (let i = 0; i < rows.length; i += 500) {
    await db.insert(cardHistoryTable).values(rows.slice(i, i + 500));
  }
  await db.execute(sql`analyze card_history`);
}

async function measure(forest: Forest, actor: string, label: string) {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const times: number[] = [];
  let revert = 0;
  for (let i = 0; i < PLAN_RUNS; i++) {
    const start = performance.now();
    const res = await forest.owner("/actors/rollback-plan", { actor, since });
    times.push(performance.now() - start);
    expect(res.status).toBe(200);
    revert = res.body.counts.revert;
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.ceil(PLAN_RUNS * 0.95) - 1] ?? Infinity;
  expect(revert).toBe(CARDS);

  const start = performance.now();
  const done = await forest.owner("/actors/rollback", {
    actor,
    since,
    expectEdits: revert,
  });
  const rollbackMs = performance.now() - start;
  expect(done.status).toBe(200);
  expect(done.body.counts.reverted).toBe(200);

  const collate = await db.execute(
    sql`select datcollate from pg_database where datname = current_database()`,
  );
  console.info(
    `[TB-43 measure] ${label}: plan p95 ${p95.toFixed(0)} ms (min ${times[0]?.toFixed(0)}, max ${times.at(-1)?.toFixed(0)}), rollback 200 edits ${rollbackMs.toFixed(0)} ms, lc_collate ${JSON.stringify(collate.rows[0])}`,
  );
  expect(p95).toBeLessThanOrEqual(PLAN_P95_MS);
  expect(rollbackMs).toBeLessThanOrEqual(ROLLBACK_MS);
}

describe("API integration: rollback of one actor, measure (R-023 acceptance 11)", () => {
  beforeEach(resetTestDatabase);

  it("prefix form key:K:<label>", { timeout: 180_000 }, async () => {
    const forest = await createForest();
    const [key] = await db
      .select({ id: schema.apikeyTable.id })
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.referenceId, forest.ownerId));
    if (!key) throw new Error("no key");
    await seed(forest, (card) => `key:${key.id}:s${card % 3}`);
    await db
      .update(schema.apikeyTable)
      .set({ enabled: false })
      .where(eq(schema.apikeyTable.id, key.id));
    await measure(forest, `key:${key.id}`, "key prefix");
  });

  it("exact form agent:<userId>", { timeout: 180_000 }, async () => {
    const forest = await createForest();
    const [agent] = await db
      .insert(schema.userTable)
      .values({
        id: `agent-${randomUUID()}`,
        email: `${randomUUID()}@example.com`,
        emailVerified: true,
        name: "Measured agent",
        role: "agent",
      })
      .returning();
    if (!agent) throw new Error("no agent");
    await db.insert(agentProfileTable).values({
      userId: agent.id,
      ownerId: forest.ownerId,
      harness: "test",
      session: "measure",
      disabledAt: new Date(),
    });
    await seed(forest, () => `agent:${agent.id}`);
    await measure(forest, `agent:${agent.id}`, "agent exact");
  });
});
