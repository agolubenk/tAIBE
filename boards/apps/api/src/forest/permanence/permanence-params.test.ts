import { describe, expect, it } from "vite-plus/test";
import { parsePermanenceParams } from "./permanence-params";

describe("parsePermanenceParams", () => {
  it("takes a check guard; a ci guard needs repo owner/name", () => {
    expect(
      parsePermanenceParams("check", {
        guard: { kind: "test", ref: "boards/apps/api/src/x.test.ts" },
      }),
    ).toMatchObject({ ok: true });
    expect(
      parsePermanenceParams("check", {
        guard: { kind: "ci", ref: ".github/workflows/boards-ci.yml" },
      }),
    ).toMatchObject({ ok: false, message: expect.stringContaining("repo") });
    expect(
      parsePermanenceParams("check", {
        guard: { kind: "ci", ref: "boards-ci.yml", repo: "owner-a/repo.b" },
      }),
    ).toMatchObject({ ok: true });
  });

  it("refuses accepted without a review date (rule 3)", () => {
    const accepted = { reason: "только dev", decidedBy: "owner" };
    expect(parsePermanenceParams("accepted", accepted)).toMatchObject({
      ok: false,
      message: expect.stringContaining("reviewAt"),
    });
    expect(
      parsePermanenceParams("accepted", {
        ...accepted,
        reviewAt: "2027-02-01",
      }),
    ).toMatchObject({ ok: true });
  });

  it("takes a schedule of days or a cron at most once a day", () => {
    const periodic = (interval: unknown) =>
      parsePermanenceParams("periodic", { interval, from: "plan" });
    expect(periodic({ days: 60 })).toMatchObject({ ok: true });
    expect(periodic({ days: 0 })).toMatchObject({ ok: false });
    expect(periodic({ cron: "0 6 * * 1" })).toMatchObject({ ok: true });
    expect(periodic({ cron: "0 */6 * * *" })).toMatchObject({ ok: false });
    expect(periodic({ cron: "not a cron" })).toMatchObject({ ok: false });
    expect(periodic({ days: 1, cron: "0 6 * * *" })).toMatchObject({
      ok: false,
    });
  });

  it("refuses unknown keys and params of another category", () => {
    expect(
      parsePermanenceParams("focus", { state: "dormant", extra: 1 }),
    ).toMatchObject({ ok: false });
    expect(
      parsePermanenceParams("focus", {
        guard: { kind: "test", ref: "x" },
      }),
    ).toMatchObject({ ok: false });
    expect(
      parsePermanenceParams("focus", {
        state: "dormant",
        trigger: { bugs: 3, days: 7 },
      }),
    ).toMatchObject({ ok: true });
  });
});
