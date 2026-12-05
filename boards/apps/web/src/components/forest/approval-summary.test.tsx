import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ApprovalSummary } from "./approval-summary";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) =>
      options?.category ? `${key}|${options.category}` : key,
  }),
}));

afterEach(cleanup);

// TB-45 rule 2: the owner reads which category an agent asks for.
describe("ApprovalSummary for set_permanence", () => {
  it("names the asked category", () => {
    render(
      <ApprovalSummary
        action="set_permanence"
        params={{ permanence: "periodic", permanenceParams: "{}" }}
      />,
    );
    expect(
      screen.getByText(
        "workspace:forest.approvals.action.setPermanence|tasks:card.permanence.category.periodic",
      ),
    ).toBeVisible();
  });

  it("says the removal of a category", () => {
    render(
      <ApprovalSummary
        action="set_permanence"
        params={{ permanence: "", permanenceParams: "" }}
      />,
    );
    expect(
      screen.getByText("workspace:forest.approvals.action.clearPermanence"),
    ).toBeVisible();
  });
});
