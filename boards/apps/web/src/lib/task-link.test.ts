import { describe, expect, it } from "vite-plus/test";
import { getTaskPath } from "./task-link";

const workspace = { id: "ws-1", slug: "acme" };
const projects = [
  { id: "p-1", slug: "web" },
  { id: "p-2", slug: "api" },
];

const base = {
  workspaceId: "ws-1",
  workspace,
  projectId: "p-1",
  workspaceProjects: projects,
  taskId: "task-1",
};

describe("getTaskPath", () => {
  it("builds the canonical path from slug, project key, number and title", () => {
    expect(
      getTaskPath({
        ...base,
        taskNumber: 42,
        title: "Fix login bug",
      }),
    ).toBe("/acme/task/web-42/fix-login-bug");
  });

  it("keeps the full dashboard path without a usable workspace slug", () => {
    const full = "/dashboard/workspace/ws-1/project/p-1/task/task-1";

    expect(getTaskPath({ ...base, workspace: null, taskNumber: 42 })).toBe(
      full,
    );
    expect(
      getTaskPath({
        ...base,
        workspace: { id: "other", slug: "acme" },
        taskNumber: 42,
      }),
    ).toBe(full);
    expect(
      getTaskPath({
        ...base,
        workspace: { id: "ws-1", slug: "dashboard" },
        taskNumber: 42,
      }),
    ).toBe(full);
    expect(
      getTaskPath({
        ...base,
        workspace: { id: "ws-1", slug: "account" },
        taskNumber: 42,
      }),
    ).toBe(full);
  });

  it("keeps the full dashboard path without a number or unique project key", () => {
    const full = "/dashboard/workspace/ws-1/project/p-1/task/task-1";

    expect(getTaskPath({ ...base, taskNumber: null })).toBe(full);
    expect(getTaskPath({ ...base, taskNumber: 0 })).toBe(full);
    expect(
      getTaskPath({
        ...base,
        workspaceProjects: [
          { id: "p-1", slug: "web" },
          { id: "p-2", slug: "WEB" },
        ],
        taskNumber: 7,
      }),
    ).toBe(full);
    expect(getTaskPath({ ...base, workspaceProjects: [], taskNumber: 7 })).toBe(
      full,
    );
  });

  it("omits the title segment when the title has no link-safe characters", () => {
    expect(getTaskPath({ ...base, taskNumber: 7, title: "Заголовок" })).toBe(
      "/acme/task/web-7",
    );
    expect(getTaskPath({ ...base, taskNumber: 7, title: null })).toBe(
      "/acme/task/web-7",
    );
  });

  it("truncates a long title slug without a trailing hyphen", () => {
    const path = getTaskPath({
      ...base,
      taskNumber: 7,
      title: "hello ".repeat(20),
    });

    const titleSlug = path.split("/").at(-1) ?? "";
    expect(path.startsWith("/acme/task/web-7/")).toBe(true);
    expect(titleSlug.length).toBeLessThanOrEqual(60);
    expect(titleSlug.endsWith("-")).toBe(false);
  });

  it("normalizes the workspace slug to a single link segment", () => {
    expect(
      getTaskPath({
        ...base,
        workspace: { id: "ws-1", slug: "dev team" },
        taskNumber: 7,
      }),
    ).toBe("/dashboard/workspace/ws-1/project/p-1/task/task-1");
  });
});
