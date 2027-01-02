import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vite-plus/test";
import { assertClosedColumnChange } from "./closed-column-guard";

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
