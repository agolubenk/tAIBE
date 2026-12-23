import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../../openapi";
import {
  isGuardRunsAccess,
  requestKeyAccess,
} from "../../utils/api-key-access";
import { isInstanceAdmin } from "../../utils/is-instance-admin";
import { requireWorkspacePermission } from "../../utils/require-workspace-permission";
import { maskForTokenCaller } from "../../utils/token-caller-text";
import { workspaceAccess } from "../../utils/workspace-access-middleware";
import { type ForestActor, resolveForestActor } from "../actor";
import { ForestError } from "../forest-error";
import { matchCiCards } from "../guard-run/match-ci-cards";
import { recordGuardRun } from "../guard-run/record-guard-run";
import { isFromFuture } from "../guard-run/run-order";
import { assertTaskInWorkspace } from "../task-scope";
import { cardParam } from "./card-schema";
import {
  cardGuardRunBody,
  GUARD_RUN_BODY_MAX,
  guardRunResultSchema,
  workspaceGuardRunBody,
  workspaceGuardRunResultSchema,
} from "./guard-run-schema";
import { workspaceParam } from "./schema";

// Rule 7: the boards API has no body limit of its own; these routes set 8 KB.
const guardRunBodyLimit = bodyLimit({
  maxSize: GUARD_RUN_BODY_MAX,
  onError: () => {
    throw new ForestError("too_large", "the body is over 8 KB");
  },
});

const recordCardGuardRunRoute = createRoute({
  method: "post",
  operationId: "recordForestCardGuardRun",
  path: "/{workspaceId}/cards/{taskId}/guard-runs",
  tags: ["Forest"],
  summary: "Record a guard run of a check card",
  description:
    "TB-45 rule 7. The owner's session only, no lease: a run is only added. A newer run by (runCreatedAt, attempt, runId) moves the card's result and streak; a red one opens a child bug, or comments into the open bug of the last red. An older run is a history row only. The same runUrl again is one row. A ci card takes runs only from CI, through the workspace route.",
  middleware: [
    guardRunBodyLimit,
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    params: cardParam,
    body: {
      required: true,
      content: { "application/json": { schema: cardGuardRunBody } },
    },
  },
  responses: {
    200: jsonResponse("The run as recorded", guardRunResultSchema),
    400: errorResponse(
      "The body does not pass the schema, or run_in_future: ranAt or runCreatedAt is later than now + 5 min",
    ),
    403: errorResponse(
      "owner_session_required: not the owner's own session (an agent key or a member)",
    ),
    404: errorResponse("Workspace or task not found"),
    409: errorResponse(
      "not_check: the card is not a check card; ci_card: a ci card takes runs only from CI",
    ),
    413: errorResponse("too_large: the body is over 8 KB"),
  },
});

const recordWorkspaceGuardRunRoute = createRoute({
  method: "post",
  operationId: "recordForestWorkspaceGuardRun",
  path: "/{workspaceId}/guard-runs",
  tags: ["Forest"],
  summary: "Record a CI run on the ci cards it guards",
  description:
    "TB-45 rule 7. The owner's session or a guard-runs key (A2: metadata access guard-runs, guardRepos, one workspace). The run goes to the check cards of the workspace with guard.kind ci, guard.repo equal to repo (no case) and guard.ref equal to path without «@…» or to its file name: at most 50 cards, the first by ascending task id, each card under its own lock, by the rules of the card route. No match is 200 {matched: 0}. A repeat of a run (same runUrl) writes nothing new and answers the same matched; a rerun sends its own runUrl (…/attempts/N).",
  middleware: [
    guardRunBodyLimit,
    workspaceAccess.fromParam(),
    requireWorkspacePermission({ task: ["update"] }),
  ] as const,
  request: {
    params: workspaceParam,
    body: {
      required: true,
      content: { "application/json": { schema: workspaceGuardRunBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "The number of cards the run went to",
      workspaceGuardRunResultSchema,
    ),
    400: errorResponse(
      "The body does not pass the schema (runUrl outside https://github.com/{repo}/actions/runs/ too), or run_in_future",
    ),
    403: errorResponse(
      "owner_session_required: neither the owner's session nor a guard-runs key; repo_not_allowed: repo outside the key's list; API_KEY_GUARD_RUNS_ONLY or API_KEY_WORKSPACE_SCOPE for the key elsewhere",
    ),
    404: errorResponse("Workspace not found"),
    413: errorResponse("too_large: the body is over 8 KB"),
  },
});

type WorkspaceCaller = {
  actor: ForestActor;
  source: "nerve" | "manual";
  // null: the owner's session, any repo of the workspace.
  repos: string[] | null;
};

async function workspaceCaller<E extends { Variables: BaseVariables }>(
  c: Context<E, any, any>,
): Promise<WorkspaceCaller> {
  const actor = resolveForestActor(c);
  const access = requestKeyAccess(c);
  if (isGuardRunsAccess(access)) {
    // A2 is the owner's service key (rule 7: the owner and the service key
    // write runs). Any member may make a key with this metadata, so the key
    // of a member or an agent user gets nothing: else a member's key would
    // write what the member's session may not. A key request has no user
    // object (authenticate-api-request.ts), so the role is read by userId.
    if (!(await isInstanceAdmin(c))) {
      throw new ForestError(
        "owner_session_required",
        "a guard-runs key works only when the owner issued it",
      );
    }
    return { actor, source: "nerve", repos: access.repos };
  }
  if (actor.kind === "owner-ui")
    return { actor, source: "manual", repos: null };
  throw new ForestError(
    "owner_session_required",
    "CI runs come from the owner's session or a guard-runs key; an agent key cannot send them",
  );
}

export const guardRunRoutes = apiRouter<
  BaseVariables & { workspaceId: string }
>()
  .openapi(recordCardGuardRunRoute, async (c) => {
    const { workspaceId, taskId } = c.req.valid("param");
    const actor = resolveForestActor(c);
    if (actor.kind !== "owner-ui") {
      throw new ForestError(
        "owner_session_required",
        "a guard run on a card comes from the owner's session; CI and Nerve use the workspace route",
      );
    }
    await assertTaskInWorkspace(taskId, workspaceId, c.get("userId"));
    const body = c.req.valid("json");
    const ranAt = new Date(body.ranAt);
    const runCreatedAt = body.runCreatedAt
      ? new Date(body.runCreatedAt)
      : ranAt;
    if (isFromFuture([ranAt, runCreatedAt], new Date())) {
      throw new ForestError(
        "run_in_future",
        "ranAt and runCreatedAt may not be later than now + 5 min",
      );
    }
    const result = await recordGuardRun({
      workspaceId,
      taskId,
      route: "card",
      actorId: actor.id,
      run: {
        status: body.status,
        runUrl: body.runUrl,
        summary: body.summary ?? null,
        source: body.source ?? "manual",
        ranAt,
        key: {
          runCreatedAt,
          attempt: body.attempt ?? 1,
          runId: body.runId ?? 0,
        },
      },
    });
    // TB-204: every forest answer goes through the mask, ids and flags too.
    return c.json(maskForTokenCaller(c, result), 200);
  })
  .openapi(recordWorkspaceGuardRunRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    const caller = await workspaceCaller(c);
    const body = c.req.valid("json");
    if (caller.repos && !caller.repos.includes(body.repo.toLowerCase())) {
      throw new ForestError(
        "repo_not_allowed",
        "this key records runs only for the repos it was made for",
      );
    }
    const ranAt = new Date(body.ranAt);
    const runCreatedAt = new Date(body.runCreatedAt);
    if (isFromFuture([ranAt, runCreatedAt], new Date())) {
      throw new ForestError(
        "run_in_future",
        "ranAt and runCreatedAt may not be later than now + 5 min",
      );
    }
    const cards = await matchCiCards({
      workspaceId,
      repo: body.repo,
      path: body.path,
    });
    let matched = 0;
    // One card after another, ascending: each in its own transaction.
    for (const taskId of cards) {
      try {
        await recordGuardRun({
          workspaceId,
          taskId,
          route: "workspace",
          actorId: caller.actor.id,
          run: {
            status: body.status,
            runUrl: body.runUrl,
            summary: body.summary ?? null,
            source: caller.source,
            ranAt,
            key: { runCreatedAt, attempt: body.attempt, runId: body.runId },
          },
        });
        matched += 1;
      } catch (error) {
        // The card left the category between the match and its lock.
        if (error instanceof ForestError && error.code === "not_check")
          continue;
        throw error;
      }
    }
    return c.json(maskForTokenCaller(c, { matched }), 200);
  });
