import { describe, expect, it } from "vite-plus/test";
import { EMAIL_CHANGE_ROUTES, maskEmail } from "./email-change";

// TB-31 R-4: the masked address in the emails and on the link page.

describe("email change contract", () => {
  it("masks all of the local part but its first character", () => {
    expect(maskEmail("ivan.petrov@example.com")).toBe("i***@example.com");
    expect(maskEmail("a@b.c")).toBe("a***@b.c");
    expect(maskEmail("a@b@example.org")).toBe("a***@example.org");
  });

  it("shows nothing of a string that is not an address", () => {
    expect(maskEmail("")).toBe("***");
    expect(maskEmail("@example.com")).toBe("***");
    expect(maskEmail("no-at-sign")).toBe("***");
  });

  it("keeps every route under /tb/email-change/", () => {
    for (const route of Object.values(EMAIL_CHANGE_ROUTES)) {
      expect(route).toMatch(/^\/tb\/email-change\/[a-z]+$/);
    }
  });
});
