import { describe, expect, it } from "vite-plus/test";
import { rememberSessionMeta, sessionMetaHeaders } from "./session-meta.js";

describe("session meta (TB-295)", () => {
  it("sends the launch line values as headers for its own session only", () => {
    rememberSessionMeta("journal-1", {
      genome: "0123456789ab",
      prompt: "ba9876543210",
      wake: "peer",
      parent: "r.abcd",
    });

    expect(sessionMetaHeaders("journal-1")).toEqual({
      "x-t-boards-genome": "0123456789ab",
      "x-t-boards-prompt": "ba9876543210",
      "x-t-boards-wake": "peer",
      "x-t-boards-parent": "r.abcd",
    });
    expect(sessionMetaHeaders("other")).toEqual({});
    expect(sessionMetaHeaders(undefined)).toEqual({});
  });

  it("leaves out empty values and drops the previous registration whole", () => {
    rememberSessionMeta("journal-2", {
      genome: "0123456789ab",
      prompt: "ba9876543210",
      wake: "human",
    });
    rememberSessionMeta("journal-2", { wake: "timer" });

    expect(sessionMetaHeaders("journal-2")).toEqual({
      "x-t-boards-wake": "timer",
    });
  });
});
