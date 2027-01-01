import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  projectFindFirst: vi.fn(),
  columnFindFirst: vi.fn(),
  transaction: vi.fn(),
  publishEvent: vi.fn(),
  filterAssignableUsers: vi.fn(),
  filterUsersWithProjectAccess: vi.fn(),
  getValidTaskStatuses: vi.fn(),
  claimTaskNumber: vi.fn(),
  nextTaskPosition: vi.fn(),
  assertWipEnteringCount: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", () => ({
  default: {
    query: {
      projectTable: { findFirst: mocks.projectFindFirst },
      columnTable: { findFirst: mocks.columnFindFirst },
    },
    transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      mocks.transaction(fn),
  },
}));

vi.mock("../../../apps/api/src/events", () => ({
  publishEvent: mocks.publishEvent,
}));

vi.mock(
  "../../../apps/api/src/project-access/filter-users-with-project-access",
  () => ({
    filterUsersWithProjectAccess: mocks.filterUsersWithProjectAccess,
  }),
);

vi.mock("../../../apps/api/src/utils/assert-assignable-user", () => ({
  filterAssignableUsers: mocks.filterAssignableUsers,
  NO_PROJECT_ACCESS: "User does not have access to this project",
  NOT_ASSIGNABLE: "User cannot be assigned to tasks in this workspace",
}));

vi.mock("../../../apps/api/src/task/validate-task-fields", () => ({
  coercePriority: (priority: string) => ({ priority }),
  coerceStatus: (status: string) => ({ status }),
  getValidTaskStatuses: mocks.getValidTaskStatuses,
}));

vi.mock("../../../apps/api/src/task/controllers/claim-task-numbers", () => ({
  claimTaskNumber: mocks.claimTaskNumber,
}));

vi.mock("../../../apps/api/src/task/controllers/next-task-position", () => ({
  nextTaskPosition: mocks.nextTaskPosition,
}));

vi.mock("../../../apps/api/src/forest/wip/wip-guard", () => ({
  assertWipEnteringCount: mocks.assertWipEnteringCount,
}));

import importTasks from "../../../apps/api/src/task/controllers/import-tasks";

function insertFailureOn(title: string) {
  const tx = {
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          if (values.title === title) {
            throw new Error(
              'Failed query: insert into "task" ("project_id", "title") values ($1, $2)\nparams: project-1, private card text',
            );
          }
          return [{ id: `task-${values.title}`, ...values }];
        },
      }),
    }),
  };
  mocks.transaction.mockImplementation(
    (fn: (tx: unknown) => Promise<unknown>) => fn(tx),
  );
}

describe("importTasks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.projectFindFirst.mockResolvedValue({
      id: "project-1",
      workspaceId: "workspace-1",
      name: "Board",
      slug: "board",
    });
    mocks.columnFindFirst.mockResolvedValue({ id: "column-1" });
    mocks.filterAssignableUsers.mockResolvedValue(new Set());
    mocks.filterUsersWithProjectAccess.mockResolvedValue(new Set());
    mocks.getValidTaskStatuses.mockResolvedValue(["to-do", "in-progress"]);
    mocks.claimTaskNumber.mockResolvedValue(1);
    mocks.nextTaskPosition.mockResolvedValue(0);
    mocks.assertWipEnteringCount.mockResolvedValue(undefined);
    mocks.publishEvent.mockResolvedValue(undefined);
    insertFailureOn("Broken row");
  });

  it("keeps the failed query and its params out of the response", async () => {
    const spy = vi
      .spyOn(console, "error")
      .mockImplementationOnce(() => undefined);

    const outcome = await importTasks(
      "project-1",
      [
        { title: "Broken row", status: "to-do" },
        { title: "Good row", status: "to-do" },
      ],
      "user-1",
    );

    expect(outcome.results.successful).toBe(1);
    expect(outcome.results.failed).toBe(1);
    const failed = outcome.results.tasks.find((row) => !row.success);
    const error = failed && "error" in failed ? failed.error : "";
    expect(error).not.toContain("Failed query");
    expect(error).not.toContain("params:");
    expect(error).not.toContain("private card text");
    expect(error.length).toBeGreaterThan(0);
    expect(spy).toHaveBeenCalledOnce();
  });

  it("reports a bad date as that row's reason and imports the rest", async () => {
    const outcome = await importTasks(
      "project-1",
      [
        { title: "Bad date", status: "to-do", startDate: "not-a-date" },
        { title: "Good row", status: "to-do" },
      ],
      "user-1",
    );

    expect(outcome.results.successful).toBe(1);
    expect(outcome.results.failed).toBe(1);
    const failed = outcome.results.tasks.find((row) => !row.success);
    const error = failed && "error" in failed ? failed.error : "";
    expect(error).toContain("startDate");
    expect(error).toContain("not-a-date");
  });
});
