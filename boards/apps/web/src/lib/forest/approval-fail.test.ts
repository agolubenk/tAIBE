import type { TFunction } from "i18next";
import { describe, expect, it } from "vite-plus/test";
import { FAIL_CODES } from "@kaneo/forest";
import { approvalFailWords } from "./approval-fail";

const t = ((key: string) => key) as unknown as TFunction;

// TB-243: the owner reads the code in words, not the agent's English text.
describe("approvalFailWords", () => {
  it("names a known code before the first «:»", () => {
    expect(
      approvalFailWords(
        "status_gone: «закрыто» is not a status of the card's project now",
        t,
      ),
    ).toBe("workspace:forest.approvals.failCode.status_gone");
    expect(approvalFailWords("http_400: Invalid status", t)).toBe(
      "workspace:forest.approvals.failCode.http_400",
    );
  });

  it("gives the generic words for an unknown or empty reason", () => {
    expect(approvalFailWords("mystery: whatever", t)).toBe(
      "workspace:forest.approvals.failCode.unknown",
    );
    expect(approvalFailWords(null, t)).toBe(
      "workspace:forest.approvals.failCode.unknown",
    );
    expect(approvalFailWords("", t)).toBe(
      "workspace:forest.approvals.failCode.unknown",
    );
  });

  it("has a word for every shared code", () => {
    for (const code of FAIL_CODES) {
      expect(approvalFailWords(`${code}: detail`, t)).toBe(
        `workspace:forest.approvals.failCode.${code}`,
      );
    }
  });
});
