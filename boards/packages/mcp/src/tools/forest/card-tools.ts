import { z } from "zod";
import type { ToolClient } from "../register.js";
import type { RegisterTool } from "../register-tool.js";
import { run } from "../register-tool.js";
import { forestCall, id } from "./request.js";

import { PERMANENCE } from "@kaneo/forest";

export { PERMANENCE };

const text = (max: number) => z.string().trim().min(1).max(max);

// D-018 (owner, d-0111-d18): actual provider numbers first, o200k_base only
// where the provider gives none. Cache reads would swamp the work in tokens,
// so cache counts in costUsd at the provider's price instead. "Without cache"
// is said because providers differ: Anthropic input_tokens has no cache,
// OpenAI-style prompt_tokens includes cached_tokens.
export const CARD_TOKENS_RULE =
  "Tokens on the card from provider usage: input without cache + output. Cache counts in costUsd at provider price. Without usage: o200k_base of input + output text (D-018).";

// The same limits as apps/api/src/forest/card/card-patch.ts; the API decides.
const cardFields = {
  kind: z
    .enum(["task", "bug"])
    .optional()
    .describe("bug: a card from «Ошибки»."),
  severity: text(32).nullable().optional(),
  backlogId: z
    .string()
    .regex(/^[\p{L}\p{N}._-]{1,64}$/u)
    .nullable()
    .optional()
    .describe("Notion Backlog ID, unique in the workspace."),
  report: z.string().max(20_000).nullable().optional(),
  executor: text(200).nullable().optional(),
  branch: text(200).nullable().optional(),
  pullRequests: z.array(text(500)).max(20).optional(),
  files: z
    .array(text(500))
    .max(200)
    .optional()
    .describe("Touched files, path or path:line."),
  tokens: z
    .number()
    .int()
    .min(0)
    .nullable()
    .optional()
    .describe(CARD_TOKENS_RULE),
  costUsd: z.number().min(0).max(1e8).nullable().optional(),
  contextPack: text(2000).nullable().optional(),
  // The API checks the params against the category (TB-45 S45-1).
  permanence: z
    .enum(PERMANENCE)
    .nullable()
    .optional()
    .describe(
      "A permanent question: the card never closes. You set check and focus yourself; accepted, removing a category (null) and the schedule of periodic need the owner's «да» (403 approval_required).",
    ),
  permanenceParams: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe(
      "Params of the category. check: {guard: {kind: test|script|query|ci, ref, repo?}}; periodic: {interval: {days}|{cron}, from: plan|close}; focus: {state: dormant|focus, trigger?: {bugs, days}, goal?, dueAt?, episodeDays?}; accepted: {reason, boundary?, decidedBy, reviewAt, returnWhen?}.",
    ),
};

const cardPath = (taskId: string, part = "meta") =>
  `/cards/${encodeURIComponent(taskId)}/${part}`;

export function registerForestCardTools(
  registerTool: RegisterTool,
  client: ToolClient,
) {
  registerTool(
    "forest_get_card_meta",
    {
      description:
        "Get a card's Notion fields (kind, severity, Backlog ID, half-baked, report) and agent fields (executor, branch, PRs, files, tokens, cost, context pack). A half-baked card is not to be taken into work.",
      inputSchema: z.object({ workspaceId: id, taskId: id }),
    },
    // The card is its task: answering taskId as id lets fields/since apply.
    ({ workspaceId, taskId }) =>
      run(async () => {
        const meta = await forestCall(client, workspaceId, cardPath(taskId));
        const { taskId: id, ...rest } = meta as { taskId: string };
        return { id, ...rest };
      }),
  );

  registerTool(
    "forest_get_context",
    {
      description:
        "Everything to pick up a card in one read: the task with labels, its card fields, the live lease, pending «да» requests, linked cards, the latest comments and which fields the latest edits changed. Lists are capped; `truncated` names the ones that had more. Use since to get only what changed, budget to cap the answer.",
      inputSchema: z.object({ workspaceId: id, taskId: id }),
    },
    ({ workspaceId, taskId }) =>
      run(() => forestCall(client, workspaceId, cardPath(taskId, "context"))),
  );

  registerTool(
    "forest_get_card_memory",
    {
      description:
        "Count the claude-mem observations that name a card or an owner-queue item exactly, with the 5 newest titles per key, never the text. Give exactly one of taskId, ticketKey (TB-108) or queueItemId (d-tb113-mem-1311). A card is searched by its id, board key, Backlog ID and the queue items of its «да» requests. Only the workspace's own claude-mem projects are read; available: false with reason no-product-map means the workspace has none. stale: true means the Mac memory proxy is down and this is the last answer, at most 24 hours old.",
      inputSchema: z.object({
        workspaceId: id,
        taskId: id.optional(),
        ticketKey: id.optional(),
        queueItemId: id.optional(),
      }),
    },
    ({ workspaceId, taskId, ticketKey, queueItemId }) =>
      run(async () => {
        const given = [taskId, ticketKey, queueItemId].filter(Boolean);
        if (given.length !== 1) {
          throw new Error(
            "Give exactly one of taskId, ticketKey and queueItemId",
          );
        }
        if (taskId) {
          return forestCall(client, workspaceId, cardPath(taskId, "memory"));
        }
        return forestCall(client, workspaceId, "/memory", {
          query: { ticketKey, queueItemId },
        });
      }),
  );

  registerTool(
    "forest_report_finding",
    {
      description:
        "Report one CI or review finding (TB-170). fingerprint: sha256 hex of the tool, the rule, the path and the normalised fragment. The server locks the fingerprint: an open card with it gets a comment, once per runUrl; with no open card a new bug card is made in projectId, linked to the last closed one (a regression). Answers taskId and action created|commented|unchanged. No lease: the call only adds.",
      inputSchema: z.strictObject({
        workspaceId: id,
        projectId: id,
        fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
        source: z
          .string()
          .regex(/^[a-z0-9][a-z0-9._-]{0,39}$/)
          .describe("The tool, e.g. react-doctor or review-chain."),
        title: text(200),
        description: z.string().max(20_000),
        severity: text(32).optional(),
        files: z.array(text(500)).max(20).optional(),
        runUrl: text(500).optional(),
      }),
    },
    ({ workspaceId, ...body }, callClient) =>
      run(() =>
        forestCall(callClient, workspaceId, "/findings", {
          body,
          method: "POST",
        }),
      ),
  );

  registerTool(
    "forest_set_card_meta",
    {
      description:
        "Change a card's fields under your lease (session, fencingToken). Send only what changes; null clears. Send expectedMetaRevision (revision from forest_get_card_meta) when you read, edit and write back (contextPack): if the owner changed the fields since, the write is refused with 409 revision_conflict, so read again and merge. Required for agents: a write without it is counted per caller, and refused with 400 once three days passed since that caller last sent it. expectedRevision checks the task, not these fields. Notion fields change only on cards you created and never on a card mirrored from Notion; half-baked is the owner's alone.",
      // Strict: a halfBaked or a misspelt field is refused, not dropped.
      inputSchema: z.strictObject({
        workspaceId: id,
        taskId: id,
        ...cardFields,
        expectedMetaRevision: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .nullable()
          .optional()
          .describe(
            "The revision from your read; null: only if the card has no fields yet. Omitted: no check.",
          ),
      }),
    },
    ({ workspaceId, taskId, ...body }, callClient) =>
      run(() =>
        forestCall(callClient, workspaceId, cardPath(taskId), {
          body,
          method: "PUT",
        }),
      ),
  );
}
