import { render } from "@react-email/render";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import enUS from "../../../../i18n/en-US.json";
import ruRU from "../../../../i18n/ru-RU.json";
import WorkspaceInvitationEmail from "./workspace-invitation";

// Owner, 12.12: invitations speak English and Russian only.
describe("WorkspaceInvitationEmail", () => {
  it("renders the invitation in Russian with the Russian copy", async () => {
    const html = await render(
      createElement(WorkspaceInvitationEmail, {
        workspaceName: "Продукт",
        inviterName: "Алиса",
        inviterEmail: "alice@example.com",
        invitationLink: "https://kaneo.example/invite/abc",
        to: "invite@example.com",
        copy: ruRU.invitations.email,
      }),
    );

    expect(html).toContain("Присоединяйтесь к Продукт");
    expect(html).toContain("Принять приглашение");
    expect(html).toContain("Алиса (alice@example.com)");
  });
});

describe("WorkspaceInvitationEmail default copy", () => {
  it("renders without a copy prop so previews and exports work", async () => {
    const html = await render(
      createElement(WorkspaceInvitationEmail, {
        workspaceName: "Acme Inc",
        inviterName: "John Doe",
        inviterEmail: "john@acme.com",
        invitationLink: "https://kaneo.app/invite/abc123",
        to: "invitee@example.com",
      }),
    );

    expect(html).toContain("Join Acme Inc");
    expect(html).toContain("Accept invitation");
  });

  it("keeps the fallback in sync with the en-US bundle", async () => {
    const html = await render(
      createElement(WorkspaceInvitationEmail, {
        workspaceName: "Acme Inc",
        inviterName: "John Doe",
        inviterEmail: "john@acme.com",
        invitationLink: "https://kaneo.app/invite/abc123",
        to: "invitee@example.com",
      }),
    );
    const withEnUs = await render(
      createElement(WorkspaceInvitationEmail, {
        workspaceName: "Acme Inc",
        inviterName: "John Doe",
        inviterEmail: "john@acme.com",
        invitationLink: "https://kaneo.app/invite/abc123",
        to: "invitee@example.com",
        copy: enUS.invitations.email,
      }),
    );

    expect(html).toBe(withEnUs);
  });

  it("renders the role and expiry with translated labels", async () => {
    const html = await render(
      createElement(WorkspaceInvitationEmail, {
        workspaceName: "Продукт",
        inviterName: "Алиса",
        inviterEmail: "alice@example.com",
        invitationLink: "https://kaneo.example/invite/abc",
        to: "invite@example.com",
        locale: "ru-RU",
        role: "Участник",
        expiresAt: new Date("2026-10-13T12:00:00Z"),
        copy: ruRU.invitations.email,
      }),
    );

    expect(html).toContain("Сведения о приглашении");
    expect(html).toContain("Участник");
    expect(html).toContain("13 окт. 2026");
  });
});
