import { render } from "@react-email/render";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import MagicLinkEmail from "./magic-link";
import { passkeyAddedSubject } from "./passkey-added";
import { reauthCodeSubject } from "./reauth-code";
import { emailHtmlLang, resolveEmailLocale } from "./resolve-locale";

// TB-31 (spec «Экран»): the emails speak Russian to a user whose locale is
// ru; the web stores it as "ru-RU".
describe("resolveEmailLocale", () => {
  it.each([
    ["ru-RU", "ru"],
    ["ru", "ru"],
    ["RU", "ru"],
    ["zh-TW", "en"],
    ["de-AT", "en"],
    ["uk-UA", "en"],
    [null, "en"],
  ] as const)("%s → %s", (locale, expected) => {
    expect(resolveEmailLocale(locale)).toBe(expected);
  });

  it("ru is the html language", () => {
    expect(emailHtmlLang("ru")).toBe("ru");
  });
});

describe("ru outside the email change", () => {
  it("the sign-in link email", async () => {
    const html = await render(
      createElement(MagicLinkEmail, {
        magicLink: "https://kaneo.example/magic",
        locale: "ru-RU",
      }),
    );
    expect(html).toContain('lang="ru"');
    expect(html).toContain("Войти в tAI-Boards");
    expect(html).not.toContain("Sign in to tAI-Boards");
  });

  it("subjects", () => {
    expect(reauthCodeSubject("123456", "ru")).toBe(
      "123456 — код подтверждения tAI-Boards",
    );
    expect(passkeyAddedSubject("MacBook", "ru-RU")).toBe(
      "К аккаунту tAI-Boards добавлен ключ входа: MacBook",
    );
  });
});
