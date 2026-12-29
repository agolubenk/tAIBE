import { describe, expect, it } from "vite-plus/test";
import { parseMentionIds } from "./parse-mentions";

describe("parseMentionIds", () => {
  it("returns no ids for empty or missing text", () => {
    expect(parseMentionIds(null)).toEqual([]);
    expect(parseMentionIds(undefined)).toEqual([]);
    expect(parseMentionIds("")).toEqual([]);
    expect(parseMentionIds("no mentions here")).toEqual([]);
  });

  it("extracts unique ids in order", () => {
    const content =
      'Thanks <kaneo-mention id="user-2">@Mira</kaneo-mention> and ' +
      '<kaneo-mention id="user-1">@Sam</kaneo-mention>, ping ' +
      '<kaneo-mention id="user-2">@Mira</kaneo-mention> again';
    expect(parseMentionIds(content)).toEqual(["user-2", "user-1"]);
  });

  it("reads the id attribute even when the label comes first", () => {
    expect(
      parseMentionIds(
        '<kaneo-mention label="Mira" id="user-1">@Mira</kaneo-mention>',
      ),
    ).toEqual(["user-1"]);
  });

  it("ignores lookalike attributes and tag names", () => {
    expect(
      parseMentionIds(
        '<kaneo-mention data-id="spoofed">@Mira</kaneo-mention>' +
          '<kaneo-mentions id="other">x</kaneo-mentions>',
      ),
    ).toEqual([]);
  });
});
