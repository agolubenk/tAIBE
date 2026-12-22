import { describe, expect, it } from "vite-plus/test";
import {
  decidePermanenceWrite,
  type PermanenceState,
  resetsDueDate,
} from "./decide-permanence-write";

const none: PermanenceState = { permanence: null, params: null };
const check: PermanenceState = {
  permanence: "check",
  params: { guard: { kind: "test", ref: "a.test.ts" } },
};
const focus: PermanenceState = {
  permanence: "focus",
  params: { state: "dormant" },
};
const periodic = (days: number): PermanenceState => ({
  permanence: "periodic",
  params: { interval: { days }, from: "plan" },
});
const accepted = (reviewAt: string): PermanenceState => ({
  permanence: "accepted",
  params: { reason: "r", decidedBy: "owner", reviewAt },
});

describe("decidePermanenceWrite", () => {
  it("lets an agent set and change check and focus", () => {
    expect(decidePermanenceWrite(none, check, "agent")).toEqual({ ok: true });
    expect(decidePermanenceWrite(check, focus, "agent")).toEqual({ ok: true });
    expect(
      decidePermanenceWrite(
        focus,
        { permanence: "focus", params: { state: "focus" } },
        "agent",
      ),
    ).toEqual({ ok: true });
  });

  it("sends the three owner's changes of an agent to set_permanence", () => {
    for (const [before, after] of [
      [check, accepted("2027-01-01")],
      [accepted("2027-01-01"), accepted("2027-06-01")],
      [accepted("2027-01-01"), check],
      [check, none],
      [none, periodic(30)],
      [periodic(30), periodic(60)],
    ] as const) {
      expect(decidePermanenceWrite(before, after, "agent")).toMatchObject({
        ok: false,
        code: "approval_required",
      });
      expect(decidePermanenceWrite(before, after, "member-ui")).toMatchObject({
        ok: false,
        code: "owner_session_required",
      });
      expect(decidePermanenceWrite(before, after, "owner-ui")).toEqual({
        ok: true,
      });
    }
  });

  it("reads params by content, not by key order", () => {
    const stored: PermanenceState = {
      permanence: "periodic",
      params: { from: "plan", interval: { days: 30 } },
    };
    expect(decidePermanenceWrite(stored, periodic(30), "agent")).toEqual({
      ok: true,
    });
  });
});

describe("resetsDueDate", () => {
  it("clears the date on a new category or a new schedule only", () => {
    expect(resetsDueDate(none, periodic(30))).toBe(true);
    expect(resetsDueDate(periodic(30), periodic(60))).toBe(true);
    expect(resetsDueDate(periodic(30), periodic(30))).toBe(false);
    expect(
      resetsDueDate(focus, { permanence: "focus", params: { state: "focus" } }),
    ).toBe(false);
  });
});
