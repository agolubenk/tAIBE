import { describe, expect, it } from "vite-plus/test";
import { emailChangeLinks } from "./notify";

// TB-31 R-4: the token goes in the fragment, so it never reaches a server log.

describe("email change links", () => {
  it("puts the token in the fragment and the deny hint after it", () => {
    for (const clientUrl of [
      "https://boards.example",
      "https://boards.example/",
    ]) {
      expect(emailChangeLinks(clientUrl, "row.secret")).toEqual({
        confirmLink: "https://boards.example/account/email-change#t=row.secret",
        denyLink:
          "https://boards.example/account/email-change#t=row.secret&a=deny",
      });
    }
  });
});
