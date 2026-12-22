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
    expect(html).toContain("Вход в Kaneo");
    expect(html).toContain("Письмо безопасности Kaneo");
    expect(html).not.toContain("Sign in to Kaneo");
  });

  it("falls back to English for a locale it does not speak", async () => {
    const html = await render(
      createElement(MagicLinkEmail, {
        magicLink: "https://kaneo.example/auth",
        locale: "ja-JP",
      }),
    );
    expect(html).toContain("Sign in to Kaneo");
    expect(html).toContain("Kaneo security email");
  });
});
