import { createHash } from "node:crypto";
import { defaultCounter } from "@kaneo/agent-format";
import { redactDeep } from "@kaneo/redact/restore";
import { and, desc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import {
  agentJournalTable,
  ownerApprovalTable,
  sessionWorkStateTable,
  taskLeaseTable,
} from "../../database/forest-schema";
import { commentTable, projectTable, taskTable } from "../../database/schema";
import { projectAccessCondition } from "../../project-access/project-access-condition";
import type { ForestActor } from "../actor";
import { actorMatches } from "../history/actor-edits";
import { parseActor } from "../history/actor-ref";
import { actorName } from "../history/actor-trace";
import { writeJournal } from "../journal";

// TB-10 (а) / TB-139: the handoff packet of a line (an actor: agent:<id> or
// key:<keyId>[:label]). The heir reads it, then acknowledges it: the ack
// writes handoff.ack on every card the reader could open and on the line
// itself. The packet is built on every call and stored nowhere; section
// fingerprints let the ack tell which section changed (spec v1.1).

export const LINE_PACKET_VERSION = 1;
export const LINE_PACKET_CARDS_MAX = 10;
export const LINE_PACKET_APPROVALS_MAX = 5;
export const LINE_PACKET_WINDOW_MS = 24 * 60 * 60 * 1000;
export const LINE_PACKET_TOKEN_BUDGET = 2000;

const TEXT_MAX = {
  name: 80,
  title: 140,
  step: 400,
  branch: 120,
  waiting: 200,
  reason: 200,
} as const;
type Caps = { [K in keyof typeof TEXT_MAX]: number };

const SECTIONS = ["line", "state", "cards", "approvals", "queue"] as const;
export type LinePacketSection = (typeof SECTIONS)[number];
export type LinePacketSections = Record<LinePacketSection, string> & {
  total: string;
};

export type LinePacket = {
  version: number;
  untrusted: true;
  builtAt: string;
  line: { id: string; name: string; kind: "agent" | "key" | "bearer" };
  state: {
    step: string;
    branch: string | null;
    waiting: string | null;
    taskId: string | null;
    updatedAt: string;
  } | null;
  cards: {
    items: Array<{
      taskId: string;
      key: string | null;
      title: string;
      projectId: string;
      live: boolean;
    }>;
    total: number;
  };
  approvals: {
    items: Array<{
      id: string;
      action: string;
      targetId: string;
      reason: string | null;
      createdAt: string;
    }>;
    total: number;
  };
  queue: {
    tool: "oq_list";
    args: { collection: "items"; session: string };
    note: string;
  };
  lastAck: {
    at: string;
    actorId: string;
    actorName: string;
  } | null;
  sections: LinePacketSections;
  fingerprint: string;
};

const clip = (value: string | null | undefined, max: number) => {
  if (!value) return null;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

function sha256(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function fingerprints(
  packet: Omit<LinePacket, "sections" | "fingerprint" | "lastAck">,
) {
  const sections: Record<LinePacketSection, string> = {
    line: sha256(packet.line),
    state: sha256(
      packet.state
        ? {
            step: packet.state.step,
            branch: packet.state.branch,
            waiting: packet.state.waiting,
            taskId: packet.state.taskId,
          }
        : null,
    ),
    cards: sha256(packet.cards),
    approvals: sha256({
      total: packet.approvals.total,
      items: packet.approvals.items.map(
        ({ id, action, targetId, reason, createdAt }) => ({
          id,
          action,
          targetId,
          reason,
          createdAt,
        }),
      ),
    }),
    queue: sha256(packet.queue),
  };
  return {
    sections: { ...sections, total: sha256(sections) },
    fingerprint: sha256(sections),
  } as { sections: LinePacketSections; fingerprint: string };
}

export async function buildLinePacket({
  workspaceId,
  userId,
  lineId,
}: {
  workspaceId: string;
  userId: string;
  lineId: string;
}): Promise<LinePacket> {
  const ref = parseActor(lineId);
  if (!ref) {
    throw new HTTPException(400, {
      message:
        "line must be an actor id: agent:<id>, key:<keyId>[:label] or bearer:<id>[:label]",
    });
  }
  const now = new Date();
  const since = new Date(now.getTime() - LINE_PACKET_WINDOW_MS);

  const [stateRow] = await db
    .select({
      actorName: sessionWorkStateTable.actorName,
      step: sessionWorkStateTable.step,
      branch: sessionWorkStateTable.branch,
      waiting: sessionWorkStateTable.waiting,
      taskId: sessionWorkStateTable.taskId,
      updatedAt: sessionWorkStateTable.updatedAt,
    })
    .from(sessionWorkStateTable)
    .where(
      and(
        eq(sessionWorkStateTable.workspaceId, workspaceId),
        eq(sessionWorkStateTable.actorId, lineId),
      ),
    )
    .limit(1);

  const leases = await db
    .select({
      taskId: taskLeaseTable.taskId,
      holderName: taskLeaseTable.holderName,
      expiresAt: taskLeaseTable.expiresAt,
    })
    .from(taskLeaseTable)
    .innerJoin(taskTable, eq(taskTable.id, taskLeaseTable.taskId))
    .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
    .where(
      and(
        eq(taskLeaseTable.holderId, lineId),
        gte(taskLeaseTable.expiresAt, since),
        eq(projectTable.workspaceId, workspaceId),
      ),
    );

  // Comments carry the user, not the key: only an agent user has them
  // (same limit as the actor trace, R-023).
  const commentTasks =
    ref.kind === "agent"
      ? await db
          .selectDistinct({ taskId: commentTable.taskId })
          .from(commentTable)
          .innerJoin(taskTable, eq(taskTable.id, commentTable.taskId))
          .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
          .where(
            and(
              eq(commentTable.userId, ref.id),
              gte(commentTable.createdAt, since),
              eq(projectTable.workspaceId, workspaceId),
            ),
          )
      : [];

  const candidateIds = [
    ...new Set([
      ...leases.map((row) => row.taskId),
      ...commentTasks.map((row) => row.taskId),
      ...(stateRow?.taskId ? [stateRow.taskId] : []),
    ]),
  ];

  const leasesById = new Map(
    leases.map((row) => [
      row.taskId,
      { live: row.expiresAt.getTime() > now.getTime() },
    ]),
  );

  const knownTasks = candidateIds.length
    ? await db
        .select({
          taskId: taskTable.id,
          number: taskTable.number,
          title: taskTable.title,
          projectId: projectTable.id,
          projectSlug: projectTable.slug,
          accessible: sql<boolean>`${projectAccessCondition(userId, projectTable.id)}`,
        })
        .from(taskTable)
        .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
        .where(
          and(
            inArray(taskTable.id, candidateIds),
            eq(projectTable.workspaceId, workspaceId),
          ),
        )
    : [];

  const stateAccessible = stateRow
    ? stateRow.taskId
      ? knownTasks.some(
          (task) => task.taskId === stateRow.taskId && task.accessible,
        )
      : true
    : false;

  const rank = (taskId: string) => {
    if (leasesById.get(taskId)?.live) return 0;
    if (stateRow?.taskId === taskId) return 1;
    return 2;
  };

  const cards = knownTasks
    .filter((task) => task.accessible)
    .sort((a, b) => {
      const byRank = rank(a.taskId) - rank(b.taskId);
      if (byRank !== 0) return byRank;
      const byNumber =
        (a.number ?? Number.MAX_SAFE_INTEGER) -
        (b.number ?? Number.MAX_SAFE_INTEGER);
      return byNumber !== 0 ? byNumber : a.title.localeCompare(b.title);
    })
    .slice(0, LINE_PACKET_CARDS_MAX)
    .map((task) => ({
      taskId: task.taskId,
      key:
        task.number != null
          ? `${task.projectSlug.toUpperCase()}-${task.number}`
          : null,
      title: task.title,
      projectId: task.projectId,
      live: leasesById.get(task.taskId)?.live ?? false,
    }));

  const approvalRows = await db
    .select({
      id: ownerApprovalTable.id,
      action: ownerApprovalTable.action,
      targetId: ownerApprovalTable.targetId,
      reason: ownerApprovalTable.reason,
      createdAt: ownerApprovalTable.createdAt,
    })
    .from(ownerApprovalTable)
    .where(
      and(
        eq(ownerApprovalTable.workspaceId, workspaceId),
        eq(ownerApprovalTable.status, "pending"),
        gt(ownerApprovalTable.expiresAt, now),
        actorMatches(ownerApprovalTable.requestedById, ref),
      ),
    )
    .orderBy(desc(ownerApprovalTable.createdAt));

  const approvalItems = approvalRows.map((row) => ({
    id: row.id,
    action: row.action,
    targetId: row.targetId,
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
  }));

  const lineName =
    stateRow?.actorName ||
    leases.find((row) => row.holderName)?.holderName ||
    (await actorName(workspaceId, ref));

  const raw: Omit<LinePacket, "fingerprint" | "sections" | "lastAck"> = {
    version: LINE_PACKET_VERSION,
    untrusted: true as const,
    builtAt: now.toISOString(),
    line: {
      id: lineId,
      name: lineName ?? ref.base,
      kind: ref.kind,
    },
    state:
      stateAccessible && stateRow
        ? {
            step: stateRow.step,
            branch: stateRow.branch,
            waiting: stateRow.waiting,
            taskId: stateRow.taskId,
            updatedAt: stateRow.updatedAt.toISOString(),
          }
        : null,
    cards: {
      items: cards.map((card) => ({
        taskId: card.taskId,
        key: card.key,
        title: card.title,
        projectId: card.projectId,
        live: card.live,
      })),
      total: knownTasks.length,
    },
    approvals: {
      items: approvalItems,
      total: approvalRows.length,
    },
    queue: {
      tool: "oq_list" as const,
      args: {
        collection: "items" as const,
        session: ref.label ?? ref.base,
      },
      note: "Pass this call through the owner-queue MCP; the board does not read the queue.",
    },
  };

  const [ackRow] = await db
    .select({
      createdAt: agentJournalTable.createdAt,
      actorId: agentJournalTable.actorId,
      actorName: agentJournalTable.actorName,
    })
    .from(agentJournalTable)
    .where(
      and(
        eq(agentJournalTable.workspaceId, workspaceId),
        eq(agentJournalTable.action, "handoff.ack"),
        eq(agentJournalTable.targetType, "actor"),
        eq(agentJournalTable.targetId, lineId),
        eq(agentJournalTable.outcome, "allowed"),
      ),
    )
    .orderBy(desc(agentJournalTable.createdAt))
    .limit(1);

  const safe = redactDeep(raw);
  const lastAck = ackRow
    ? {
        at: ackRow.createdAt.toISOString(),
        actorId: ackRow.actorId,
        actorName: ackRow.actorName,
      }
    : null;

  let scale = 1;
  let cardLimit = LINE_PACKET_CARDS_MAX;
  let approvalLimit = LINE_PACKET_APPROVALS_MAX;
  let packet = renderPacket(
    safe,
    capsFor(scale),
    cardLimit,
    approvalLimit,
    lastAck,
  );
  let guard = 0;
  while (
    defaultCounter.count(JSON.stringify(packet)) > LINE_PACKET_TOKEN_BUDGET &&
    guard < 40
  ) {
    guard += 1;
    if (scale > 0.125) scale = Math.max(0.125, scale * 0.8);
    else if (approvalLimit > 0) approvalLimit -= 1;
    else if (cardLimit > 0) cardLimit -= 1;
    else scale = Math.max(0.01, scale * 0.5);
    packet = renderPacket(
      safe,
      capsFor(scale),
      cardLimit,
      approvalLimit,
      lastAck,
    );
  }
  return packet;
}

function capsFor(scale: number): Caps {
  return {
    name: Math.max(8, Math.floor(TEXT_MAX.name * scale)),
    title: Math.max(8, Math.floor(TEXT_MAX.title * scale)),
    step: Math.max(8, Math.floor(TEXT_MAX.step * scale)),
    branch: Math.max(8, Math.floor(TEXT_MAX.branch * scale)),
    waiting: Math.max(8, Math.floor(TEXT_MAX.waiting * scale)),
    reason: Math.max(8, Math.floor(TEXT_MAX.reason * scale)),
  };
}

function renderPacket(
  safe: Omit<LinePacket, "fingerprint" | "sections" | "lastAck">,
  caps: Caps,
  cardLimit: number,
  approvalLimit: number,
  lastAck: LinePacket["lastAck"],
): LinePacket {
  const packet: Omit<LinePacket, "fingerprint" | "sections" | "lastAck"> = {
    ...safe,
    line: {
      ...safe.line,
      name: clip(safe.line.name, caps.name) ?? safe.line.id,
    },
    state: safe.state
      ? {
          step: clip(safe.state.step, caps.step) ?? "",
          branch: clip(safe.state.branch, caps.branch),
          waiting: clip(safe.state.waiting, caps.waiting),
          taskId: safe.state.taskId,
          updatedAt: safe.state.updatedAt,
        }
      : null,
    cards: {
      items: safe.cards.items.slice(0, cardLimit).map((card) => ({
        ...card,
        title: clip(card.title, caps.title) ?? "",
      })),
      total: safe.cards.total,
    },
    approvals: {
      items: safe.approvals.items.slice(0, approvalLimit).map((approval) => ({
        ...approval,
        reason: clip(approval.reason, caps.reason),
      })),
      total: safe.approvals.total,
    },
  };
  const prints = fingerprints(packet);
  return { ...packet, lastAck, ...prints };
}

export type LinePacketAckBody = {
  line: string;
  fingerprint: string;
  sections?: Partial<Record<LinePacketSection, string>>;
  builtAt?: string;
};

export type LinePacketAckResult =
  | {
      status: "ok";
      acknowledged: number;
      repeated: boolean;
      fingerprint: string;
    }
  | {
      status: "stale";
      changed: string[];
      since: string;
      fingerprint: string;
    };

export async function ackLinePacket({
  workspaceId,
  userId,
  actor,
  body,
}: {
  workspaceId: string;
  userId: string;
  actor: ForestActor;
  body: LinePacketAckBody;
}): Promise<LinePacketAckResult> {
  const current = await buildLinePacket({
    workspaceId,
    userId,
    lineId: body.line,
  });
  const changed = SECTIONS.filter(
    (section) => body.sections?.[section] !== current.sections[section],
  );
  const fingerprintChanged = body.fingerprint !== current.fingerprint;
  if (changed.length > 0 || fingerprintChanged) {
    await writeJournal({
      workspaceId,
      actor,
      action: "handoff.ack",
      targetType: "actor",
      targetId: body.line,
      outcome: "denied",
      detail: `stale:${changed.join(",") || "fingerprint"}`,
    });
    return {
      status: "stale",
      changed: changed.length > 0 ? changed : ["fingerprint"],
      since: body.builtAt ?? current.builtAt,
      fingerprint: current.fingerprint,
    };
  }

  const marker = `packet:${current.fingerprint}`;
  const [existing] = await db
    .select({ id: agentJournalTable.id })
    .from(agentJournalTable)
    .where(
      and(
        eq(agentJournalTable.workspaceId, workspaceId),
        eq(agentJournalTable.actorId, actor.id),
        eq(agentJournalTable.action, "handoff.ack"),
        eq(agentJournalTable.targetType, "actor"),
        eq(agentJournalTable.targetId, body.line),
        eq(agentJournalTable.outcome, "allowed"),
        eq(agentJournalTable.detail, marker),
      ),
    )
    .limit(1);
  if (existing) {
    return {
      status: "ok",
      acknowledged: 0,
      repeated: true,
      fingerprint: current.fingerprint,
    };
  }

  for (const card of current.cards.items) {
    await writeJournal({
      workspaceId,
      actor,
      action: "handoff.ack",
      targetType: "task",
      targetId: card.taskId,
      outcome: "allowed",
      detail: marker,
    });
  }
  await writeJournal({
    workspaceId,
    actor,
    action: "handoff.ack",
    targetType: "actor",
    targetId: body.line,
    outcome: "allowed",
    detail: marker,
  });
  return {
    status: "ok",
    acknowledged: current.cards.items.length,
    repeated: false,
    fingerprint: current.fingerprint,
  };
}
