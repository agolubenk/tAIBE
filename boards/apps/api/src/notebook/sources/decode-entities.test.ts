import { describe, expect, it } from "vite-plus/test";
import { decodeEntities } from "./decode-entities";

describe("decodeEntities", () => {
  it("decodes named and numeric entities", () => {
    expect(decodeEntities("A &amp; B &#43; &laquo;C&raquo;")).toBe(
      "A & B + «C»",
    );
  });

  it("leaves unknown names and Object prototype keys as written", () => {
    expect(decodeEntities("&unknown; &constructor; &toString;")).toBe(
      "&unknown; &constructor; &toString;",
    );
  });
});
