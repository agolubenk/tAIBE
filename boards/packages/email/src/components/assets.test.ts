import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { emailAsset } from "./assets";

describe("emailAsset", () => {
  let assets: string | undefined;
  let clientUrl: string | undefined;

  beforeEach(() => {
    assets = process.env.KANEO_EMAIL_ASSETS_URL;
    clientUrl = process.env.KANEO_CLIENT_URL;
    delete process.env.KANEO_EMAIL_ASSETS_URL;
    delete process.env.KANEO_CLIENT_URL;
  });

  afterEach(() => {
    if (assets === undefined) delete process.env.KANEO_EMAIL_ASSETS_URL;
    else process.env.KANEO_EMAIL_ASSETS_URL = assets;
    if (clientUrl === undefined) delete process.env.KANEO_CLIENT_URL;
    else process.env.KANEO_CLIENT_URL = clientUrl;
  });

  it("serves the images under the client URL's /email path", () => {
    process.env.KANEO_CLIENT_URL = "https://boards.example/";
    expect(emailAsset("mark")).toBe("https://boards.example/email/mark.png");
  });

  it("prefers the explicit assets URL and strips its trailing slash", () => {
    process.env.KANEO_CLIENT_URL = "https://boards.example";
    process.env.KANEO_EMAIL_ASSETS_URL = "https://cdn.example/assets/";
    expect(emailAsset("mark")).toBe("https://cdn.example/assets/mark.png");
  });

  it("falls back to the relative static path when nothing is configured", () => {
    expect(emailAsset("icon")).toBe("/static/icon.png");
  });
});
