import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vite-plus/test";
import {
  assertClosedColumnChange,
  assertTaskStatusTransition,
} from "./closed-column-guard";

function statusOf(from: string, to: string) {
  try {
    assertClosedColumnChange(from, to);
    return 200;
  } catch (error) {
    return error instanceof HTTPException ? error.status : 500;
  }
}

describe("assertClosedColumnChange", () => {
  it("lets a card enter closed from done only", () => {
    expect(statusOf("done", "closed")).toBe(200);
    expect(statusOf("in-progress", "closed")).toBe(409);
    expect(statusOf("to-do", "closed")).toBe(409);
  });

  it("keeps a closed card in closed", () => {
    expect(statusOf("closed", "closed")).toBe(200);
    expect(statusOf("closed", "done")).toBe(409);
    expect(statusOf("closed", "in-progress")).toBe(409);
  });

  it("leaves every other transition alone", () => {
    expect(statusOf("to-do", "in-progress")).toBe(200);
    expect(statusOf("done", "in-progress")).toBe(200);
  });
});

describe("assertTaskStatusTransition", () => {
  // A category lookup runs only when the Brevna guards pass and the status
  // actually moves.
  const counted = () => {
    let queries = 0;
    const executor = {
      select: () => {
        queries += 1;
        throw new Error("no query expected");
      },
    } as unknown as Parameters<typeof assertTaskStatusTransition>[0];
    return { executor, queries: () => queries };
  };

  it("refuses a closed move before asking for the category", async () => {
    const { executor, queries } = counted();
    await expect(
      assertTaskStatusTransition(executor, [
        { taskId: "t", from: "to-do", to: "closed" },
      ]),
    ).rejects.toThrow("Брёвна принимают только из Done");
    await expect(
      assertTaskStatusTransition(executor, [
        { taskId: "t", from: "closed", to: "done" },
      ]),
    ).rejects.toThrow("Карточка в Брёвнах — терминальный статус");
    expect(queries()).toBe(0);
  });

  it("lets a same-status move pass without a query", async () => {
    const { executor, queries } = counted();
    await assertTaskStatusTransition(executor, [
      { taskId: "t", from: "done", to: "done" },
    ]);
    expect(queries()).toBe(0);
  });
});
