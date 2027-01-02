import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kaneo-mcp-install-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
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
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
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
    const parsed = JSON.parse(
      await readFile(join(dir, ".cursor", "mcp.json"), "utf8"),
    );
    expect(parsed.mcpServers.kaneo.env).toBeUndefined();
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

  it("rejects an unknown target and an unknown option", async () => {
    await runInstall(["--target", "nowhere", "-y"]);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Invalid --target"),
    );

    process.exitCode = undefined;
    await runInstall(["--target", "cursor-user", "--nope"]);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith("Unknown option: --nope");
  });

  it("prints help and touches no files", async () => {
    await runInstall(["--help"]);

    expect(process.exitCode).toBeUndefined();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("kaneo-mcp install"),
    );
  });
});
