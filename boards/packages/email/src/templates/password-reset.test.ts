import { render } from "@react-email/render";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import PasswordResetEmail from "./password-reset";

// Owner, 12.12: emails speak English and Russian only.
describe("PasswordResetEmail", () => {
  it("renders Russian copy for a Russian locale", async () => {
    const html = await render(
      createElement(PasswordResetEmail, {
        resetLink: "https://kaneo.example/reset",
        locale: "ru-RU",
      }),
    );
    expect(html).toContain("Сброс пароля");
    expect(html).toContain("Письмо безопасности tAI-Boards");
    expect(html).not.toContain("Reset your password");
  });

  it("falls back to English for a locale it does not speak", async () => {
    const html = await render(
      createElement(PasswordResetEmail, {
        resetLink: "https://kaneo.example/reset",
        locale: "ja-JP",
      }),
    );
    expect(html).toContain("Reset your password");
    expect(html).toContain("tAI-Boards security email");
  });
});
