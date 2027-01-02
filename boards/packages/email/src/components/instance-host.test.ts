import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { instanceHost } from "./instance-host";

describe("instanceHost", () => {
  let clientUrl: string | undefined;

  beforeEach(() => {
    clientUrl = process.env.KANEO_CLIENT_URL;
    delete process.env.KANEO_CLIENT_URL;
  });

  afterEach(() => {
    if (clientUrl === undefined) delete process.env.KANEO_CLIENT_URL;
    else process.env.KANEO_CLIENT_URL = clientUrl;
  });

  it("names the host of the configured client URL", () => {
    process.env.KANEO_CLIENT_URL = "https://boards.example/app";
    expect(instanceHost()).toBe("boards.example");
  });

  it("keeps the port of a local instance", () => {
    process.env.KANEO_CLIENT_URL = "http://localhost:5173";
    expect(instanceHost()).toBe("localhost:5173");
  });

  it("returns undefined when the URL is missing or unreadable", () => {
    expect(instanceHost()).toBeUndefined();
    process.env.KANEO_CLIENT_URL = "not a url";
    expect(instanceHost()).toBeUndefined();
  });
});
