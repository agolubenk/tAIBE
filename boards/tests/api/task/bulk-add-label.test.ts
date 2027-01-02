import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  findLabel: vi.fn(),
  select: vi.fn(),
  transaction: vi.fn(),
  txSelect: vi.fn(),
  txInsert: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  syncGitHub: vi.fn(async () => undefined),
  syncGitea: vi.fn(async () => undefined),
  syncGitlab: vi.fn(async () => undefined),
  removeGitHub: vi.fn(async () => undefined),
  removeGitea: vi.fn(async () => undefined),
  removeGitlab: vi.fn(async () => undefined),
}));

function makeSelect(rows: unknown[]) {
  const chain = Promise.resolve(rows) as Promise<unknown> &
    Record<string, unknown>;
  chain.from = () => chain;
  chain.innerJoin = () => chain;
  chain.where = () => chain;
  chain.limit = () => Promise.resolve(rows);
  chain.for = () => Promise.resolve(rows);
  return chain;
}

vi.mock("../../../apps/api/src/database", () => ({
  default: {
    query: {
      labelTable: {
        findFirst: (...args: unknown[]) => mocks.findLabel(...args),
      },
    },
    select: (...args: unknown[]) => mocks.select(...args),
    transaction: (...args: unknown[]) => mocks.transaction(...args),
  },
}));

vi.mock("../../../apps/api/src/events", () => ({
  publishEvent: (...args: unknown[]) => mocks.publishEvent(...args),
}));

vi.mock(
  "../../../apps/api/src/plugins/github/utils/sync-label-to-github",
  () => ({
    removeLabelFromGitHub: (...args: unknown[]) => mocks.removeGitHub(...args),
    syncLabelToGitHub: (...args: unknown[]) => mocks.syncGitHub(...args),
  }),
);

vi.mock(
  "../../../apps/api/src/plugins/gitea/utils/sync-label-to-gitea",
  () => ({
    removeLabelFromGitea: (...args: unknown[]) => mocks.removeGitea(...args),
    syncLabelToGitea: (...args: unknown[]) => mocks.syncGitea(...args),
  }),
);

vi.mock(
  "../../../apps/api/src/plugins/gitlab/utils/sync-label-to-gitlab",
  () => ({
    removeLabelFromGitlab: (...args: unknown[]) => mocks.removeGitlab(...args),
    syncLabelToGitlab: (...args: unknown[]) => mocks.syncGitlab(...args),
  }),
);

import bulkUpdateTasks from "../../../apps/api/src/task/controllers/bulk-update-tasks";
import { settleEventHandlers } from "../../../apps/api/src/events/in-flight";

const WORKSPACE_LABEL = {
  id: "label-ws-1",
  name: "bug",
  color: "EF4444",
  workspaceId: "ws-1",
  taskId: null,
  deletionStartedAt: null,
};

const TASKS = [1, 2, 3].map((n) => ({
  id: `task-${n}`,
  title: `Task ${n}`,
  status: "to-do",
  priority: "medium",
  projectId: "proj-1",
  userId: "user-1",
  dueDate: null,
  workspaceId: "ws-1",
}));

function setupDb({
  label = WORKSPACE_LABEL,
  insertedTaskIds = ["task-1", "task-2", "task-3"],
}: {
  label?: typeof WORKSPACE_LABEL | Record<string, unknown>;
  insertedTaskIds?: string[];
} = {}) {
  mocks.findLabel.mockResolvedValue(label);
  mocks.select
    .mockImplementationOnce(() => makeSelect(TASKS))
    .mockImplementationOnce(() => makeSelect([{ id: "member-1" }]));
  mocks.txSelect.mockImplementation(() => makeSelect([label]));
  mocks.txInsert.mockImplementation(() => ({
    values: (values: { taskId: string }) => ({
      onConflictDoNothing: () => ({
        returning: async () =>
          insertedTaskIds.includes(values.taskId)
            ? [
                {
                  id: `copy-${values.taskId}`,
                  name: label.name,
                  color: label.color,
                  workspaceId: label.workspaceId,
                  taskId: values.taskId,
                },
              ]
            : [],
      }),
    }),
  }));
  mocks.transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
    cb({
      select: (...args: unknown[]) => mocks.txSelect(...args),
      insert: (...args: unknown[]) => mocks.txInsert(...args),
    }),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.publishEvent.mockImplementation(async () => undefined);
  for (const fn of [
    mocks.syncGitHub,
    mocks.syncGitea,
    mocks.syncGitlab,
    mocks.removeGitHub,
    mocks.removeGitea,
    mocks.removeGitlab,
  ])
    fn.mockImplementation(async () => undefined);
  setupDb();
});

describe("bulkUpdateTasks addLabel", () => {
  it("returns 409 and inserts nothing when the label is being deleted", async () => {
    setupDb({
      label: { ...WORKSPACE_LABEL, deletionStartedAt: new Date() },
    });

    await expect(
      bulkUpdateTasks({
        taskIds: TASKS.map((task) => task.id),
        operation: "addLabel",
        value: WORKSPACE_LABEL.id,
        userId: "user-1",
      }),
    ).rejects.toMatchObject({ status: 409 });

    expect(mocks.txInsert).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it("announces and syncs only labels that were actually inserted", async () => {
    setupDb({ insertedTaskIds: ["task-1", "task-3"] });

    const result = await bulkUpdateTasks({
      taskIds: TASKS.map((task) => task.id),
      operation: "addLabel",
      value: WORKSPACE_LABEL.id,
      userId: "user-1",
    });

    await settleEventHandlers();

    expect(result.updatedCount).toBe(2);
    expect(mocks.publishEvent).toHaveBeenCalledTimes(2);
    expect(
      mocks.publishEvent.mock.calls.map((call) => call[1].taskId).sort(),
    ).toEqual(["task-1", "task-3"]);
    for (const sync of [mocks.syncGitHub, mocks.syncGitea, mocks.syncGitlab]) {
      expect(sync.mock.calls.map((call) => call[0]).sort()).toEqual([
        "task-1",
        "task-3",
      ]);
    }
  });

  it("bounds concurrent external calls for bulk label sync", async () => {
    const insertedTaskIds = Array.from(
      { length: 8 },
      (_, i) => `task-${i + 1}`,
    );
    const manyTasks = insertedTaskIds.map((id, i) => ({
      ...TASKS[0],
      id: `task-${i + 1}`,
      title: `Task ${i + 1}`,
    }));
    mocks.select.mockReset();
    mocks.select
      .mockImplementationOnce(() => makeSelect(manyTasks))
      .mockImplementationOnce(() => makeSelect([{ id: "member-1" }]));
    setupDb({ insertedTaskIds });

    let active = 0;
    let maxActive = 0;
    const track = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
    };
    mocks.syncGitHub.mockImplementation(track);
    mocks.syncGitea.mockImplementation(track);
    mocks.syncGitlab.mockImplementation(track);

    await bulkUpdateTasks({
      taskIds: manyTasks.map((task) => task.id),
      operation: "addLabel",
      value: WORKSPACE_LABEL.id,
      userId: "user-1",
    });

    await settleEventHandlers();

    expect(mocks.syncGitHub).toHaveBeenCalledTimes(8);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(4);
  });
});
