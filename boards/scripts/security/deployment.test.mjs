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
  // TB-31 R-8: the API's peer is the image's nginx on the tb bridge gateway
  // and loopback; anything wider would let a container spoof X-Forwarded-For.
  assert.equal(
    app.environment.TRUSTED_PROXIES,
    "10.78.0.1/32,127.0.0.0/8,::1/128",
  );
  assert.equal(app.environment.DISABLE_REGISTRATION, "true");
  assert.equal(app.environment.DISABLE_GUEST_ACCESS, "true");
  // The tunnel firewall rule (wg-setup.sh) matches the app by address and bridge.
  assert.equal(app.networks.tb.ipv4_address, "10.78.0.2");
  assert.equal(
    config.networks.tb.driver_opts["com.docker.network.bridge.name"],
    "br-tboards",
  );

  // In the host's network a raw socket could read the memory proxy token off
  // wg0, so tls drops NET_RAW (OPS-19).
  const tls = config.services.tls;
  assert.equal(tls.network_mode, "host");
  assert.deepEqual(tls.cap_drop, ["NET_RAW"]);

  const backupPassword = config.services.backup.volumes.find(
    (volume) => volume.target === "/run/tb-secrets/postgres_password",
  );
  assert.ok(backupPassword, "backup mounts the database password");
  assert.equal(backupPassword.read_only, true);
});

test("install.sh normalizes the mode and owner of every optional secret file", () => {
  const install = readFileSync(
    path.join(root, "deploy/vps/install.sh"),
    "utf8",
  );
  const optional = install
    .match(/for optional in ([^;]+); do/)?.[1]
    .split(/\s+/)
    .filter(Boolean);
  assert.ok(optional, "install.sh has the optional-secrets loop");
  const readme = readFileSync(path.join(root, "deploy/vps/README.md"), "utf8");
  const secretsSection = readme.slice(
    readme.indexOf("## Secrets"),
    readme.indexOf("## Card memory route"),
  );
  const created = new Set(["postgres_password", "auth_secret", "settings_key"]);
  const documented = [...secretsSection.matchAll(/^\| `([a-z_]+)` \|/gm)]
    .map((match) => match[1])
    .filter((name) => !created.has(name));
  assert.ok(documented.length >= 7, `parsed ${documented.length} secrets`);
  for (const name of documented) {
    assert.ok(
      optional.includes(name),
      `${name} is not normalized by install.sh`,
    );
  }
});

test("render-tls.sh replaces every placeholder and rejects a leftover", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-render-tls-"));
  const script = path.join(root, "deploy/vps/render-tls.sh");
  try {
    const out = path.join(dir, "tls.conf");
    const rendered = spawnSync(
      "bash",
      [
        script,
        path.join(root, "deploy/vps/tls.conf.template"),
        out,
        "10.77.0.1:8443",
        "t-boards.test",
        "127.0.0.1:5180",
      ],
      { encoding: "utf8" },
    );
    assert.equal(rendered.status, 0, rendered.stderr);
    const conf = readFileSync(out, "utf8");
    assert.match(conf, /listen 10\.77\.0\.1:8443 ssl;/);
    assert.match(conf, /server_name t-boards\.test;/);
    assert.match(conf, /proxy_pass http:\/\/127\.0\.0\.1:5180;/);
    assert.doesNotMatch(conf, /\$\{TLS_[A-Z0-9_]+\}/);

    const template = path.join(dir, "stale.template");
    writeFileSync(
      template,
      ["listen $", "{TLS_LISTEN} ssl;\n# $", "{TLS_STALE}\n"].join(""),
    );
    const stale = spawnSync(
      "bash",
      [script, template, path.join(dir, "stale.conf"), "a", "b", "c"],
      { encoding: "utf8" },
    );
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /TLS_STALE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
