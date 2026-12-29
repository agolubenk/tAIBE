import { describe, expect, it } from "vite-plus/test";
import { writeAck } from "./write-ack.js";

describe("writeAck", () => {
  it("keeps the small task fields and drops the description", () => {
    expect(
      writeAck("task", {
        id: "t-1",
        number: 12,
        title: "Card",
        description: "д".repeat(2_000),
        status: "in-progress",
        priority: "high",
        userId: "u-1",
        projectId: "p-1",
        position: 3,
      }),
    ).toEqual({
      id: "t-1",
      number: 12,
      title: "Card",
      status: "in-progress",
      priority: "high",
      userId: "u-1",
    });
  });

  it("keeps the comment identity and drops the content", () => {
    expect(
      writeAck("comment", {
        id: "c-1",
        taskId: "t-1",
        type: "comment",
        content: "к".repeat(2_000),
        userId: "u-1",
        eventData: { author: "agent" },
        createdAt: "2026-12-28T10:00:00Z",
      }),
    ).toEqual({
      id: "c-1",
      taskId: "t-1",
      type: "comment",
      createdAt: "2026-12-28T10:00:00Z",
    });
  });

  it("passes a non-object answer through", () => {
    expect(writeAck("task", null)).toBeNull();
    expect(writeAck("task", { id: "t-1" })).toEqual({ id: "t-1" });
  });
});
