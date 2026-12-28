import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const entrypoint = readFileSync(
  path.join(root, "deploy/kaneo-entrypoint.sh"),
  "utf8",
);
const encoder = entrypoint.slice(
  entrypoint.indexOf("urlencode()"),
  entrypoint.indexOf('api_pid=""'),
);
for (const value of [
  "-password",
  "--require=bad",
  "-p",
  "space &/#%!'",
  "äöü",
]) {
  test(`database credentials preserve ${JSON.stringify(value)}`, () => {
    const result = spawnSync(
      "sh",
      ["-c", `${encoder}\nurlencode "$1"`, "test", value],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(decodeURIComponent(result.stdout), value);
  });
}

test("VPS Compose keeps the database private and passes secrets by file only", () => {
  const vps = path.join(root, "deploy/vps");
  const result = spawnSync(
    "docker",
    [
      "compose",
      "--project-directory",
      vps,
      "-f",
      path.join(vps, "compose.yml"),
      "config",
      "--format",
      "json",
    ],
    {
      encoding: "utf8",
      env: {
        PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
        HOME: process.env.HOME,
        TB_IMAGE: "t-boards:test",
        TB_DOMAIN: "t-boards.test",
        TB_LE_VOLUME: "tb-test-le",
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.equal(config.services.postgres.ports, undefined);

  const app = config.services.app;
  assert.ok(
    app.ports.every((port) => port.host_ip === "127.0.0.1"),
    JSON.stringify(app.ports),
  );
  const secrets = app.volumes.find(
    (volume) => volume.target === "/run/tb-secrets",
  );
  assert.ok(secrets, "app mounts /run/tb-secrets");
  assert.equal(secrets.read_only, true);
  const fileEnv = Object.entries(app.environment).filter(([name]) =>
    name.endsWith("_FILE"),
  );
  assert.ok(fileEnv.length > 0);
  for (const [name, value] of fileEnv) {
    assert.match(value, /^\/run\/tb-secrets\//, name);
  }
  for (const name of ["POSTGRES_PASSWORD", "AUTH_SECRET"]) {
    assert.equal(app.environment[name], undefined, name);
  }
});

test("minimal Compose configuration uses matching DB defaults without a published DB port", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "kaneo-compose-test-"));
  try {
    writeFileSync(
      path.join(dir, "compose.yml"),
      readFileSync(path.join(root, "compose.yml")),
    );
    writeFileSync(
      path.join(dir, ".env"),
      "KANEO_CLIENT_URL=http://localhost:5173\nPOSTGRES_PASSWORD=test-password\nAUTH_SECRET=test-secret-at-least-thirty-two-characters\n",
    );
    const result = spawnSync(
      "docker",
      [
        "compose",
        "--env-file",
        path.join(dir, ".env"),
        "-f",
        path.join(dir, "compose.yml"),
        "config",
        "--format",
        "json",
      ],
      {
        encoding: "utf8",
        env: {
          PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
          HOME: process.env.HOME,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(result.stdout);
    assert.equal(config.services.postgres.environment.POSTGRES_USER, "kaneo");
    assert.equal(config.services.postgres.environment.POSTGRES_DB, "kaneo");
    assert.equal(config.services.postgres.ports, undefined);
    assert.match(config.services.postgres.healthcheck.test[1], /POSTGRES_USER/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
