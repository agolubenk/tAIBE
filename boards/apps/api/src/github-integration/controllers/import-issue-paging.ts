import { HTTPException } from "hono/http-exception";
import type { GitHubImportState } from "../import-state";
import { nextCursor } from "../import-pages";
import { conflict } from "./import-issue-status";

export function finishIssue(state: GitHubImportState) {
  state.currentIssue = null;
  state.phase = state.moreIssues ? "issues" : "pulls";
}
export function nextIssuePart(state: GitHubImportState) {
  const current = state.currentIssue;
  if (current && current.labelsRemaining > 0) state.phase = "labels";
  else if (current?.moreComments && current.commentsRemaining > 0)
    state.phase = "comments";
  else finishIssue(state);
}
export function repositoryMatches(actual: number, state: GitHubImportState) {
  if (actual !== state.repositoryId) throw conflict();
}
export function pageError() {
  return new HTTPException(502, {
    message:
      "GitHub returned an invalid import page; saved progress can be resumed",
  });
}
export function cursor(
  info: { hasNextPage: boolean; endCursor: string | null },
  previous: string | null,
) {
  try {
    return nextCursor(info, previous);
  } catch {
    throw pageError();
  }
}

export function pageRemaining(page: {
  totalCount: number;
  nodes: unknown[];
  pageInfo: { hasNextPage: boolean };
}) {
  return page.pageInfo.hasNextPage
    ? Math.max(0, page.totalCount - page.nodes.length)
    : 0;
}
