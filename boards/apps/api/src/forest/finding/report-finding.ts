import { redact } from "@kaneo/redact";
import db from "../../database";
import { cardMetaTable } from "../../database/forest-schema";
import { activityTable, taskRelationTable } from "../../database/schema";
import { publishEvent } from "../../events";
import { insertCard } from "../card/insert-card";
import { setHistoryActor } from "../history/history-fields";
import type { FindingBody, FindingResult } from "../routes/finding-schema";
import type { Tx } from "../tx";
import { decideFinding } from "./decide-finding";
import {
  assertFindingProject,
  cardHasRun,
  cardsForCaller,
  FINDING_SOURCE,
  fingerprintCards,
  lockFingerprint,
  repeatText,
  runLine,
} from "./finding-cards";

type FindingInput = {
  workspaceId: string;
  userId: string;
  actorId: string;
  finding: FindingBody;
};

type Event = [type: string, data: Record<string, unknown>];

const DEFAULT_SEVERITY = "medium";

function cardText(finding: FindingBody, regression: boolean) {
  const parts = [
    regression
      ? "Регрессия: находка с этим отпечатком уже была закрыта (связанная карточка)."
      : null,
    finding.description || null,
    finding.runUrl ? runLine(finding.runUrl) : null,
    `Источник: ${finding.source} · отпечаток: \`${finding.fingerprint}\``,
  ];
  return parts.filter(Boolean).join("\n\n");
}

async function comment(
  tx: Tx,
  card: { id: string; projectId: string },
  content: string,
  events: Event[],
) {
  const [activity] = await tx
    .insert(activityTable)
    .values({
      taskId: card.id,
      type: "comment",
      userId: null,
      content,
      externalSource: FINDING_SOURCE,
      externalUserName: FINDING_SOURCE,
    })
    .returning();
  if (activity) {
    events.push([
      "comment.created",
      {
        ...activity,
        comment: `**${FINDING_SOURCE}** commented:\n> ${content}`,
        projectId: card.projectId,
      },
    ]);
  }
}

async function createCard(
  tx: Tx,
  input: FindingInput,
  regressionOf: { id: string; projectId: string } | null,
  events: Event[],
) {
  const { finding } = input;
  const task = await insertCard(tx, {
    projectId: finding.projectId,
    title: finding.title,
    description: cardText(finding, regressionOf !== null),
  });
  await tx.insert(cardMetaTable).values({
    taskId: task.id,
    workspaceId: input.workspaceId,
    kind: "bug",
    severity: finding.severity ?? DEFAULT_SEVERITY,
    files: finding.files ?? [],
    fingerprint: finding.fingerprint,
    findingSource: finding.source,
    updatedBy: input.actorId,
  });
  events.push([
    "task.created",
    {
      ...task,
      taskId: task.id,
      userId: "",
      type: "created",
      content: null,
      source: FINDING_SOURCE,
    },
  ]);
  if (regressionOf) {
    const [relation] = await tx
      .insert(taskRelationTable)
      .values({
        sourceTaskId: task.id,
        targetTaskId: regressionOf.id,
        relationType: "related",
      })
      .returning();
    if (relation) {
      events.push([
        "task-relation.created",
        { ...relation, taskId: task.id, projectId: task.projectId, userId: "" },
      ]);
    }
  }
  return task.id;
}

async function writeFinding(
  tx: Tx,
  input: FindingInput,
  events: Event[],
): Promise<FindingResult> {
  const { workspaceId, finding } = input;
  await lockFingerprint(tx, workspaceId, finding.fingerprint);
  const cards = await cardsForCaller(
    tx,
    input.userId,
    await fingerprintCards(tx, workspaceId, finding.fingerprint),
  );
  const repeat = repeatText(finding.runUrl);
  const open = cards.find((card) => !card.closed);
  const seen = open ? await cardHasRun(tx, open.id, finding.runUrl) : false;
  const decision = decideFinding(cards, seen);
  if (decision.action === "unchanged") {
    return { taskId: decision.taskId, action: "unchanged", regressionOf: null };
  }
  if (decision.action === "comment") {
    const card = open ?? { id: decision.taskId, projectId: finding.projectId };
    await comment(tx, card, repeat, events);
    return { taskId: card.id, action: "commented", regressionOf: null };
  }
  await assertFindingProject(tx, workspaceId, finding.projectId);
  await setHistoryActor(tx, input.actorId);
  const previous = cards.find((card) => card.id === decision.regressionOf);
  const taskId = await createCard(tx, input, previous ?? null, events);
  return {
    taskId,
    action: "created",
    regressionOf: previous?.id ?? null,
  };
}

// One finding of CI or a review (TB-170, S23-4). The text is redacted once,
// here: the card, its comment and the events get the same text. The events
// go out after the commit; a failed publish does not undo the finding.
export async function reportFinding(
  input: FindingInput,
): Promise<FindingResult> {
  const clean = (text: string) => redact(text).text;
  const finding: FindingBody = {
    ...input.finding,
    title: clean(input.finding.title),
    description: clean(input.finding.description),
    files: input.finding.files?.map(clean),
    runUrl: input.finding.runUrl ? clean(input.finding.runUrl) : undefined,
  };
  const events: Event[] = [];
  const result = await db.transaction((tx) =>
    writeFinding(tx, { ...input, finding }, events),
  );
  for (const [type, data] of events) {
    await publishEvent(type, data).catch((error: unknown) => {
      console.error(`finding: ${type} not published`, error);
    });
  }
  return result;
}
