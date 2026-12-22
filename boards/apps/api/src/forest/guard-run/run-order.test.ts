import { describe, expect, it } from "vite-plus/test";
import { compareRunKeys, decideRun, isFromFuture } from "./run-order";

const at = (iso: string) => new Date(iso);
const key = (iso: string, attempt = 1, runId = 0) => ({
  runCreatedAt: at(iso),
  attempt,
  runId,
});

describe("guard run order (TB-45 rule 7)", () => {
  it("orders by created time, then attempt, then run id", () => {
    expect(
      compareRunKeys(key("2026-12-02T10:00:00Z"), key("2026-12-01T10:00:00Z")),
    ).toBe(1);
    expect(
      compareRunKeys(
        key("2026-12-01T10:00:00Z", 2),
        key("2026-12-01T10:00:00Z", 1),
      ),
    ).toBe(1);
    expect(
      compareRunKeys(
        key("2026-12-01T10:00:00Z", 1, 5),
        key("2026-12-01T10:00:00Z", 1, 9),
      ),
    ).toBe(-1);
    expect(
      compareRunKeys(key("2026-12-01T10:00:00Z"), key("2026-12-01T10:00:00Z")),
    ).toBe(0);
  });

  it("opens a bug on the first red and comments into an open one", () => {
    const first = decideRun({
      status: "red",
      key: key("2026-12-01T10:00:00Z"),
      last: null,
      openBugId: null,
    });
    expect(first).toEqual({ bug: "create", applies: true });
    const again = decideRun({
      status: "red",
      key: key("2026-12-02T10:00:00Z"),
      last: key("2026-12-01T10:00:00Z"),
      openBugId: "b1",
    });
    expect(again).toEqual({ bug: "comment", applies: true, bugTaskId: "b1" });
  });

  it("lets a rerun of the last run reach the card", () => {
    const rerun = decideRun({
      status: "green",
      key: key("2026-12-01T10:00:00Z", 2),
      last: key("2026-12-01T10:00:00Z", 1),
      openBugId: null,
    });
    expect(rerun).toEqual({ bug: "none", applies: true });
  });

  it("keeps an older run, or an equal key, as a history row only", () => {
    const older = decideRun({
      status: "red",
      key: key("2026-11-30T10:00:00Z"),
      last: key("2026-12-01T10:00:00Z"),
      openBugId: "b1",
    });
    expect(older).toEqual({ bug: "none", applies: false });
    const equal = decideRun({
      status: "red",
      key: key("2026-12-01T10:00:00Z"),
      last: key("2026-12-01T10:00:00Z"),
      openBugId: null,
    });
    expect(equal).toEqual({ bug: "none", applies: false });
  });

  it("refuses times later than now + 5 min", () => {
    const now = at("2026-12-03T12:00:00Z");
    expect(isFromFuture([at("2026-12-03T12:05:00Z")], now)).toBe(false);
    expect(isFromFuture([at("2026-12-03T12:05:01Z")], now)).toBe(true);
    expect(
      isFromFuture(
        [at("2026-12-03T11:00:00Z"), at("2026-12-03T13:00:00Z")],
        now,
      ),
    ).toBe(true);
  });
});
