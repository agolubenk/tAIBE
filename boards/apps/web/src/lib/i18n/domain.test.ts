import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("i18next", () => ({
  default: {
    t: (key: string, options?: { defaultValue?: string }) =>
      key.startsWith("tasks:severity.") ||
      key.startsWith("tasks:priority.") ||
      key === "tasks:status.to-do"
        ? `[${key}]`
        : (options?.defaultValue ?? key),
  },
}));

import {
  getPriorityLabel,
  getSeverityLabel,
  getStatusDisplayLabel,
  getStatusLabel,
} from "./domain";

describe("domain labels (TB-220)", () => {
  it("gives a known severity its label, in any case and with spaces", () => {
    expect(getSeverityLabel("high")).toBe("[tasks:severity.high]");
    expect(getSeverityLabel(" High ")).toBe("[tasks:severity.high]");
    expect(getSeverityLabel("CRITICAL")).toBe("[tasks:severity.critical]");
  });

  it("shows free-text severity as written", () => {
    expect(getSeverityLabel("Критичная")).toBe("Критичная");
    expect(getSeverityLabel("major")).toBe("major");
    // A dot would read as a nested i18n key; it never reaches i18n.
    expect(getSeverityLabel("p0.blocker")).toBe("p0.blocker");
  });

  it("labels priority by key and falls back to display case for status", () => {
    expect(getPriorityLabel("urgent")).toBe("[tasks:priority.urgent]");
    expect(getStatusLabel("to-do")).toBe("[tasks:status.to-do]");
    expect(getStatusLabel("qa-check")).toBe("Qa Check");
  });

  it("shows a custom column by its own name (TB-228)", () => {
    expect(getStatusDisplayLabel("qa-check", "QA Check")).toBe("QA Check");
    expect(getStatusDisplayLabel("to-do", "Backlog")).toBe("Backlog");
    expect(getStatusDisplayLabel("to-do", "To Do")).toBe(
      "[tasks:status.to-do]",
    );
    expect(getStatusDisplayLabel("qa-check")).toBe("Qa Check");
  });
});
