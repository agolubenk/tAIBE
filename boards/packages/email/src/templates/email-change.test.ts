import { render } from "@react-email/render";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import EmailChangeConfirmEmail, {
  emailChangeConfirmSubject,
} from "./email-change-confirm";
import EmailChangeNoticeEmail, {
  emailChangeNoticeSubject,
} from "./email-change-notice";

const CONFIRM = "https://kaneo.example/account/email-change#t=row.secret";
const DENY = `${CONFIRM}&a=deny`;

describe("EmailChangeConfirmEmail (TB-31 R-4)", () => {
  it("new address: confirm and «This isn't my request», the TTL in hours", async () => {
    const html = await render(
      createElement(EmailChangeConfirmEmail, {
        step: "new",
        target: "maya.new@example.com",
        confirmLink: CONFIRM,
        denyLink: DENY,
        hours: 24,
      }),
    );
    expect(html).toContain("maya.new@example.com");
    expect(html).toContain(CONFIRM);
    expect(html).toContain(DENY.replace("&", "&amp;"));
    expect(html).toContain("This isn&#x27;t my request:");
    expect(html).toContain("The links work for 24 hours.");
  });

  it("current address: the new one masked, «This wasn't me» says what it removes", async () => {
    const html = await render(
      createElement(EmailChangeConfirmEmail, {
        step: "old",
        target: "m***@example.com",
        confirmLink: CONFIRM,
        denyLink: DENY,
        hours: 24,
      }),
    );
    expect(html).toContain("m***@example.com");
    expect(html).toContain("This wasn&#x27;t me:");
    expect(html).toContain("every session is signed out");
  });

  it("ru: the page language, the copy, the reason and the footer", async () => {
    const html = await render(
      createElement(EmailChangeConfirmEmail, {
        step: "new",
        target: "maya.new@example.com",
        confirmLink: CONFIRM,
        denyLink: DENY,
        hours: 24,
        locale: "ru-RU",
        email: "maya.new@example.com",
        device: { browser: "Firefox", os: "Linux" },
      }),
    );
    expect(html).toContain('lang="ru"');
    expect(html).toContain("Подтвердите новый адрес");
    expect(html).toContain("Это не мой запрос:");
    expect(html).toContain("Ссылки действуют 24 ч.");
    expect(html).toContain("как новый email аккаунта в tAI-Boards");
    expect(html).toContain("Сведения о запросе");
    expect(html).toContain("Firefox на Linux");
    expect(html).toContain("Справка");
    expect(html).not.toContain("Confirm the new email");
  });

  it.each([
    ["new", "de-DE", "Confirm the new email for your tAI-Boards account"],
    ["new", "xx", "Confirm the new email for your tAI-Boards account"],
    ["old", "ru-RU", "Подтвердите смену email аккаунта tAI-Boards"],
  ] as const)("subject %s in %s", (step, locale, subject) => {
    expect(emailChangeConfirmSubject(step, locale)).toBe(subject);
  });
});

describe("EmailChangeNoticeEmail (TB-31 R-4)", () => {
  it("changed: names the new address, no button", async () => {
    const html = await render(
      createElement(EmailChangeNoticeEmail, {
        kind: "changed",
        newEmail: "m***@example.com",
      }),
    );
    expect(html).toContain("The account&#x27;s email is now m***@example.com");
    expect(html).not.toContain("Reset the password");
  });

  it("admin-changed: says an administrator did it and every session is out", async () => {
    const html = await render(
      createElement(EmailChangeNoticeEmail, {
        kind: "admin-changed",
        newEmail: "m***@example.com",
      }),
    );
    expect(html).toContain(
      "An administrator of this tAI-Boards instance set the account&#x27;s email to m***@example.com",
    );
    expect(html).toContain("Every session was signed out");
    expect(html).not.toContain("Reset the password");
  });

  it("not-me: the reset button and why", async () => {
    const reset = "https://kaneo.example/auth/forgot-password";
    const html = await render(
      createElement(EmailChangeNoticeEmail, {
        kind: "not-me",
        resetLink: reset,
      }),
    );
    expect(html).toContain(reset);
    expect(html).toContain("Reset the password");
    expect(html).toContain("may know your password");
  });

  it("subjects", () => {
    expect(emailChangeNoticeSubject("changed", "ru-RU")).toBe(
      "Email аккаунта tAI-Boards изменён",
    );
    expect(emailChangeNoticeSubject("not-me", "ru")).toBe(
      "Смените пароль аккаунта tAI-Boards",
    );
    // English and Russian only (owner, 12.12): another language gets English
    expect(emailChangeNoticeSubject("admin-changed", "de")).toBe(
      "An administrator changed the email of your tAI-Boards account",
    );
    expect(emailChangeNoticeSubject("admin-changed", "ru")).toBe(
      "Администратор изменил email аккаунта tAI-Boards",
    );
  });
});
