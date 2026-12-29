import { describe, expect, it } from "vite-plus/test";
import { FAIL_CODES, failCode } from "./index.js";

describe("failCode", () => {
  it("recognises every shared fail code on its own", () => {
    for (const code of FAIL_CODES) {
      expect(failCode(code)).toBe(code);
    }
  });

  it("reads the code before the first colon and ignores the detail", () => {
    expect(failCode("target_gone")).toBe("target_gone");
    expect(failCode("status_gone: «wip» is not a status of the project")).toBe(
      "status_gone",
    );
    expect(failCode("apply_deferred:cause:detail")).toBe("apply_deferred");
    expect(failCode("http_403: forbidden")).toBe("http_403");
  });

  it("returns null for a missing or unknown reason", () => {
    expect(failCode(null)).toBeNull();
    expect(failCode("")).toBeNull();
    expect(failCode("some other refusal")).toBeNull();
    expect(failCode("target_gone_extra")).toBeNull();
    expect(failCode("moved")).toBeNull();
    expect(failCode(":target_gone")).toBeNull();
  });
});
