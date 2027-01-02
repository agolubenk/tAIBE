import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { listCorpus } from "../../deploy/vps/mac/ssr-sync.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const gitRun = (cwd, ...args) =>
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  });
const shellFunction = (file, name) => {
  const text = readFileSync(path.join(root, "deploy/vps", file), "utf8");
  const start = text.indexOf(`${name}() {`);
  assert.ok(start >= 0, `${file} has no ${name}()`);
  const end = text.indexOf("\n}\n", start);
  assert.ok(end > start, `${file}: ${name}() has no end`);
  return text.slice(start, end + 3);
};
const serviceBlock = (text, name) => {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start < 0) return "";
  const end = lines.findIndex(
    (line, index) => index > start && /^ {2}\S/.test(line),
  );
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
};
const envWrite = readFileSync(
  path.join(root, "deploy/vps/env-write.sh"),
  "utf8",
);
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
        ...process.env,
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
  for (const name of optional) {
    assert.ok(
      documented.includes(name),
      `install.sh normalizes ${name} but the README does not list it`,
    );
  }
  // A new file mount in compose.yml without a README row and an install.sh
  // normalization leaves the app (uid 1001) unable to read that secret.
  const compose = readFileSync(
    path.join(root, "deploy/vps/compose.yml"),
    "utf8",
  );
  const mounted = new Set(
    [...compose.matchAll(/\/run\/tb-secrets\/([a-z_]+)/g)].map(
      (match) => match[1],
    ),
  );
  assert.ok(mounted.size >= 10, `parsed ${mounted.size} compose secret files`);
  for (const name of mounted) {
    assert.ok(
      created.has(name) || documented.includes(name),
      `${name} is mounted from /run/tb-secrets but the README does not list it`,
    );
    assert.ok(
      created.has(name) || optional.includes(name),
      `${name} is mounted from /run/tb-secrets but install.sh does not normalize it`,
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
    const staleOut = path.join(dir, "stale.conf");
    writeFileSync(staleOut, "# previous\n");
    const stale = spawnSync(
      "bash",
      [script, template, staleOut, "a", "b", "c"],
      { encoding: "utf8" },
    );
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /TLS_STALE/);
    // The running nginx reloads tls.conf: a failed render must not replace it
    // with a broken one, nor leave its temporary file behind.
    assert.equal(readFileSync(staleOut, "utf8"), "# previous\n");
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.startsWith("stale.conf")),
      ["stale.conf"],
    );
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
        env: process.env,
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

test("install.sh keeps every VPS compose variable across an update", () => {
  const install = readFileSync(
    path.join(root, "deploy/vps/install.sh"),
    "utf8",
  );
  const compose = readFileSync(
    path.join(root, "deploy/vps/compose.yml"),
    "utf8",
  );
  const pattern = install.match(/kept="\$\(grep -E '([^']+)'/)?.[1];
  assert.ok(pattern, "install.sh has the .env.prev keep filter");
  const keep = new RegExp(pattern);
  const body = compose
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
  const names = [
    ...new Set(
      [
        ...body.matchAll(
          /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:[:?+-][^}]*)?\}|([A-Za-z_][A-Za-z0-9_]*))/g,
        ),
      ].map((match) => match[1] ?? match[2]),
    ),
  ];
  assert.ok(names.length >= 20, `parsed ${names.length} compose variables`);
  for (const name of names) {
    assert.match(
      name,
      /^[A-Z][A-Z0-9_]*$/,
      `compose variable ${name} cannot be kept by the uppercase keep filter`,
    );
  }
  // write_files writes these itself; parse the list so drift fails loudly.
  const written = new Set(
    [...install.matchAll(/echo "([A-Z][A-Z0-9_]*)=/g)].map((match) => match[1]),
  );
  for (const name of ["TB_IMAGE", "TB_DOMAIN", "TB_LE_VOLUME"]) {
    assert.ok(written.has(name), `write_files no longer writes ${name}`);
  }
  for (const name of names.filter((name) => !written.has(name))) {
    assert.ok(
      keep.test(`${name}=value`),
      `${name} is dropped from .env when install.sh rewrites it`,
    );
  }
});

// Runs the real write_files of install.sh against a temporary root.
function writeFilesStand(prefix) {
  const vps = path.join(root, "deploy/vps");
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const here = path.join(dir, "bundle");
  const target = path.join(dir, "root");
  mkdirSync(here);
  mkdirSync(target);
  for (const name of [
    "compose.yml",
    "backup.sh",
    "db-roles.sql",
    "backup-key.sh",
    "wg-setup.sh",
    "wg-issue.sh",
    "wg-psk.sh",
    "mirror-setup.sh",
    "mem-stats.sh",
    "offsite-encrypt.sh",
    "offsite-setup.sh",
    "render-tls.sh",
    "tls.conf.template",
    "env-write.sh",
  ]) {
    cpSync(path.join(vps, name), path.join(here, name));
  }
  const install = readFileSync(path.join(vps, "install.sh"), "utf8");
  const functions = `${envWrite}\n${install.slice(
    install.indexOf("log() {"),
    install.indexOf("# The app's fixed address"),
  )}`;
  const run = (tag, before = "") =>
    spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
ROOT="$1"; here="$2"; TB_TAG="$3"
DOMAIN=t-boards.test; WG_ADDR=10.77.0.1; TLS_PORT=8443; LE_VOLUME=tb-test-le
${functions}
# CI is not root: the owner flags would fail, the files and modes stay real.
install() {
  local args=()
  while [ $# -gt 0 ]; do
    case "$1" in -o | -g) shift 2 ;; *) args+=("$1"); shift ;; esac
  done
  command install "\${args[@]}"
}
${before}
write_files`,
        "test",
        target,
        here,
        tag,
      ],
      { encoding: "utf8" },
    );
  return {
    run,
    read: (name) => readFileSync(path.join(target, name), "utf8"),
    write: (name, text) => writeFileSync(path.join(target, name), text),
    remove: (name) => rmSync(path.join(target, name)),
    mode: (name) => statSync(path.join(target, name)).mode & 0o777,
    envFiles: () =>
      readdirSync(target).filter((name) => name.startsWith(".env")),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("install.sh keeps the previous release .env across a rerun of the same tag", () => {
  const stand = writeFilesStand("tb-env-prev-");
  try {
    stand.write(
      ".env",
      "TB_IMAGE=t-boards:OLD\nTB_DOMAIN=t-boards.test\nTB_LE_VOLUME=tb-test-le\nNOTION_MIRROR_WORKSPACE_ID=ws-owner\n",
    );
    for (let attempt = 1; attempt <= 2; attempt++) {
      const result = stand.run("NEW");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        stand.read(".env.prev").split("\n")[0],
        "TB_IMAGE=t-boards:OLD",
      );
    }
    assert.match(stand.read(".env"), /^TB_IMAGE=t-boards:NEW$/m);
    assert.match(stand.read(".env"), /^NOTION_MIRROR_WORKSPACE_ID=ws-owner$/m);
  } finally {
    stand.cleanup();
  }
});

test("install.sh keeps .env.prev on the last release whose install finished (OPS-163)", () => {
  const stand = writeFilesStand("tb-env-release-ok-");
  try {
    const env = (tag) =>
      stand.write(
        ".env",
        `TB_IMAGE=t-boards:${tag}\nNOTION_MIRROR_WORKSPACE_ID=ws-owner\n`,
      );
    const mark = (tag) => stand.write(".release-ok", `${tag}\n`);
    const deploy = (tag) => {
      const result = stand.run(tag);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const target = () => stand.read(".env.prev").split("\n")[0];

    // OLD finished, BAD did not: FIX must still roll back to OLD.
    env("OLD");
    mark("OLD");
    deploy("BAD");
    assert.equal(target(), "TB_IMAGE=t-boards:OLD");
    deploy("FIX");
    assert.equal(target(), "TB_IMAGE=t-boards:OLD");
    assert.match(stand.read(".env"), /^TB_IMAGE=t-boards:FIX$/m);
    assert.match(stand.read(".env"), /^NOTION_MIRROR_WORKSPACE_ID=ws-owner$/m);

    // A second install of a finished release is not its own rollback target.
    mark("FIX");
    deploy("FIX");
    assert.equal(target(), "TB_IMAGE=t-boards:OLD");

    // The next release rolls back to the finished one.
    deploy("NEXT");
    assert.equal(target(), "TB_IMAGE=t-boards:FIX");

    // A stand without the mark keeps the old behaviour and says so.
    stand.remove(".release-ok");
    env("LEGACY");
    assert.match(deploy("NEW"), /отметки успешного релиза нет/);
    assert.equal(target(), "TB_IMAGE=t-boards:LEGACY");
  } finally {
    stand.cleanup();
  }
});

test("install.sh takes the owner settings from .env.prev when .env is broken (OPS-162)", () => {
  const stand = writeFilesStand("tb-env-broken-");
  try {
    const prev = "TB_IMAGE=t-boards:OLD\nNOTION_MIRROR_WORKSPACE_ID=ws-owner\n";
    stand.write(".env.prev", prev);
    for (const broken of ["", "TB_DOMAIN=t-boards.test\n", null]) {
      if (broken === null) stand.remove(".env");
      else stand.write(".env", broken);
      const result = stand.run("NEW");
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /\.env\.prev/);
      assert.match(stand.read(".env"), /^TB_IMAGE=t-boards:NEW$/m);
      assert.match(
        stand.read(".env"),
        /^NOTION_MIRROR_WORKSPACE_ID=ws-owner$/m,
      );
      assert.equal(stand.read(".env.prev"), prev);
      assert.equal(stand.mode(".env"), 0o600);
      assert.deepEqual(stand.envFiles().sort(), [".env", ".env.prev"]);
    }
  } finally {
    stand.cleanup();
  }
});

test("install.sh leaves .env alone when the new one cannot be written whole (OPS-162)", () => {
  const stand = writeFilesStand("tb-env-full-disk-");
  try {
    // The settings alone fit the limit below, the whole file does not. The last
    // two are kept ones: the write used to end on a grep that succeeds, so an
    // echo that failed before it went unnoticed.
    const last =
      "CLAUDE_MEM_WORKER_HOST=10.77.0.2\nCLAUDE_MEM_WORKER_PORT=37702\n";
    const name = "NOTION_MIRROR_WORKSPACE_ID=";
    const long = "x".repeat(8192 - 8 - name.length - last.length);
    const env = `TB_IMAGE=t-boards:OLD\n${name}${long}\n${last}`;
    stand.write(".env", env);
    // A file size limit of 8 KiB stands in for a full disk. It starts after the
    // copy to .env.prev, the last write before the new .env.
    const result = stand.run(
      "NEW",
      `trap '' XFSZ
cp() { command cp "$@"; ulimit -S -f 8; }`,
    );
    assert.equal(stand.read(".env"), env);
    assert.notEqual(result.status, 0);
    assert.deepEqual(stand.envFiles().sort(), [".env", ".env.prev"]);
  } finally {
    stand.cleanup();
  }
});

test("bundle.sh ships every VPS file install.sh copies or runs", () => {
  const bundle = readFileSync(path.join(root, "deploy/vps/bundle.sh"), "utf8");
  const install = readFileSync(
    path.join(root, "deploy/vps/install.sh"),
    "utf8",
  );
  const shipped = new Set(
    [...bundle.matchAll(/\$vps\/([A-Za-z0-9._/-]+)/g)].map((match) => match[1]),
  );
  assert.ok(shipped.size >= 10, `parsed ${shipped.size} shipped files`);
  const needed = [
    ...new Set(
      [...install.matchAll(/\$here["']?\/["']?([A-Za-z0-9._*/-]+)/g)].map(
        (match) => match[1],
      ),
    ),
  ];
  assert.ok(needed.length >= 10, `parsed ${needed.length} install entries`);
  for (const name of ["compose.yml", "render-tls.sh", "tls.conf.template"]) {
    assert.ok(
      needed.includes(name),
      `install.sh reference to ${name} not parsed`,
    );
  }
  // VERSION and image.tar.gz are written by bundle.sh itself; instances/ is
  // copied by its own cp line, not under $vps.
  for (const name of needed) {
    if (name === "VERSION" || name === "image.tar.gz") continue;
    if (name === "instances" || name.startsWith("instances/")) continue;
    assert.ok(shipped.has(name), `bundle.sh does not ship ${name}`);
  }
  assert.match(
    bundle,
    /cp\s+"?\$app"?\/\.\.\/instances\/\*\.json/,
    "bundle.sh copies the instances registry",
  );
});

test("check-dockerfile-deps.mjs catches a missing transitive workspace package", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-dockerfile-deps-"));
  const script = path.join(root, "deploy/check-dockerfile-deps.mjs");
  const manifest = (name, dependencies = {}) =>
    JSON.stringify({ name, dependencies });
  const write = (rel, body) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  };
  const dockerfile = path.join(dir, "Dockerfile");
  const run = () =>
    spawnSync("node", [script, dir, dockerfile], { encoding: "utf8" });
  try {
    write(
      "apps/web/package.json",
      manifest("web", { "@kaneo/a": "workspace:*" }),
    );
    write(
      "packages/a/package.json",
      manifest("@kaneo/a", { "@kaneo/b": "workspace:*" }),
    );
    write("packages/b/package.json", manifest("@kaneo/b"));

    writeFileSync(
      dockerfile,
      [
        "FROM node:24 AS builder",
        "COPY apps/web ./apps/web",
        "COPY packages/a ./packages/a",
        "FROM node:24 AS other",
        "COPY --from=builder /app /app",
        "",
      ].join("\n"),
    );
    const missing = run();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /packages\/b/);

    writeFileSync(
      dockerfile,
      [
        "FROM node:24 AS builder",
        "COPY apps/web ./apps/web",
        "COPY packages/a ./packages/a",
        "COPY packages/b ./packages/b",
        "",
      ].join("\n"),
    );
    const ok = run();
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /ok, 1 app stage/);

    writeFileSync(dockerfile, "FROM node:24\nCOPY package.json ./\n");
    const none = run();
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no stage copies/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("check-dist-esm.mjs accepts a loadable entry and rejects an extensionless import", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-dist-esm-"));
  const script = path.join(root, "deploy/check-dist-esm.mjs");
  const write = (rel, body) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  };
  try {
    write(
      "ok/package.json",
      JSON.stringify({
        name: "ok",
        type: "module",
        exports: "./dist/index.js",
      }),
    );
    write("ok/dist/index.js", "export const value = 1;\n");
    const good = spawnSync("node", [script, dir], { encoding: "utf8" });
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /ok, 1 files/);

    write(
      "bad/package.json",
      JSON.stringify({
        name: "bad",
        type: "module",
        exports: "./dist/index.js",
      }),
    );
    write("bad/dist/index.js", 'import { x } from "./other";\nexport { x };\n');
    write("bad/dist/other.js", "export const x = 1;\n");
    const bad = spawnSync("node", [script, dir], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /bad\/dist\/index\.js: "\.\/other" names no file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compose runs migrations as the schema owner and starts the app without DDL", () => {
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

  // TB-150: the bootstrap superuser stays for db-roles.sql and backup only.
  assert.equal(config.services.postgres.environment.POSTGRES_USER, "t_boards");

  const migrate = config.services.migrate;
  assert.equal(migrate.environment.POSTGRES_USER, "t_boards_owner");
  assert.equal(
    migrate.environment.POSTGRES_PASSWORD_FILE,
    "/run/tb-secrets/postgres_owner_password",
  );
  assert.match(
    migrate.command.join(" "),
    /\/apps\/api\/dist\/migrate-database\.js$/,
  );
  assert.equal(migrate.restart, "no");

  const app = config.services.app;
  assert.equal(app.environment.POSTGRES_USER, "t_boards_app");
  assert.equal(app.environment.SKIP_DB_MIGRATIONS, "true");
  assert.equal(
    app.environment.POSTGRES_PASSWORD_FILE,
    "/run/tb-secrets/postgres_app_password",
  );
  assert.equal(
    app.depends_on.migrate.condition,
    "service_completed_successfully",
  );
  for (const value of Object.values(app.environment)) {
    assert.doesNotMatch(
      String(value),
      /postgres_(owner_)?password/,
      "the app must never receive the bootstrap or owner password file",
    );
  }
});

test("install.sh keeps the bootstrap and DDL passwords out of the app's reach (TB-150)", () => {
  const vps = path.join(root, "deploy/vps");
  const install = readFileSync(path.join(vps, "install.sh"), "utf8");
  const owner = shellFunction("install.sh", "db_secret_owner");
  const result = spawnSync(
    "bash",
    [
      "-c",
      `set -euo pipefail
${owner}
for n in postgres_password postgres_owner_password postgres_app_password; do echo "$n=$(db_secret_owner "$n")"; done`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const owners = Object.fromEntries(
    result.stdout
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  // The app mounts the whole secrets directory and runs as 1001:1001
  // (Dockerfile.kaneo): its group may open only the app role's password, or a
  // SQL injection could log in as the bootstrap superuser or the DDL owner.
  assert.equal(owners.postgres_password, "70:70");
  assert.equal(owners.postgres_owner_password, "70:1000");
  assert.equal(owners.postgres_app_password, "70:1001");
  assert.match(install, /chown "\$\(db_secret_owner "\$name"\)"/);
  assert.match(install, /chown "\$\(db_secret_owner "\$optional"\)"/);
  const refused = spawnSync(
    "bash",
    [
      "-c",
      `set -euo pipefail
${owner}
db_secret_owner postgres_future_password`,
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(
    refused.status,
    0,
    "an unknown postgres_* secret must stop install.sh, not get the app's group",
  );
  assert.match(refused.stderr, /postgres_future_password/);

  const composeText = readFileSync(path.join(vps, "compose.yml"), "utf8");
  const config = spawnSync(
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
        ...process.env,
        TB_IMAGE: "t-boards:test",
        TB_DOMAIN: "t-boards.test",
        TB_LE_VOLUME: "tb-test-le",
      },
    },
  );
  let migrateUser;
  let appUser;
  if (config.error) {
    // No Docker CLI on this machine: read the services straight from the file.
    const userOf = (name) =>
      serviceBlock(composeText, name).match(
        /^\s{4}user:\s*"?([^\s"]+)"?\s*$/m,
      )?.[1];
    migrateUser = userOf("migrate");
    appUser = userOf("app");
  } else {
    assert.equal(config.status, 0, config.stderr);
    const services = JSON.parse(config.stdout).services;
    migrateUser = services.migrate.user;
    appUser = services.app.user;
  }
  assert.equal(migrateUser, "1001:1000");
  assert.equal(appUser, undefined, "the app keeps the image user 1001");
  assert.equal(
    owners.postgres_owner_password.split(":")[1],
    migrateUser.split(":")[1],
    "the migrate group must match the owner password's group",
  );
  assert.notEqual(
    owners.postgres_password.split(":")[1],
    "1001",
    "the app group must not open the bootstrap password",
  );
});

test("install.sh applies roles and a pg_hba subnet that matches compose before the app starts", () => {
  const vps = path.join(root, "deploy/vps");
  const install = readFileSync(path.join(vps, "install.sh"), "utf8");
  const compose = readFileSync(path.join(vps, "compose.yml"), "utf8");

  const subnet = compose.match(
    /^\s*(?:-\s*)?subnet:\s*(\d+\.\d+\.\d+\.\d+\/\d+)\s*$/m,
  )?.[1];
  assert.ok(subnet, "compose.yml has a network subnet");
  const hbaSubnet = install.match(
    /line="host t_boards \$role ([0-9./]+) scram-sha-256"/,
  )?.[1];
  assert.equal(
    hbaSubnet,
    subnet,
    "pg_hba lines of the migrator and app must cover the compose subnet",
  );

  const start = install.slice(
    install.indexOf("start_and_wait()"),
    install.indexOf("\n}\n", install.indexOf("start_and_wait()")),
  );
  const order = [
    "ensure_pg_hba",
    "ensure_db_roles",
    "up -d --remove-orphans",
  ].map((step) => start.indexOf(step));
  assert.ok(
    order.every((index) => index >= 0),
    "start_and_wait steps parsed",
  );
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
    "roles and pg_hba must be applied before the stack starts",
  );

  const roles = readFileSync(path.join(vps, "db-roles.sql"), "utf8");
  for (const role of ["t_boards_owner", "t_boards_app"]) {
    assert.match(
      roles,
      new RegExp(
        `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE`,
      ),
    );
  }
  assert.match(roles, /REVOKE CREATE ON SCHEMA public FROM t_boards_app/);
  assert.match(
    roles,
    /ALTER DEFAULT PRIVILEGES FOR ROLE t_boards_owner IN SCHEMA public\s+GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO t_boards_app/,
  );
  assert.match(
    roles,
    /GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO t_boards_app/,
  );
  assert.doesNotMatch(
    roles,
    /GRANT[^;]*\b(CREATE|TRUNCATE)\b[^;]*TO t_boards_app/i,
    "the app role must keep no DDL",
  );
  assert.doesNotMatch(
    roles,
    /GRANT\s+ALL[^;]*TO t_boards_app/i,
    "the app role must keep no DDL",
  );
});

test("every deploy script is executable, as its Usage line invokes it", () => {
  const shells = (folder) =>
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) return shells(full);
      return entry.name.endsWith(".sh") ? [full] : [];
    });
  const scripts = shells(path.join(root, "deploy"));
  assert.ok(scripts.length >= 19, `found ${scripts.length} deploy scripts`);
  for (const script of scripts) {
    assert.notEqual(
      statSync(script).mode & 0o111,
      0,
      `${path.relative(root, script)} is not executable: selftest.sh, wg-selftest.sh and bundle.sh are run by path`,
    );
  }
});

test("the README Files table names every script the kit ships", () => {
  const deploy = path.join(root, "deploy");
  const vps = path.join(deploy, "vps");
  const readme = readFileSync(path.join(vps, "README.md"), "utf8");
  const files = readme.slice(
    readme.indexOf("## Files"),
    readme.indexOf("## Secrets"),
  );
  const listed = new Set(
    [...files.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1]),
  );
  assert.ok(listed.size >= 30, `parsed ${listed.size} listed files`);
  const shipped = (folder) =>
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) return shipped(full);
      return /\.(?:sh|mjs)$/.test(entry.name) ? [full] : [];
    });
  const names = shipped(deploy).map((file) => path.relative(vps, file));
  assert.ok(names.includes("../check-dist-esm.mjs"), "kit paths resolved");
  for (const name of names) {
    assert.ok(
      listed.has(name),
      `${name} runs on the VPS or the Mac but the README Files table does not name it`,
    );
  }
});

test("wg-setup.sh applies the rules before it syncs the live WireGuard peers", () => {
  const text = readFileSync(path.join(root, "deploy/vps/wg-setup.sh"), "utf8");
  // The branch that brings an active tunnel to the written config.
  const start = text.indexOf('systemctl enable "wg-quick@$WG_IF"');
  assert.ok(start > 0, "wg-setup.sh no longer enables wg-quick");
  const live = text.slice(start);
  const sync = live.indexOf('wg syncconf "$WG_IF"');
  const rules = live.indexOf('"$RULES" up "$WG_IF"');
  assert.ok(sync > 0, "wg-setup.sh no longer calls wg syncconf");
  assert.ok(
    rules > 0 && rules < sync,
    "wg-setup.sh brings the peer up before it applies the rules: a full-profile device stays unrestricted between the two calls (OPS-159)",
  );
});

test("WireGuard profiles take the mode from its route, so the full alias is restricted too", () => {
  const vps = path.join(root, "deploy/vps");
  for (const file of ["wg-setup.sh", "wg-issue.sh"]) {
    const text = readFileSync(path.join(vps, file), "utf8");
    // internal|split -> split, internet|full -> full: the alias must not be a
    // second, unprotected full-tunnel profile (OPS-85).
    assert.match(text, /internal \| split\) route=split/, file);
    assert.match(text, /internet \| full\) route=full/, file);
    assert.doesNotMatch(
      text,
      /"\$mode"\s*=\s*internet/,
      `${file} keys the restriction on one mode name: the full alias bypasses it`,
    );
    // `route` holds the mode; reading the routing table into it turns every
    // full profile into a split one.
    assert.doesNotMatch(
      text,
      /^\s*route="\$\(ip /m,
      `${file} overwrites the profile mode in $route with the routing table`,
    );
  }
});

test("backup.sh keeps the newest five pre-update dumps, drops old .part files and rolling dumps past their days (OPS-161)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-backup-prune-"));
  try {
    const now = Date.now();
    const ago = (hours) => new Date(now - hours * 3600 * 1000);
    const plant = (name, hours) => {
      const file = path.join(dir, name);
      writeFileSync(file, "PGDMP");
      utimesSync(file, ago(hours), ago(hours));
    };
    const pre = (n) => `pre-abc123-2026122${n}-00000${n}.dump`;
    // Seven pre-update dumps: pre(1) the oldest, pre(7) the newest by mtime.
    for (let n = 1; n <= 7; n++) plant(pre(n), 8 - n);
    plant("t-boards-20261225T000000Z.dump", 120); // past keep_days: gone
    plant("t-boards-20261230T000000Z.dump", 0); // fresh: stays
    plant("t-boards-20261229T000000Z.dump.part", 48); // interrupted a day ago: gone
    plant("t-boards-20261230T010000Z.dump.part", 0); // being written: stays
    plant("latest.dump", 0);

    const prune = shellFunction("backup.sh", "prune_backups");
    const result = spawnSync(
      "sh",
      ["-c", `${prune}\nprune_backups "$1"`, "prune", dir],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(dir).sort(), [
      "latest.dump",
      ...[3, 4, 5, 6, 7].map(pre),
      "t-boards-20261230T000000Z.dump",
      "t-boards-20261230T010000Z.dump.part",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("offsite-encrypt.sh publishes the age-encrypted dump atomically with its sha256 and prunes old days (OPS-173)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-offsite-encrypt-"));
  try {
    const bin = path.join(dir, "bin");
    const out = path.join(dir, "offsite");
    const src = path.join(dir, "latest.dump");
    const recipient = path.join(dir, "recipient");
    mkdirSync(bin);
    mkdirSync(out);
    writeFileSync(src, "PGDMP-test-dump");
    writeFileSync(recipient, "age1testrecipient\n");
    // age: -e -r KEY -o OUT IN — copies the input, so the published sha256 is checkable.
    const age = path.join(bin, "age");
    writeFileSync(
      age,
      '#!/bin/sh\nout=""; in=""; while [ $# -gt 0 ]; do case "$1" in -r) shift 2;; -o) out="$2"; shift 2;; --encrypt|-e) shift;; *) in="$1"; shift;; esac; done\ncp "$in" "$out"\n',
    );
    chmodSync(age, 0o755);
    const old = path.join(out, "t-boards-20200101T000000Z.dump.age");
    writeFileSync(old, "old");
    const oldSha = `${old}.sha256`;
    writeFileSync(oldSha, "old\n");
    const ago = new Date(Date.now() - 5 * 86400 * 1000);
    utimesSync(old, ago, ago);
    utimesSync(oldSha, ago, ago);

    const result = spawnSync(
      "sh",
      [path.join(root, "deploy/vps/offsite-encrypt.sh")],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TB_OFFSITE_SRC: src,
          TB_OFFSITE_DIR: out,
          TB_OFFSITE_RECIPIENT_FILE: recipient,
          TB_OFFSITE_GROUP: "tb-offsite-not-here",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);

    const files = readdirSync(out);
    assert.ok(!files.some((name) => name.includes(".part")), files.join(" "));
    assert.ok(
      !files.includes("t-boards-20200101T000000Z.dump.age"),
      "old day pruned",
    );
    assert.ok(
      !files.includes("t-boards-20200101T000000Z.dump.age.sha256"),
      "old sha pruned",
    );
    const dated = files.filter((name) =>
      /^t-boards-\d{8}T\d{4}Z\.dump\.age$/.test(name),
    );
    assert.equal(dated.length, 1, files.join(" "));
    const digest = createHash("sha256")
      .update(readFileSync(path.join(out, dated[0])))
      .digest("hex");
    for (const name of [dated[0], "latest.dump.age"]) {
      assert.equal(
        readFileSync(path.join(out, name), "utf8"),
        "PGDMP-test-dump",
      );
      assert.equal(
        readFileSync(path.join(out, `${name}.sha256`), "utf8"),
        `${digest}  ${name}\n`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pull-backup.sh checks the sha256, decrypts the dump, and shows a failure to the owner (OPS-173)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-offsite-pull-"));
  try {
    const bin = path.join(dir, "bin");
    const remote = path.join(dir, "remote");
    const home = path.join(dir, "home");
    const out = path.join(dir, "out");
    const alert = path.join(dir, "alert.log");
    for (const folder of [
      bin,
      remote,
      path.join(home, ".t-boards-backup"),
      out,
    ]) {
      mkdirSync(folder, { recursive: true });
    }
    writeFileSync(path.join(home, ".t-boards-backup/id_ed25519"), "key");
    writeFileSync(
      path.join(home, ".t-boards-backup/age.key"),
      "AGE-SECRET-KEY-test",
    );
    writeFileSync(path.join(remote, "plain"), "PGDMP-test-dump");
    const put = (cipher) => {
      writeFileSync(path.join(remote, "latest.dump.age"), cipher);
      const digest = createHash("sha256").update(cipher).digest("hex");
      writeFileSync(
        path.join(remote, "latest.dump.age.sha256"),
        `${digest}  latest.dump.age\n`,
      );
    };
    put("ciphertext-v1");
    // rsync: user@host:file → REMOTE_DIR/file; age --decrypt: the plain dump.
    writeFileSync(
      path.join(bin, "rsync"),
      '#!/bin/sh\nsrc=""; dest=""; for a in "$@"; do case "$a" in *:*) src="$REMOTE_DIR/$(printf \'%s\' "$a" | sed \'s/^[^:]*://\')";; *) dest="$a";; esac; done\ncp "$src" "$dest"\n',
    );
    writeFileSync(
      path.join(bin, "age"),
      '#!/bin/sh\nout=""; while [ $# -gt 0 ]; do case "$1" in -i) shift 2;; -o) out="$2"; shift 2;; *) shift;; esac; done\ncp "$REMOTE_DIR/plain" "$out"\n',
    );
    writeFileSync(
      path.join(bin, "osascript"),
      '#!/bin/sh\necho "$*" >>"$ALERT_LOG"\ncat >>"$ALERT_LOG"\n',
    );
    for (const name of ["rsync", "age", "osascript"])
      chmodSync(path.join(bin, name), 0o755);

    const run = () =>
      spawnSync("sh", [path.join(root, "deploy/vps/mac/pull-backup.sh")], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          TB_BACKUP_DIR: out,
          TB_OFFSITE_HOST: "boards.test",
          REMOTE_DIR: remote,
          ALERT_LOG: alert,
        },
      });

    const ok = run();
    assert.equal(ok.status, 0, ok.stderr);
    const dumps = () =>
      readdirSync(out).filter((n) => /^t-boards-.*\.dump$/.test(n));
    assert.equal(dumps().length, 1, dumps().join(" "));
    assert.equal(
      readFileSync(path.join(out, dumps()[0]), "utf8"),
      "PGDMP-test-dump",
    );
    assert.ok(!existsSync(alert), "no alert on success");

    const again = run();
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /unchanged/);
    assert.equal(dumps().length, 1, "unchanged sha256 does not pull again");

    put("ciphertext-tampered-but-sha-matches");
    writeFileSync(
      path.join(remote, "latest.dump.age.sha256"),
      `${"0".repeat(64)}  latest.dump.age\n`,
    );
    const bad = run();
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /sha256/);
    assert.match(
      readFileSync(alert, "utf8"),
      /display notification/,
      "owner sees the failure",
    );
    assert.equal(dumps().length, 1);

    // Уведомление не показалось — метка не ставится, следующий сбой повторит попытку.
    // The stub fails explicitly: removing it would fall through to the real
    // osascript on a Mac and the notification would succeed.
    rmSync(path.join(out, ".notified"), { force: true });
    writeFileSync(path.join(bin, "osascript"), "#!/bin/sh\nexit 1\n");
    chmodSync(path.join(bin, "osascript"), 0o755);
    const noNotify = run();
    assert.notEqual(noNotify.status, 0);
    assert.ok(
      !existsSync(path.join(out, ".notified")),
      "no debounce marker when the notification failed",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wg-issue.sh drops a revoked device address from WG_MAC_SSH_FROM (OPS-161)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-wg-ssh-"));
  const env = path.join(dir, ".env");
  try {
    const drop = shellFunction("wg-issue.sh", "drop_ssh_from");
    const run = (ip) =>
      spawnSync(
        "bash",
        [
          "-c",
          `set -u\nTB_ENV="$1"\n${envWrite}\n${drop}\ndrop_ssh_from "$2"`,
          "t",
          env,
          ip,
        ],
        { encoding: "utf8" },
      );
    writeFileSync(
      env,
      "CLAUDE_MEM_WORKER_HOST=10.77.0.2\nWG_MAC_SSH_FROM=10.77.0.3 10.77.0.4 # phone\nOTHER=1\n",
    );

    const dropped = run("10.77.0.4");
    assert.equal(dropped.status, 0, dropped.stderr);
    assert.equal(
      readFileSync(env, "utf8"),
      "CLAUDE_MEM_WORKER_HOST=10.77.0.2\nWG_MAC_SSH_FROM=10.77.0.3 # phone\nOTHER=1\n",
    );

    // An address that is not in the list leaves the file alone.
    const absent = run("10.77.0.5");
    assert.notEqual(absent.status, 0);
    assert.match(
      readFileSync(env, "utf8"),
      /^WG_MAC_SSH_FROM=10\.77\.0\.3 # phone$/m,
    );

    // The last address leaves the line empty, not a stale admission.
    const last = run("10.77.0.3");
    assert.equal(last.status, 0, last.stderr);
    assert.match(readFileSync(env, "utf8"), /^WG_MAC_SSH_FROM= # phone$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wg-issue.sh leaves .env alone when the new one cannot be written (OPS-164)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-wg-ssh-full-"));
  try {
    const env = path.join(dir, ".env");
    const text = `KEEP=${"x".repeat(16384)}\nWG_MAC_SSH_FROM=10.77.0.4\n`;
    writeFileSync(env, text, { mode: 0o600 });
    const drop = shellFunction("wg-issue.sh", "drop_ssh_from");
    // A file size limit stands in for a full disk; the call sits in a condition,
    // as in the script, where set -e does not stop a failed write.
    const run = (limit) =>
      spawnSync(
        "bash",
        [
          "-c",
          `set -euo pipefail\nTB_ENV="$1"\n${envWrite}\n${drop}\n${limit}\nrc=0; drop_ssh_from 10.77.0.4 || rc=$?; echo "rc=$rc"`,
          "t",
          env,
        ],
        { encoding: "utf8" },
      );

    const full = run("trap '' XFSZ; ulimit -S -f 4");
    assert.equal(readFileSync(env, "utf8"), text);
    assert.equal(full.stdout.trim(), "rc=2");
    assert.deepEqual(readdirSync(dir), [".env"]);

    const ok = run("");
    assert.equal(ok.stdout.trim(), "rc=0", ok.stderr);
    assert.match(readFileSync(env, "utf8"), /^WG_MAC_SSH_FROM=$/m);
    assert.equal(statSync(env).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), [".env"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mirror-setup.sh keeps .env whole when the new one cannot be written (OPS-162)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-mirror-env-"));
  const env = path.join(dir, ".env");
  const backup = path.join(dir, ".env.bak");
  const writeEnv = shellFunction("mirror-setup.sh", "write_env");
  // A file size limit of 4 blocks stands in for a full disk.
  const run = (limit) =>
    spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail\nroot="$1"; backup="$2"\n${envWrite}\n${writeEnv}\n${limit}\nwrite_env "$root" "$backup" hr-helper "db-1,db-2"`,
        "t",
        dir,
        backup,
      ],
      { encoding: "utf8" },
    );
  try {
    const filler = "#".repeat(16384);
    const text = `TB_IMAGE=t-boards:OLD\nNOTION_MIRROR_WORKSPACE_ID=old\n${filler}\n`;
    writeFileSync(env, text, { mode: 0o600 });
    writeFileSync(backup, text, { mode: 0o600 });

    const full = run("trap '' XFSZ; ulimit -S -f 4");
    assert.notEqual(full.status, 0);
    assert.equal(readFileSync(env, "utf8"), text);
    assert.deepEqual(readdirSync(dir).sort(), [".env", ".env.bak"]);

    const ok = run("");
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(
      readFileSync(env, "utf8"),
      `TB_IMAGE=t-boards:OLD\n${filler}\nNOTION_MIRROR_WORKSPACE_ID=hr-helper\nNOTION_MIRROR_DATABASES=db-1,db-2\n`,
    );
    assert.equal(statSync(env).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).sort(), [".env", ".env.bak"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("env-write.sh replaces .env whole and keeps a clear reason on every failure", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-env-write-"));
  try {
    const env = path.join(dir, ".env");
    const text = `KEEP=1\nOLD=old\n`;
    writeFileSync(env, text, { mode: 0o600 });
    const run = (body) =>
      spawnSync(
        "bash",
        ["-c", `set -euo pipefail\n${envWrite}\n${body}`, "t", env],
        { encoding: "utf8" },
      );

    const ok = run(
      'write_env_file "$1" < <(printf \'%s\\n\' "KEEP=1" "NEW=new")',
    );
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(readFileSync(env, "utf8"), "KEEP=1\nNEW=new\n");
    assert.equal(statSync(env).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), [".env"]);

    // A file size limit of 4 blocks stands in for a full disk.
    const big = "x".repeat(16384);
    writeFileSync(env, `${"#".repeat(16384)}\n`, { mode: 0o600 });
    const before = readFileSync(env, "utf8");
    const full = run(
      `trap '' XFSZ; ulimit -S -f 4\nwrite_env_file "$1" < <(printf '%s' "${big}") || echo "rc=$? err=$ENV_WRITE_ERR"`,
    );
    assert.match(full.stdout, /^rc=1 err=не записался временный файл/m);
    assert.equal(readFileSync(env, "utf8"), before);
    assert.deepEqual(readdirSync(dir), [".env"]);

    // The rename itself fails: the previous file stays and the temp file goes.
    writeFileSync(env, text, { mode: 0o600 });
    const noRename = run(
      `mv() { return 1; }\nwrite_env_file "$1" < <(printf '%s\\n' "new") || echo "rc=$? err=$ENV_WRITE_ERR"`,
    );
    assert.match(noRename.stdout, /^rc=1 err=не подменился /m);
    assert.equal(readFileSync(env, "utf8"), text);
    assert.deepEqual(readdirSync(dir), [".env"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("env-write.sh gives the caller's EXIT and signal traps back", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-env-write-traps-"));
  try {
    const env = path.join(dir, ".env");
    writeFileSync(env, "A=1\n", { mode: 0o600 });
    // install.sh restores the owner queue's container from these traps when an
    // update is interrupted: the helper must hand them back, not clear them.
    const result = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
${envWrite}
trap 'echo CALLER-EXIT' EXIT
trap 'echo CALLER-TERM; exit 130' TERM
write_env_file "$1" < <(printf 'A=2\\n')
kill -TERM $$
echo unreachable`,
        "t",
        env,
      ],
      { encoding: "utf8" },
    );
    assert.equal(readFileSync(env, "utf8"), "A=2\n");
    assert.equal(result.status, 130, result.stderr);
    assert.match(result.stdout, /^CALLER-TERM$/m);
    assert.match(result.stdout, /^CALLER-EXIT$/m);
    assert.doesNotMatch(result.stdout, /unreachable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ssr-sync.mjs lists the corpus from HEAD only, so a staged uncommitted file cannot stop the sync (OPS-161)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-ssr-head-"));
  try {
    assert.equal(gitRun(dir, "init", "-q").status, 0);
    mkdirSync(path.join(dir, ".claude/rules"), { recursive: true });
    writeFileSync(path.join(dir, ".claude/rules/base.md"), "# Правило\n");
    assert.equal(gitRun(dir, "add", "-A").status, 0);
    assert.equal(gitRun(dir, "commit", "-q", "-m", "base").status, 0);
    writeFileSync(path.join(dir, ".claude/rules/staged.md"), "# Черновик\n");
    assert.equal(gitRun(dir, "add", ".claude/rules/staged.md").status, 0);

    assert.deepEqual(listCorpus(dir), [".claude/rules/base.md"]);

    // A path removed from the index but still at HEAD comes with the commit, not the index.
    assert.equal(
      gitRun(dir, "rm", "-q", "--cached", ".claude/rules/base.md").status,
      0,
    );
    assert.deepEqual(listCorpus(dir), [".claude/rules/base.md"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("selftest.sh checks both published ports and gives the app the product registry (OPS-161)", () => {
  const selftest = readFileSync(
    path.join(root, "deploy/vps/selftest.sh"),
    "utf8",
  );
  assert.match(
    selftest,
    /for port in 5180 5181; do/,
    "selftest.sh checks 5180 and 5181",
  );
  assert.match(
    selftest,
    /cp "\$instances"\/\*\.json "\$root\/instances\/"/,
    "selftest.sh copies the instances/ registry into the kit",
  );
  assert.match(
    selftest,
    /instances\/ registry not found/,
    "a missing registry fails with a clear line",
  );
  assert.match(
    selftest,
    /\/app\/instances/,
    "selftest.sh proves the app sees the registry",
  );
});

test("install.sh puts a foreign oq_net container back when an update is interrupted", () => {
  const vps = path.join(root, "deploy/vps");
  const install = readFileSync(path.join(vps, "install.sh"), "utf8");
  const block = install.slice(
    install.indexOf("oq_net_has() {"),
    install.indexOf("start_and_wait() {"),
  );
  assert.match(block, /trap 'restore_oq_net' EXIT/);
  assert.match(block, /trap 'exit 130' INT TERM/);

  const dir = mkdtempSync(path.join(tmpdir(), "tb-oq-net-trap-"));
  const bin = path.join(dir, "bin");
  const state = path.join(dir, "attached");
  const log = path.join(dir, "docker.log");
  try {
    mkdirSync(bin);
    writeFileSync(state, "");
    writeFileSync(
      path.join(bin, "docker"),
      [
        "#!/bin/sh",
        'printf "%s\\n" "$*" >>"$DOCKER_LOG"',
        'case "$1 $2" in',
        '  "network inspect") if printf "%s" "$*" | grep -q -- --format; then cat "$DOCKER_STATE"; fi ;;',
        '  "network connect") printf "%s\\n" "$4" >>"$DOCKER_STATE" ;;',
        "esac",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(path.join(bin, "docker"), 0o755);
    const run = (body) =>
      spawnSync(
        "bash",
        [
          "-c",
          [
            "set -euo pipefail",
            "OQ_NET=oq_net",
            "OQ_PG_IP=10.79.0.2",
            'OQ_MOVED=""',
            'log() { echo "LOG $*"; }',
            block,
            body,
          ].join("\n"),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            DOCKER_LOG: log,
            DOCKER_STATE: state,
          },
        },
      );

    const clean = run("exit 0");
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(
      existsSync(log) ? readFileSync(log, "utf8") : "",
      "",
      "an exit with nothing to restore must not touch docker",
    );

    const interrupted = run(
      'OQ_MOVED="foreign"\nkill -TERM $$\necho unreachable',
    );
    assert.notEqual(interrupted.status, 0);
    assert.doesNotMatch(interrupted.stdout, /unreachable/);
    assert.match(interrupted.stdout, /foreign возвращён в oq_net/);
    assert.equal(readFileSync(state, "utf8").trim(), "foreign");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install.sh oq_net_has reads the container list whole under pipefail", () => {
  // A producer that outlives `grep -q` gets SIGPIPE; with pipefail the pipeline
  // then reports failure even though the container is on the network.
  const fn = shellFunction("install.sh", "oq_net_has");
  const result = spawnSync(
    "bash",
    [
      "-c",
      `set -euo pipefail
OQ_NET=oq_net
${fn}
docker() {
  printf 'foreign\\n'
  sleep 0.2
  i=0
  while [ "$i" -lt 2000 ]; do echo filler; i=$((i + 1)); done
}
oq_net_has foreign && echo matched
oq_net_has other || echo notfound`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^matched$/m);
  assert.match(result.stdout, /^notfound$/m);
});

test("mem-stats.sh names the project's containers and measures them in MiB", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-mem-stats-"));
  const bin = path.join(dir, "bin");
  const out = path.join(dir, "out");
  try {
    mkdirSync(bin);
    const docker = path.join(bin, "docker");
    writeFileSync(
      docker,
      [
        "#!/bin/sh",
        'if [ "$1" = ps ]; then echo abc; exit 0; fi',
        'if [ "$1" = stats ]; then',
        "  printf 't-boards-app-1\\t237.4MiB / 1GiB\\n'",
        "  printf 't-boards-postgres-1\\t50MiB / 256MiB\\n'",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(docker, 0o755);
    const result = spawnSync(
      "bash",
      [path.join(root, "deploy/vps/mem-stats.sh"), "sample", "0"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TB_MEM_STATS_DIR: out,
          TB_COMPOSE_PROJECT: "t-boards",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const file = result.stdout.trim();
    const rows = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("\t"));
    assert.deepEqual(
      rows.map((row) => row.slice(1)),
      [
        ["app", "237.4", "1024"],
        ["postgres", "50.0", "256"],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mem-stats.sh report keeps the p95, peak and the peak×1.5 limit rounded to 32 MiB", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-mem-report-"));
  const bin = path.join(dir, "bin");
  try {
    mkdirSync(bin);
    for (const name of ["docker", "journalctl"]) {
      writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 1\n");
      chmodSync(path.join(bin, name), 0o755);
    }
    const file = path.join(dir, "mem-20260101T000000Z.tsv");
    const lines = [];
    for (let i = 1; i <= 100; i++) {
      lines.push(`2026-01-01T00:00:00Z\tapp\t${i}.0\t1024`);
    }
    lines.push("2026-01-01T00:00:00Z\tpostgres\t10.0\t256");
    writeFileSync(file, `${lines.join("\n")}\n`);
    const result = spawnSync(
      "bash",
      [path.join(root, "deploy/vps/mem-stats.sh"), "report", file],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const rows = new Map(
      result.stdout
        .split("\n")
        .map((line) => line.trim().split(/\s+/))
        .filter((cols) => cols[0] === "app" || cols[0] === "postgres")
        .map((cols) => [cols[0], cols]),
    );
    assert.deepEqual(rows.get("app"), [
      "app",
      "100",
      "95",
      "100",
      "1024m",
      "160m",
    ]);
    assert.deepEqual(rows.get("postgres"), [
      "postgres",
      "1",
      "10",
      "10",
      "256m",
      "64m",
    ]);
    assert.match(result.stdout, /oom kills/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
