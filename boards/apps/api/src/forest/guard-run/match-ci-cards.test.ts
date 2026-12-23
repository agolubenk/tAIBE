import { describe, expect, it } from "vite-plus/test";
import { workflowRefs } from "./match-ci-cards";

describe("workflowRefs (TB-45 rule 7)", () => {
  it("drops the @ suffix and adds the file name", () => {
    expect(workflowRefs(".github/workflows/ci.yml@refs/heads/main")).toEqual([
      ".github/workflows/ci.yml",
      "ci.yml",
    ]);
    expect(workflowRefs(".github/workflows/ci.yml@main")).toEqual([
      ".github/workflows/ci.yml",
      "ci.yml",
    ]);
  });

  it("keeps a bare file name once and an empty path empty", () => {
    expect(workflowRefs("ci.yml")).toEqual(["ci.yml"]);
    expect(workflowRefs("@main")).toEqual([]);
  });
});
