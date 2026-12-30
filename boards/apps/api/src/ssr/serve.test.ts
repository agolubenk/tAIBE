import { describe, expect, it } from "vite-plus/test";
import { parseVersionSpec } from "./serve";

describe("parseVersionSpec", () => {
  it("reads the latest, previous and exact versions", () => {
    expect(parseVersionSpec(undefined)).toBe("latest");
    expect(parseVersionSpec("")).toBe("latest");
    expect(parseVersionSpec("latest")).toBe("latest");
    expect(parseVersionSpec("-1")).toBe("-1");
    expect(parseVersionSpec(7)).toBe(7);
    expect(parseVersionSpec("7")).toBe(7);
  });

  it("refuses values that only begin with a number", () => {
    for (const value of ["2abc", "1.9", "2 ", " 2", "+2", "1e3", "0x10"]) {
      expect(() => parseVersionSpec(value)).toThrow(
        /version must be 'latest', '-1' or a positive number/,
      );
    }
  });

  it("refuses zero, negatives and unsafe integers", () => {
    for (const value of ["0", "-2", 0, -3, 1.5, 9007199254740992]) {
      expect(() => parseVersionSpec(value)).toThrow(
        /version must be 'latest', '-1' or a positive number/,
      );
    }
  });
});
