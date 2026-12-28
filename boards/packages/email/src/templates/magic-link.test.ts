import { render } from "@react-email/render";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import MagicLinkEmail from "./magic-link";

// Owner, 12.12: emails speak English and Russian only.
describe("MagicLinkEmail", () => {
  it("renders Russian copy for a Russian locale", async () => {
    const html = await render(
      createElement(MagicLinkEmail, {
        magicLink: "https://kaneo.example/auth",
        locale: "ru-RU",
      }),
    );
    expect(html).toContain("Вход в tAI-Boards");
    expect(html).toContain("Письмо безопасности tAI-Boards");
    expect(html).not.toContain("Sign in to tAI-Boards");
  });

  it("falls back to English for a locale it does not speak", async () => {
    const html = await render(
      createElement(MagicLinkEmail, {
        magicLink: "https://kaneo.example/auth",
        locale: "ja-JP",
      }),
    );
    expect(html).toContain("Sign in to tAI-Boards");
    expect(html).toContain("tAI-Boards security email");
  });
});
