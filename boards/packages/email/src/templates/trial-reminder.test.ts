import { render } from "@react-email/render";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import TrialReminderEmail from "./trial-reminder";

const BILLING = "https://cloud.kaneo.app/settings/workspace/billing";

const renderEmail = (props: Parameters<typeof TrialReminderEmail>[0]) =>
  render(createElement(TrialReminderEmail, props));

describe("TrialReminderEmail", () => {
  it("counts the used and the left days of the trial", async () => {
    const html = await renderEmail({
      workspaceName: "Acme",
      daysLeft: 3,
      billingUrl: BILLING,
    });
    expect(html).toContain("Your trial ends in 3 days");
    expect(html).toContain("3 days left on your Acme trial");
    expect(html).toContain("11 of 14 days used");
    expect(html).toContain("3 days left");
    expect(html).toContain("11 of 14");
    expect(html).toContain(BILLING);
    expect(html).toContain("Choose a plan");
  });

  it("says «tomorrow» on the last day", async () => {
    const html = await renderEmail({
      workspaceName: "Acme",
      daysLeft: 1,
      billingUrl: BILLING,
    });
    expect(html).toContain("Your trial ends tomorrow");
    expect(html).toContain("1 day left on your Acme trial");
    expect(html).toContain("13 of 14 days used");
    expect(html).toContain("1 day left");
  });

  it("says the trial has ended and that the workspace is read-only", async () => {
    const html = await renderEmail({
      workspaceName: "Acme",
      daysLeft: 0,
      billingUrl: BILLING,
    });
    expect(html).toContain("Your trial has ended");
    expect(html).toContain("14 of 14 days used");
    expect(html).toContain("Ended");
    expect(html).toContain("read-only");
  });

  it("caps the used days when a trial was extended past its length", async () => {
    const html = await renderEmail({
      workspaceName: "Acme",
      daysLeft: 20,
      trialDays: 14,
      billingUrl: BILLING,
    });
    expect(html).toContain("0 of 14 days used");
    expect(html).toContain("Your trial ends in 20 days");
  });

  it("names the end date and the owner in the frame and the footer", async () => {
    const html = await renderEmail({
      workspaceName: "Acme",
      daysLeft: 3,
      billingUrl: BILLING,
      endsAt: "2026-10-14T00:00:00.000Z",
      email: "maya@example.com",
    });
    expect(html).toContain("Acme workspace, ends Oct 14");
    expect(html).toContain(
      "Sent to maya@example.com because you own the Acme workspace",
    );
    expect(html).toContain("Billing");
  });

  it("keeps the generic reason when there is no owner address", async () => {
    const html = await renderEmail({
      workspaceName: "Acme",
      daysLeft: 3,
      billingUrl: BILLING,
    });
    expect(html).toContain("Acme workspace");
    expect(html).toContain(
      "You are receiving this because you own this workspace",
    );
  });
});
