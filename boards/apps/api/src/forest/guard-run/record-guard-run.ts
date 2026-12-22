import { redact } from "@kaneo/redact";
import { and, desc, eq } from "drizzle-orm";
import db from "../../database";
import { cardMetaTable, guardRunTable } from "../../database/forest-schema";
import { activityTable, taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import { insertChildCard } from "../card/insert-child-card";
import { ForestError } from "../forest-error";
import { setHistoryActor } from "../history/history-fields";
import { parsePermanenceParams } from "../permanence/permanence-params";
import type { Tx } from "../tx";
import { decideRun, type RunKey } from "./run-order";

export type GuardRunInput = {
  status: "green" | "red";
  runUrl: string;
  summary: string | null;
  source: "ci" | "script" | "nerve" | "manual";
  ranAt: Date;
  key: RunKey;
};

export type GuardRunResult = {
  id: string;
  duplicate: boolean;
  applied: boolean;
  bugTaskId: string | null;
  bugCreated: boolean;
  commented: boolean;
};

type Event = [type: string, data: Record<string, unknown>];

// The guard writes its bugs and comments under this name.
const GUARD_SOURCE = "guard";
// Rule 7: the bug's severity comes from the params; check params have none
// yet, so it is the default.
const BUG_SEVERITY = "medium";

const runOrder = [
  desc(guardRunTable.runCreatedAt),
  desc(guardRunTable.attempt),
  desc(guardRunTable.runId),
];

async function lastRunKey(tx: Tx, taskId: string): Promise<RunKey | null> {
  const [row] = await tx
    .select({
      runCreatedAt: guardRunTable.runCreatedAt,
      attempt: guardRunTable.attempt,
      runId: guardRunTable.runId,
    })
    .from(guardRunTable)
    .where(eq(guardRunTable.taskId, taskId))
    .orderBy(...runOrder)
    .limit(1);
  return row ?? null;
}

// The bug of the newest red run whose bug still exists, if it is not closed.
// A deleted bug clears its link (set null), so the next red makes a new one.
async function openBug(tx: Tx, taskId: string) {
  const [row] = await tx
    .select({
      id: taskTable.id,
      projectId: taskTable.projectId,
      completedAt: taskTable.completedAt,
    })
    .from(guardRunTable)
    .innerJoin(taskTable, eq(taskTable.id, guardRunTable.bugTaskId))
    .where(
      and(eq(guardRunTable.taskId, taskId), eq(guardRunTable.status, "red")),
    )
    .orderBy(...runOrder)
    .limit(1);
  return row && row.completedAt === null ? row : null;
}

function runText(run: GuardRunInput) {
  return run.summary ? `${run.runUrl}\n\n${run.summary}` : run.runUrl;
}

// The card's guard row under FOR UPDATE: two runs of one card wait for each
// other, so two reds at once give one bug (rule 7).
async function lockCheckCard(
  tx: Tx,
  taskId: string,
  route: "card" | "workspace",
) {
  const [card] = await tx
    .select({
      permanence: cardMetaTable.permanence,
      params: cardMetaTable.permanenceParams,
      projectId: taskTable.projectId,
      title: taskTable.title,
    })
    .from(cardMetaTable)
    .innerJoin(taskTable, eq(taskTable.id, cardMetaTable.taskId))
    .where(eq(cardMetaTable.taskId, taskId))
    .for("update", { of: cardMetaTable });
  if (card?.permanence !== "check") {
    throw new ForestError("not_check", "guard runs go to a check card only");
  }
  const parsed = parsePermanenceParams("check", card.params);
  const guard = parsed.ok
    ? (parsed.params.guard as { kind?: string } | undefined)
    : undefined;
  if (route === "card" && guard?.kind === "ci") {
    throw new ForestError(
      "ci_card",
      "a ci card takes runs only from CI, through the workspace route",
    );
  }
  return card;
}

async function writeRun(
  tx: Tx,
  input: {
    workspaceId: string;
    taskId: string;
    route: "card" | "workspace";
    actorId: string;
    run: GuardRunInput;
  },
  events: Event[],
): Promise<GuardRunResult> {
  const { workspaceId, taskId, run } = input;
  const card = await lockCheckCard(tx, taskId, input.route);
  const [same] = await tx
    .select({ id: guardRunTable.id, bugTaskId: guardRunTable.bugTaskId })
    .from(guardRunTable)
    .where(
      and(
        eq(guardRunTable.taskId, taskId),
        eq(guardRunTable.runUrl, run.runUrl),
      ),
    );
  if (same) {
    return {
      id: same.id,
      duplicate: true,
      applied: false,
      bugTaskId: same.bugTaskId,
      bugCreated: false,
      commented: false,
    };
  }
  const bug = run.status === "red" ? await openBug(tx, taskId) : null;
  const decision = decideRun({
    status: run.status,
    key: run.key,
    last: await lastRunKey(tx, taskId),
    openBugId: bug?.id ?? null,
  });
  await setHistoryActor(tx, input.actorId);

  let bugTaskId: string | null = null;
  if (decision.bug === "create") {
    const { task, relation } = await insertChildCard(tx, {
      parent: { id: taskId, projectId: card.projectId },
      title: `Красный прогон сторожа: ${card.title}`,
      description: `Сторож карточки «${card.title}» красный.\n\nПрогон: ${runText(run)}`,
    });
    await tx.insert(cardMetaTable).values({
      taskId: task.id,
      workspaceId,
      kind: "bug",
      severity: BUG_SEVERITY,
      updatedBy: input.actorId,
    });
    bugTaskId = task.id;
    events.push(
      [
        "task.created",
        {
          ...task,
          taskId: task.id,
          userId: "",
          type: "created",
          content: null,
          source: GUARD_SOURCE,
        },
      ],
      [
        "task-relation.created",
        { ...relation, taskId, projectId: card.projectId, userId: "" },
      ],
    );
  }
  if (decision.bug === "comment" && bug) {
    const content = `Снова красный прогон: ${runText(run)}`;
    const [activity] = await tx
      .insert(activityTable)
      .values({
        taskId: bug.id,
        type: "comment",
        userId: null,
        content,
        externalSource: GUARD_SOURCE,
        externalUserName: GUARD_SOURCE,
      })
      .returning();
    bugTaskId = bug.id;
    if (activity) {
      events.push([
        "comment.created",
        {
          ...activity,
          comment: `**${GUARD_SOURCE}** commented:\n> ${content}`,
          projectId: bug.projectId,
        },
      ]);
    }
  }
  const [row] = await tx
    .insert(guardRunTable)
    .values({
      workspaceId,
      taskId,
      status: run.status,
      source: run.source,
      runUrl: run.runUrl,
      summary: run.summary,
      ranAt: run.ranAt,
      runCreatedAt: run.key.runCreatedAt,
      attempt: run.key.attempt,
      runId: run.key.runId,
      bugTaskId,
    })
    .returning({ id: guardRunTable.id });
  if (!row) throw new Error("guard_run insert returned nothing");
  if (decision.applies) {
    events.push(["task.updated", { taskId, projectId: card.projectId }]);
  }
  return {
    id: row.id,
    duplicate: false,
    applied: decision.applies,
    bugTaskId,
    bugCreated: decision.bug === "create",
    commented: decision.bug === "comment",
  };
}

// One run of one check card (TB-45 rule 7), shared by the card route and the
// workspace route (S45-4b). The link and the summary are redacted once, here:
// the run row, the bug card, its comment and the events get the same text. A
// repeat of a run gives the same redacted link, so it still finds its row.
// The events go out after the commit; a failed publish does not undo the run.
export async function recordGuardRun(input: {
  workspaceId: string;
  taskId: string;
  route: "card" | "workspace";
  actorId: string;
  run: GuardRunInput;
}): Promise<GuardRunResult> {
  const summary =
    input.run.summary === null ? null : redact(input.run.summary).text;
  const runUrl = redact(input.run.runUrl).text;
  const run = { ...input.run, runUrl, summary };
  const events: Event[] = [];
  const result = await db.transaction((tx) =>
    writeRun(tx, { ...input, run }, events),
  );
  for (const [type, data] of events) {
    await publishEvent(type, data).catch((error: unknown) => {
      console.error(`guard-run: ${type} not published`, error);
    });
  }
  return result;
}
