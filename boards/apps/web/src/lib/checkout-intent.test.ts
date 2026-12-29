import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  captureCheckoutIntent,
  clearCheckoutIntent,
  readCheckoutIntent,
} from "./checkout-intent";

afterEach(() => {
  localStorage.clear();
  window.history.replaceState({}, "", "/");
});

describe("checkout intent", () => {
  it("captures a valid plan and interval from the landing address", () => {
    window.history.replaceState({}, "", "/?checkout=team-annual");

    captureCheckoutIntent();

    expect(readCheckoutIntent()).toEqual({ plan: "team", interval: "annual" });
  });

  it("ignores unknown or malformed checkout values", () => {
    for (const value of [
      "enterprise-weekly",
      "team",
      "personal-",
      "TEAM-ANNUAL",
    ]) {
      window.history.replaceState({}, "", `/?checkout=${value}`);
      captureCheckoutIntent();
      expect(readCheckoutIntent()).toBeNull();
    }
  });

  it("keeps a previously captured intent when the current address has none", () => {
    window.history.replaceState({}, "", "/?checkout=personal-monthly");
    captureCheckoutIntent();

    window.history.replaceState({}, "", "/dashboard");
    captureCheckoutIntent();

    expect(readCheckoutIntent()).toEqual({
      plan: "personal",
      interval: "monthly",
    });
  });

  it("clears the stored intent", () => {
    localStorage.setItem("kaneo:pending-checkout", "team-monthly");

    clearCheckoutIntent();

    expect(readCheckoutIntent()).toBeNull();
  });

  it("returns null when storage holds a value that is not a valid plan", () => {
    localStorage.setItem("kaneo:pending-checkout", "enterprise-weekly");

    expect(readCheckoutIntent()).toBeNull();
  });
});
