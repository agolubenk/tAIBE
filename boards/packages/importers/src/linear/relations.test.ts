import { describe, expect, it } from "vite-plus/test";
import type { LinearIssue } from "./client.js";
import { mapRelations } from "./relations.js";

function issue(
  id: string,
  nodes: Array<{ type: string; relatedIssue: { id: string } | null }> = [],
): LinearIssue {
  return {
    id,
    parent: null,
    relations: { nodes },
  } as unknown as LinearIssue;
}

describe("mapRelations", () => {
  it("maps the known Linear relation types", () => {
    expect(
      mapRelations([
        issue("a", [{ type: "blocks", relatedIssue: { id: "b" } }]),
        issue("b"),
      ]),
    ).toEqual([{ sourceKey: "a", targetKey: "b", type: "blocks" }]);
  });

  it("ignores a relation whose type is a prototype key", () => {
    expect(
      mapRelations([
        issue("a", [{ type: "constructor", relatedIssue: { id: "b" } }]),
        issue("b"),
      ]),
    ).toEqual([]);
  });
});
