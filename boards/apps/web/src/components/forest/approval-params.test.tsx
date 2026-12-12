import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ApprovalParams } from "./approval-params";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/lib/format", () => ({
  formatDateTime: (value: string) => `time(${value})`,
}));

afterEach(cleanup);

const f = "tasks:card.permanence.fields";

function lines() {
  return [...document.querySelectorAll("dt")].map(
    (dt) => `${dt.textContent}=${dt.nextElementSibling?.textContent}`,
  );
}

function show(params: unknown, action = "set_permanence") {
  render(
    <ApprovalParams
      action={action}
      params={{
        permanence: "periodic",
        permanenceParams:
          typeof params === "string" ? params : JSON.stringify(params),
      }}
    />,
  );
}

// GLM #601 (product): the owner sees the asked params next to the buttons.
describe("ApprovalParams", () => {
  it("lists the asked schedule, so two periodic requests differ", () => {
    show({ interval: { days: 90 }, from: "close" });
    expect(lines()).toEqual([
      `${f}.intervalDays=90`,
      `${f}.from=tasks:card.permanence.from.close`,
    ]);
  });

  it("names the guard and the focus state and formats the due time", () => {
    show({
      guard: { kind: "ci", ref: "ci.yml", repo: "o/r" },
      state: "focus",
      dueAt: "2027-01-15T07:30:00Z",
    });
    expect(lines()).toEqual([
      `${f}.guardKind=tasks:card.permanence.guardKind.ci`,
      `${f}.guardRef=ci.yml`,
      `${f}.guardRepo=o/r`,
      `${f}.focusState=tasks:card.permanence.focusState.focus`,
      `${f}.dueAt=time(2027-01-15T07:30:00Z)`,
    ]);
  });

  it("shows a key it does not know at any depth instead of hiding it", () => {
    show({ trigger: { bugs: 3, days: 7, prs: 2 }, guard: "x", extra: [1] });
    expect(lines()).toEqual([
      `${f}.triggerBugs=3`,
      `${f}.triggerDays=7`,
      "trigger.prs=2",
      'guard="x"',
      "extra=[1]",
    ]);
  });

  it("shows params that are not an object as stored", () => {
    show("[1,2]");
    expect(lines()).toEqual(["tasks:card.fields.permanenceParams=[1,2]"]);
  });

  it("shows nothing for another action or a removal", () => {
    show({ interval: { days: 5 } }, "set_priority");
    render(
      <ApprovalParams
        action="set_permanence"
        params={{ permanence: "", permanenceParams: "" }}
      />,
    );
    expect(screen.queryByRole("definition")).toBeNull();
    expect(lines()).toEqual([]);
  });
});
