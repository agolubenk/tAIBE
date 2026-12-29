import { describe, expect, it } from "vite-plus/test";
import type Task from "@/types/task";
import { sortTasks } from "./sort-tasks";

function task(overrides: Partial<Task> & { id: string }): Task {
  return {
    title: "",
    number: null,
    description: null,
    status: "todo",
    priority: null,
    startDate: null,
    dueDate: null,
    position: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    userId: null,
    assigneeId: null,
    assigneeName: null,
    projectId: "p",
    ...overrides,
  };
}

function titles(tasks: Task[]) {
  return tasks.map((item) => item.id);
}

describe("sortTasks", () => {
  it("keeps server order for manual position sorting", () => {
    const tasks = [
      task({ id: "b", position: 2 }),
      task({ id: "a", position: 1 }),
    ];

    const result = sortTasks(tasks, { field: "position", direction: "asc" });

    expect(titles(result)).toEqual(["b", "a"]);
    expect(result).toBe(tasks);
  });

  it("orders by priority with urgent first and no priority last", () => {
    const tasks = [
      task({ id: "none", priority: null }),
      task({ id: "low", priority: "low" }),
      task({ id: "urgent", priority: "urgent" }),
      task({ id: "high", priority: "high" }),
      task({ id: "medium", priority: "medium" }),
    ];

    expect(
      titles(sortTasks(tasks, { field: "priority", direction: "desc" })),
    ).toEqual(["urgent", "high", "medium", "low", "none"]);
    expect(
      titles(sortTasks(tasks, { field: "priority", direction: "asc" })),
    ).toEqual(["none", "low", "medium", "high", "urgent"]);
  });

  it("orders by due date and keeps tasks without a due date last when ascending", () => {
    const tasks = [
      task({ id: "none", dueDate: null }),
      task({ id: "late", dueDate: "2026-03-02T00:00:00.000Z" }),
      task({ id: "early", dueDate: "2026-03-01T00:00:00.000Z" }),
    ];

    expect(
      titles(sortTasks(tasks, { field: "dueDate", direction: "asc" })),
    ).toEqual(["early", "late", "none"]);
    expect(
      titles(
        sortTasks(
          tasks.filter((item) => item.dueDate),
          { field: "dueDate", direction: "desc" },
        ),
      ),
    ).toEqual(["late", "early"]);
  });

  it("orders by title, number and creation time in both directions", () => {
    const tasks = [
      task({ id: "b", title: "beta", number: 2, createdAt: "2026-01-02" }),
      task({ id: "a", title: "alpha", number: 1, createdAt: "2026-01-01" }),
      task({ id: "c", title: "gamma", number: null, createdAt: "2026-01-03" }),
    ];

    expect(
      titles(sortTasks(tasks, { field: "title", direction: "asc" })),
    ).toEqual(["a", "b", "c"]);
    expect(
      titles(sortTasks(tasks, { field: "title", direction: "desc" })),
    ).toEqual(["c", "b", "a"]);
    expect(
      titles(sortTasks(tasks, { field: "number", direction: "asc" })),
    ).toEqual(["c", "a", "b"]);
    expect(
      titles(sortTasks(tasks, { field: "createdAt", direction: "desc" })),
    ).toEqual(["c", "b", "a"]);
  });

  it("does not mutate the input array when sorting by a field", () => {
    const tasks = [
      task({ id: "b", title: "beta" }),
      task({ id: "a", title: "alpha" }),
    ];

    sortTasks(tasks, { field: "title", direction: "asc" });

    expect(titles(tasks)).toEqual(["b", "a"]);
  });
});
