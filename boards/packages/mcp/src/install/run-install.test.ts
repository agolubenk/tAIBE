import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { runInstall } from "./index.js";

let dir: string;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;

const isPosix = process.platform !== "win32";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kaneo-mcp-install-"));
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }
  if (originalUserProfile === undefined) {
    delete process.env.USERPROFILE;
  } else {
    process.env.USERPROFILE = originalUserProfile;
  }
  await rm(dir, { recursive: true, force: true });
});

describe("runInstall", () => {
  it("writes the server into a custom config and keeps other entries", async () => {
    const configPath = join(dir, "mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        other: true,
        mcpServers: { other: { command: "x", args: ["y"] } },
      }),
    );

    await runInstall([
      "--target",
      "custom",
      "--output",
      configPath,
      "--name",
      "kaneo",
      "--api-url",
      "http://localhost:1337",
      "-y",
    ]);

    expect(process.exitCode).toBeUndefined();
    const parsed = JSON.parse(await readFile(configPath, "utf8"));
    expect(parsed.other).toBe(true);
    expect(parsed.mcpServers.other).toEqual({ command: "x", args: ["y"] });
    expect(parsed.mcpServers.kaneo.command).toBe(process.execPath);
    expect(parsed.mcpServers.kaneo.args[0]).toMatch(/[\\/]index\.js$/);
    expect(parsed.mcpServers.kaneo.env).toEqual({
      KANEO_API_URL: "http://localhost:1337",
    });
    if (isPosix) {
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("writes the project target under --project-dir without an env when --api-url is empty", async () => {
    await runInstall([
      "--target",
      "cursor-project",
      "--project-dir",
      dir,
      "--api-url=",
      "-y",
    ]);

    expect(process.exitCode).toBeUndefined();
    const configPath = join(dir, ".cursor", "mcp.json");
    const parsed = JSON.parse(await readFile(configPath, "utf8"));
    expect(parsed).toEqual({
      mcpServers: {
        kaneo: {
          command: process.execPath,
          args: [expect.stringMatching(/[\\/]index\.js$/)],
        },
      },
    });
    expect(parsed.mcpServers.kaneo.env).toBeUndefined();
    if (isPosix) {
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("writes the cursor-user target inside the user home directory", async () => {
    await runInstall([
      "--target",
      "cursor-user",
      "--api-url",
      "http://localhost:1337",
      "-y",
    ]);

    expect(process.exitCode).toBeUndefined();
    const configPath = join(dir, ".cursor", "mcp.json");
    const parsed = JSON.parse(await readFile(configPath, "utf8"));
    expect(parsed.mcpServers.kaneo).toEqual({
      command: process.execPath,
      args: [expect.stringMatching(/[\\/]index\.js$/)],
      env: { KANEO_API_URL: "http://localhost:1337" },
    });
    if (isPosix) {
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses to overwrite an existing entry without -y and leaves the file as is", async () => {
    const configPath = join(dir, "mcp.json");
    const original = JSON.stringify({
      mcpServers: { kaneo: { command: "old", args: [] } },
    });
    await writeFile(configPath, original);

    await runInstall(["--target", "custom", "--output", configPath]);

    expect(process.exitCode).toBe(1);
    expect(await readFile(configPath, "utf8")).toBe(original);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Entry "kaneo" already exists'),
    );
  });

  it("replaces a stale entry on -y, keeps other servers, and is idempotent", async () => {
    const configPath = join(dir, "mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          kaneo: {
            command: "old-bin",
            args: ["--legacy"],
            env: { KANEO_API_URL: "http://stale", EXTRA: "1" },
            disabled: true,
          },
          other: { command: "x", args: ["y"] },
        },
      }),
    );

    const args = [
      "--target",
      "custom",
      "--output",
      configPath,
      "--api-url",
      "http://localhost:1337",
      "-y",
    ];
    await runInstall(args);
    expect(process.exitCode).toBeUndefined();
    const firstText = await readFile(configPath, "utf8");
    const first = JSON.parse(firstText);
    expect(first).toEqual({
      mcpServers: {
        kaneo: {
          command: process.execPath,
          args: [expect.stringMatching(/[\\/]index\.js$/)],
          env: { KANEO_API_URL: "http://localhost:1337" },
        },
        other: { command: "x", args: ["y"] },
      },
    });

    await runInstall(args);
    expect(process.exitCode).toBeUndefined();
    expect(await readFile(configPath, "utf8")).toBe(firstText);
  });

  it("refuses a reserved server name and writes nothing", async () => {
    const configPath = join(dir, "mcp.json");

    await runInstall([
      "--target",
      "custom",
      "--output",
      configPath,
      "--name",
      "__proto__",
      "-y",
    ]);

    expect(process.exitCode).toBe(1);
    await expect(stat(configPath)).rejects.toThrow();
  });

  it("refuses a config that is not valid JSON and leaves it untouched", async () => {
    const configPath = join(dir, "mcp.json");
    await writeFile(configPath, "{ not json");

    await runInstall(["--target", "custom", "--output", configPath, "-y"]);

    expect(process.exitCode).toBe(1);
    expect(await readFile(configPath, "utf8")).toBe("{ not json");
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Cannot update config"),
    );
  });

  it("requires --output for the custom target in non-interactive mode", async () => {
    await runInstall(["--target", "custom", "-y"]);

    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      "Custom target requires --output <path>",
    );
  });

  it("rejects an unknown target and an unknown option without writing", async () => {
    await runInstall(["--target", "nowhere", "-y"]);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Invalid --target"),
    );

    process.exitCode = undefined;
    await runInstall(["--target", "cursor-user", "--nope"]);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith("Unknown option: --nope");
    await expect(stat(join(dir, ".cursor", "mcp.json"))).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it("prints help and touches no files", async () => {
    await runInstall(["--help"]);

    expect(process.exitCode).toBeUndefined();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("kaneo-mcp install"),
    );
    await expect(stat(join(dir, ".cursor", "mcp.json"))).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });
});
