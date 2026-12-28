import { describe, expect, it } from "vite-plus/test";
import { getInvitationEmailSubject } from "../../../apps/api/src/utils/get-invitation-email-subject";

// Owner, 12.12: invitation emails speak English and Russian only.
describe("getInvitationEmailSubject", () => {
  it("uses Russian copy for Russian locales", () => {
    expect(getInvitationEmailSubject("ru-RU", "Алиса", "Продукт")).toBe(
      "Алиса приглашает вас присоединиться к Продукт в tAI-Boards",
    );
    expect(getInvitationEmailSubject("ru", "Алиса", "Продукт")).toBe(
      "Алиса приглашает вас присоединиться к Продукт в tAI-Boards",
    );
  });

  it("uses English for English and for every other locale", () => {
    for (const locale of ["en-US", "de-DE", "fr-FR", "zh-TW", null]) {
      expect(getInvitationEmailSubject(locale, "Alice", "Producto")).toBe(
        "Alice invited you to join Producto on tAI-Boards",
      );
    }
  });
});
