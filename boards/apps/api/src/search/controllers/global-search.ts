import { and, eq, inArray, ne, sql } from "drizzle-orm";
import db from "../../database";
import {
  activityTable,
  projectTable,
  taskTable,
  userTable,
  workspaceTable,
  workspaceUserTable,
} from "../../database/schema";
import { canAccessProject } from "../../project-access/can-access-project";
import { projectAccessCondition } from "../../project-access/project-access-condition";
import { isMarkerQuery } from "../../utils/visible-match";
import type { SearchResult } from "../search-result";
import { getActivitySearchContent } from "./activity-content";
import { searchableActivityText } from "./activity-search-text";
import { exactTaskMatches } from "./exact-task-match";
import { queryWords, wordConditions } from "../query-words";
import { searchWindow } from "./visible-rows";

type SearchParams = {
  query: string;
  userEmail?: string;
  userId?: string;
  type?:
    | "all"
    | "tasks"
    | "projects"
    | "workspaces"
    | "comments"
    | "activities";
  workspaceId?: string;
  projectId?: string;
  limit?: number;
  /** A caller with a token reads masked text: matches count only in it (TB-191). */
  tokenCaller?: boolean;
};

async function globalSearch(params: SearchParams): Promise<{
  results: SearchResult[];
  totalCount: number;
  searchQuery: string;
}> {
  const {
    query,
    userId,
    userEmail,
    type = "all",
    workspaceId,
    projectId,
    limit = 20,
    tokenCaller = false,
  } = params;

  if (tokenCaller && isMarkerQuery(query)) {
    return { results: [], totalCount: 0, searchQuery: query };
  }
  // TB-162: each word of the query in any field, in any order.
  const words = queryWords(query);
  const match = wordConditions(words);
  // TB-191: a caller with a token gets the newest candidates, scored again
  // on the text it reads; the owner keeps the SQL ranking.
  const { rows, order, budget, pick, filter } = searchWindow(
    tokenCaller,
    words,
    limit,
  );

  let resolvedUserId = userId;
  if (!resolvedUserId && userEmail) {
    const user = await db
      .select({ id: userTable.id })
      .from(userTable)
      .where(eq(userTable.email, userEmail))
      .limit(1);

    if (user.length > 0 && user[0]) {
      resolvedUserId = user[0].id;
    }
  }

  if (!resolvedUserId) {
    return { results: [], totalCount: 0, searchQuery: query };
  }

  const userWorkspaces = await db
    .select({ workspaceId: workspaceUserTable.workspaceId })
    .from(workspaceUserTable)
    .where(eq(workspaceUserTable.userId, resolvedUserId));

  const accessibleWorkspaceIds = userWorkspaces
    .map((w) => w.workspaceId)
    .filter(Boolean);

  if (
    accessibleWorkspaceIds.length === 0 ||
    (projectId && !(await canAccessProject(resolvedUserId, projectId)))
  ) {
    return { results: [], totalCount: 0, searchQuery: query };
  }

  const results: SearchResult[] = [];

  const workspaceFilter = and(
    workspaceId
      ? eq(projectTable.workspaceId, workspaceId)
      : inArray(projectTable.workspaceId, accessibleWorkspaceIds),
    projectAccessCondition(resolvedUserId, projectTable.id),
  );

  if (type === "all" || type === "tasks") {
    const seenTaskIds = new Set<string>();

    // The card the query names exactly (Notion id or link, key "DEP-23") first.
    for (const task of await exactTaskMatches({
      query,
      workspaceFilter,
      projectId,
    })) {
      seenTaskIds.add(task.id);
      results.push(task);
    }

    // Also run text search for tasks
    const taskRelevanceScore = sql<number>`
      CASE
        WHEN ${match.allIn(taskTable.title)} THEN 3
        WHEN ${match.allIn(taskTable.description)} THEN 2
        ELSE 1
      END
    `;

    const tasksFit = budget(
      taskTable.createdAt,
      [taskTable.title],
      [taskTable.description],
    );
    const taskQuery = db
      .select({
        id: taskTable.id,
        title: taskTable.title,
        description: tasksFit.text<string>(taskTable.description),
        projectId: taskTable.projectId,
        projectName: projectTable.name,
        projectSlug: projectTable.slug,
        workspaceId: projectTable.workspaceId,
        workspaceName: workspaceTable.name,
        userId: taskTable.userId,
        userName: userTable.name,
        createdAt: taskTable.createdAt,
        taskNumber: taskTable.number,
        priority: taskTable.priority,
        status: taskTable.status,
        relevanceScore: taskRelevanceScore.as("relevanceScore"),
        fits: tasksFit.fits,
      })
      .from(taskTable)
      .leftJoin(projectTable, eq(taskTable.projectId, projectTable.id))
      .leftJoin(workspaceTable, eq(projectTable.workspaceId, workspaceTable.id))
      .leftJoin(userTable, eq(taskTable.userId, userTable.id))
      .where(
        and(
          workspaceFilter,
          projectId ? eq(taskTable.projectId, projectId) : undefined,
          filter([taskTable.title, taskTable.description]),
        ),
      )
      .orderBy(...order(taskRelevanceScore, taskTable.createdAt))
      .limit(rows);

    const tasks = await taskQuery;

    for (const task of pick(tasks, (t) => [
      [t.title, 3],
      [t.description, 2],
    ])) {
      if (seenTaskIds.has(task.id)) continue;
      results.push({
        id: task.id,
        type: "task",
        title: task.title,
        description: task.description || undefined,
        projectId: task.projectId,
        projectName: task.projectName || undefined,
        projectSlug: task.projectSlug || undefined,
        workspaceId: task.workspaceId || undefined,
        workspaceName: task.workspaceName || undefined,
        userId: task.userId || undefined,
        userName: task.userName || undefined,
        createdAt: task.createdAt,
        relevanceScore: task.relevanceScore,
        taskNumber: task.taskNumber || undefined,
        priority: task.priority || undefined,
        status: task.status,
      });
    }
  }

  if (type === "all" || type === "projects") {
    const projectRelevanceScore = sql<number>`
      CASE
        WHEN ${match.allIn(projectTable.name)} THEN 3
        WHEN ${match.allIn(projectTable.description)} THEN 2
        ELSE 1
      END
    `;

    const projectsFit = budget(
      projectTable.createdAt,
      [projectTable.name],
      [projectTable.description],
    );
    const projectQuery = db
      .select({
        id: projectTable.id,
        name: projectTable.name,
        description: projectsFit.text<string>(projectTable.description),
        slug: projectTable.slug,
        workspaceId: projectTable.workspaceId,
        workspaceName: workspaceTable.name,
        createdAt: projectTable.createdAt,
        relevanceScore: projectRelevanceScore.as("relevanceScore"),
        fits: projectsFit.fits,
      })
      .from(projectTable)
      .leftJoin(workspaceTable, eq(projectTable.workspaceId, workspaceTable.id))
      .where(
        and(
          workspaceFilter,
          filter([projectTable.name, projectTable.description]),
        ),
      )
      .orderBy(...order(projectRelevanceScore, projectTable.createdAt))
      .limit(rows);

    const projects = await projectQuery;

    for (const project of pick(projects, (p) => [
      [p.name, 3],
      [p.description, 2],
    ])) {
      results.push({
        id: project.id,
        type: "project",
        title: project.name,
        description: project.description || undefined,
        projectId: project.id,
        projectSlug: project.slug || undefined,
        workspaceId: project.workspaceId,
        workspaceName: project.workspaceName || undefined,
        createdAt: project.createdAt,
        relevanceScore: project.relevanceScore,
      });
    }
  }

  if (type === "all" || type === "workspaces") {
    const workspaceRelevanceScore = sql<number>`
      CASE
        WHEN ${match.allIn(workspaceTable.name)} THEN 3
        WHEN ${match.allIn(workspaceTable.description)} THEN 2
        ELSE 1
      END
    `;

    const workspacesFit = budget(
      workspaceTable.createdAt,
      [workspaceTable.name],
      [workspaceTable.description],
    );
    const workspaceQuery = db
      .select({
        id: workspaceTable.id,
        name: workspaceTable.name,
        description: workspacesFit.text<string>(workspaceTable.description),
        createdAt: workspaceTable.createdAt,
        relevanceScore: workspaceRelevanceScore.as("relevanceScore"),
        fits: workspacesFit.fits,
      })
      // TB-197: no join with the members; it gave one row per member.
      .from(workspaceTable)
      .where(
        and(
          inArray(workspaceTable.id, accessibleWorkspaceIds),
          workspaceId ? eq(workspaceTable.id, workspaceId) : undefined,
          filter([workspaceTable.name, workspaceTable.description]),
        ),
      )
      .orderBy(...order(workspaceRelevanceScore, workspaceTable.createdAt))
      .limit(rows);

    const workspaces = await workspaceQuery;

    for (const workspace of pick(workspaces, (w) => [
      [w.name, 3],
      [w.description, 2],
    ])) {
      results.push({
        id: workspace.id,
        type: "workspace",
        title: workspace.name,
        description: workspace.description || undefined,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        createdAt: workspace.createdAt,
        relevanceScore: workspace.relevanceScore,
      });
    }
  }

  if (type === "all" || type === "comments" || type === "activities") {
    const activityRelevanceScore = sql<number>`
      CASE
        WHEN ${match.allIn(searchableActivityText)} THEN 2
        WHEN ${match.allIn(taskTable.title)} THEN 1
        ELSE 1
      END
    `;

    // The event is shown only when the activity has no text of its own
    // (getActivitySearchContent), so it is read, and counted, only then.
    const shownEventData = sql`CASE WHEN COALESCE(${activityTable.content}, '') = '' THEN ${activityTable.eventData} END`;
    const activitiesFit = budget(
      activityTable.createdAt,
      [taskTable.title],
      [activityTable.content, sql`CAST(${shownEventData} AS text)`],
    );
    const activityQuery = db
      .select({
        id: activityTable.id,
        type: activityTable.type,
        content: activitiesFit.text<string>(activityTable.content),
        eventData: activitiesFit.text<unknown>(shownEventData),
        taskId: activityTable.taskId,
        taskTitle: taskTable.title,
        taskNumber: taskTable.number,
        projectId: projectTable.id,
        projectName: projectTable.name,
        projectSlug: projectTable.slug,
        workspaceId: projectTable.workspaceId,
        workspaceName: workspaceTable.name,
        userId: activityTable.userId,
        userName: userTable.name,
        createdAt: activityTable.createdAt,
        relevanceScore: activityRelevanceScore.as("relevanceScore"),
        fits: activitiesFit.fits,
      })
      .from(activityTable)
      .leftJoin(taskTable, eq(activityTable.taskId, taskTable.id))
      .leftJoin(projectTable, eq(taskTable.projectId, projectTable.id))
      .leftJoin(workspaceTable, eq(projectTable.workspaceId, workspaceTable.id))
      .leftJoin(userTable, eq(activityTable.userId, userTable.id))
      .where(
        and(
          workspaceFilter,
          projectId ? eq(taskTable.projectId, projectId) : undefined,
          filter([searchableActivityText, taskTable.title]),
          type === "comments"
            ? eq(activityTable.type, "comment")
            : type === "activities"
              ? ne(activityTable.type, "comment")
              : undefined,
        ),
      )
      .orderBy(...order(activityRelevanceScore, activityTable.createdAt))
      .limit(rows);

    const activities = await activityQuery;

    // A caller with a token reads the rendered text, not the stored JSON: in
    // the JSON a quoted secret is escaped and redact does not see it (TB-191).
    for (const activity of pick(activities, (a) => [
      [getActivitySearchContent(a.type, a.content, a.eventData), 2],
      [a.taskTitle, 1],
    ])) {
      const isComment = activity.type === "comment";
      const activityContent = getActivitySearchContent(
        activity.type,
        activity.content,
        activity.eventData,
      );
      results.push({
        id: activity.id,
        type: isComment ? "comment" : "activity",
        title: isComment
          ? `Comment on ${activity.taskTitle || "task"}`
          : `${activity.type} on ${activity.taskTitle || "task"}`,
        content: activityContent,
        projectId: activity.projectId || undefined,
        projectName: activity.projectName || undefined,
        projectSlug: activity.projectSlug || undefined,
        workspaceId: activity.workspaceId || undefined,
        workspaceName: activity.workspaceName || undefined,
        userId: activity.userId || undefined,
        userName: activity.userName || undefined,
        createdAt: activity.createdAt,
        relevanceScore: activity.relevanceScore,
        taskNumber: activity.taskNumber || undefined,
      });
    }
  }

  results.sort((a, b) => {
    if (a.relevanceScore !== b.relevanceScore) {
      return b.relevanceScore - a.relevanceScore;
    }
    return b.createdAt.getTime() - a.createdAt.getTime();
  });

  const finalResults = results.slice(0, limit);

  return {
    results: finalResults,
    totalCount: results.length,
    searchQuery: query,
  };
}

export default globalSearch;
