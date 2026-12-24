import { describe, expect, it } from "vite-plus/test";
import { parseSessionLabel } from "./actor";

describe("parseSessionLabel", () => {
  it("reads a plain label and a percent-encoded Unicode one", () => {
    expect(parseSessionLabel("night-1")).toBe("night-1");
    expect(parseSessionLabel(encodeURIComponent("наследник"))).toBe(
      "наследник",
    );
    expect(parseSessionLabel("bad%zz")).toBeNull();
    expect(parseSessionLabel("bad label/with*bad")).toBeNull();
  });
});
