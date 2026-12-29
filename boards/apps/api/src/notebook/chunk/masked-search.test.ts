import { describe, expect, it } from "vite-plus/test";
import { maskedSearchText, maskedSearchTexts } from "./masked-search";

const join = (...parts: string[]) => parts.join("");
const SECRET = join("gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");

describe("masked keyword search text (TB-206)", () => {
  it("is null for a chunk with no secret", () => {
    expect(maskedSearchText("Аренда", "Аренда истекает через час.")).toBeNull();
  });

  it("masks the body with its marker as a space", () => {
    const masked = maskedSearchText("Ключи", `Ротация ключа ${SECRET} раз.`);
    expect(masked).toBe("Ключи Ротация ключа   раз.");
  });

  it("masks a secret cut at a chunk edge by its neighbour", () => {
    // hardSplit cut SECRET in two: the chunk alone does not hold it whole.
    const chunks = [
      { heading: "Ключи", text: `Ротация ${SECRET.slice(0, 12)}` },
      { heading: "Ключи", text: `${SECRET.slice(12)} раз в квартал.` },
    ];
    const [first, second] = maskedSearchTexts(chunks);
    expect(first).not.toContain(SECRET.slice(0, 12));
    expect(second).not.toContain(SECRET.slice(12));
  });

  it("keeps a neighbour of another section out of the text", () => {
    const chunks = [
      { heading: "Ключи", text: "Ротация ключа раз в квартал." },
      { heading: "Аренда", text: "Аренда карточки истекает." },
    ];
    expect(maskedSearchTexts(chunks)).toEqual([null, null]);
  });
});
