import { render } from "@react-email/render";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import PasswordChangedEmail, {
  passwordChangedSubject,
} from "./password-changed";

const LINK = "https://kaneo.example/auth/forgot-password";

describe("PasswordChangedEmail (TB-31 R-3)", () => {
  it("says the password was changed and links «This wasn't me» to the reset page", async () => {
    const html = await render(
      createElement(PasswordChangedEmail, { resetLink: LINK }),
    );
    expect(html).toContain("Password changed");
    expect(html).toContain(LINK);
    expect(html).toContain("This wasn&#x27;t me");
    expect(html).toContain("it leads to the password reset page");
  });

  it("ru: the page language, the copy and the reason", async () => {
    const html = await render(
      createElement(PasswordChangedEmail, {
        resetLink: LINK,
        locale: "ru-RU",
        email: "maya@example.com",
        instance: "kaneo.example",
      }),
    );
    expect(html).toContain('lang="ru"');
    expect(html).toContain("Пароль изменён");
    expect(html).toContain("Это не я");
    expect(html).toContain("она ведёт на страницу сброса пароля");
    expect(html).toContain("пароль аккаунта в kaneo.example изменён");
    expect(html).toContain("Справка");
    expect(html).not.toContain("Password changed");
  });

  it.each([
    ["en-US", "The password of your tAI-Boards account was changed"],
    ["ru-RU", "Пароль аккаунта tAI-Boards изменён"],
    ["de-DE", "The password of your tAI-Boards account was changed"],
  ])("subject in %s", (locale, subject) => {
    expect(passwordChangedSubject(locale)).toBe(subject);
  });
});
