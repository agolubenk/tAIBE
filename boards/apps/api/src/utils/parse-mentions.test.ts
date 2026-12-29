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
          '<kaneo-mentions id="other">x</kaneo-mentions>' +
          '<kaneo-mention-x id="user-9">@X</kaneo-mention-x>' +
          '<kaneo-mentionfoo id="user-8">@Y</kaneo-mentionfoo>',
      ),
    ).toEqual([]);
  });

  it("ignores a lookalike id inside another attribute value", () => {
    expect(
      parseMentionIds(
        `<kaneo-mention title='see id="user-9" here'>@Mira</kaneo-mention>`,
      ),
    ).toEqual([]);
    expect(
      parseMentionIds(
        "<kaneo-mention title=\"see id='user-8' here\">@Mira</kaneo-mention>",
      ),
    ).toEqual([]);
  });

  it("accepts single quotes and whitespace around the equals sign", () => {
    expect(
      parseMentionIds(
        "<kaneo-mention id='user-1'>@Sam</kaneo-mention>" +
          '<kaneo-mention id = "user-2">@Mira</kaneo-mention>',
      ),
    ).toEqual(["user-1", "user-2"]);
  });

  it("keeps a mention id containing a quote of the other kind", () => {
    expect(
      parseMentionIds(
        `<kaneo-mention id="user-'1" label="x>y">@Sam</kaneo-mention>`,
      ),
    ).toEqual(["user-'1"]);
  });

  it("handles an unterminated tag without looping", () => {
    expect(parseMentionIds('<kaneo-mention id="user-1')).toEqual([]);
    expect(
      parseMentionIds('<kaneo-mention id="user-1"><kaneo-mention id="user-1'),
    ).toEqual(["user-1"]);
  });

  it("stays fast on adversarial input", () => {
    const content = "<kaneo-mention".repeat(20000);
    const started = Date.now();
    expect(parseMentionIds(content)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
