#!/usr/bin/env node
// TB-168 (TB-23 S23-2): react-doctor in boards CI, report only.
// Source: millionco/react-doctor, oxlint-plugin-react-doctor (Modified MIT).
// Findings are lint output only: they never feed a model (N-005, AC-015).
//
//   node scripts/react-doctor.mjs config <out.json>   narrow rule set
//   node scripts/react-doctor.mjs report <oxlint.json> <out.json>
//
// Narrow set (review of S23-1, docs/integrations/react-doctor/README.md):
// the plugin's own rules of the categories Accessibility and Bugs, plus
// use-lazy-motion. Off: rules ported from react/* and jsx-a11y/* (pnpm lint
// runs those), framework-specific rules, Maintainability, the rest of
// Performance, Security. A rule that boards turns off in vite.config.ts stays off.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SOURCE = "react-doctor";
const PLUGIN = "oxlint-plugin-react-doctor";
const CATEGORIES = new Set(["Accessibility", "Bugs"]);
const EXTRA = new Set(["use-lazy-motion"]);
// A rule with false findings goes here, with the reason (S23-2: second sample,
// docs/integrations/react-doctor/README.md §"Вторая выборка").
const OFF = {
  // SSR-only rules: the web app is a client SPA (index.html + @tanstack/react-router).
  "no-unguarded-browser-global-in-render-or-hook-init":
    "false: no server render",
  "no-unguarded-browser-global-at-module-scope": "false: no server render",
  "no-locale-format-in-render": "false: no hydration, client only",
  // Narrow set noise: React onSubmit/FormData is not used, single-line title field.
  "form-control-requires-name": "false: React onSubmit, no FormData",
  "no-nonresizable-textarea": "false: intentional single-line title",
  "prefer-useReducer": "noise: style suggestion",
};

// Both are direct devDependencies, so pnpm links them into boards/node_modules.
const version = (name) =>
  JSON.parse(
    readFileSync(
      new URL(`../node_modules/${name}/package.json`, import.meta.url),
      "utf8",
    ),
  ).version;

function boardsOff() {
  const text = readFileSync(
    new URL("../vite.config.ts", import.meta.url),
    "utf8",
  );
  const off = new Set();
  for (const m of text.matchAll(/"(?:[\w-]+\/)?([\w-]+)":\s*"off"/g))
    off.add(m[1]);
  return off;
}

async function config(out) {
  const rd = await import(PLUGIN);
  const framework = rd.FRAMEWORK_SPECIFIC_RULE_KEYS ?? new Set();
  const inherited = boardsOff();
  const rules = {};
  const count = {};
  for (const entry of rd.REACT_DOCTOR_RULES) {
    const { id, key, rule } = entry;
    if (entry.originallyExternal || framework.has(key) || framework.has(id))
      continue;
    if (rule.framework !== "global") continue;
    if (!CATEGORIES.has(rule.category) && !EXTRA.has(id)) continue;
    if (inherited.has(id) || id in OFF) continue;
    rules[key] = "warn";
    count[rule.category] = (count[rule.category] ?? 0) + 1;
  }
  const total = Object.keys(rules).length;
  if (total === 0 || !rules[`${SOURCE}/use-lazy-motion`]) {
    throw new Error(`react-doctor: unexpected rule set (${total} rules)`);
  }
  writeFileSync(
    out,
    `${JSON.stringify(
      {
        plugins: [],
        categories: { correctness: "off" },
        // oxlint resolves a bare specifier next to the config file, which CI
        // writes outside the workspace: give it the installed path.
        jsPlugins: [
          {
            name: SOURCE,
            specifier: fileURLToPath(import.meta.resolve(PLUGIN)),
          },
        ],
        rules,
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    `${SOURCE} ${version(PLUGIN)}: ${total} rules on ${JSON.stringify(count)}`,
  );
}

function ruleOf(code) {
  const m = /^([\w@/.-]+)\((.+)\)$/.exec(String(code ?? ""));
  return m ? `${m[1]}/${m[2]}` : String(code ?? "");
}

function report(input, out, configPath) {
  const raw = readFileSync(input, "utf8").trim();
  let data;
  if (!raw) {
    // S23-2 nit: empty stdout is a failed run (crash, nothing matched), not "0 findings".
    console.log("::warning title=react-doctor::oxlint gave empty JSON output");
    data = { error: "oxlint gave empty JSON output" };
  } else
    try {
      data = JSON.parse(raw);
    } catch {
      // Report only: a broken run is a warning on the PR, not a failed job.
      console.log(
        `::warning title=react-doctor::oxlint gave no JSON: ${raw.slice(0, 200)}`,
      );
      data = { error: raw.slice(0, 2000) };
    }
  const diagnostics = Array.isArray(data) ? data : (data.diagnostics ?? []);
  const findings = diagnostics.map((d) => {
    const label = d.labels?.[0]?.span;
    return {
      source: SOURCE,
      rule: ruleOf(d.code),
      severity: d.severity,
      file: d.filename,
      line: label?.line,
      column: label?.column,
      message: d.message,
    };
  });
  const byRule = {};
  for (const f of findings) byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
  const rulesOn = configPath
    ? Object.keys(JSON.parse(readFileSync(configPath, "utf8")).rules).length
    : undefined;
  writeFileSync(
    out,
    `${JSON.stringify(
      {
        source: SOURCE,
        tool: `${PLUGIN}@${version(PLUGIN)}`,
        oxlint: version("oxlint"),
        note: "lint findings only; never used as model input (N-005)",
        error: data.error,
        rulesOn,
        total: findings.length,
        byRule,
        findings,
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    `${SOURCE}: ${findings.length} findings in ${Object.keys(byRule).length} rules`,
  );
}

const [command, a, b, c] = process.argv.slice(2);
if (command === "config" && a) await config(a);
else if (command === "report" && a && b) report(a, b, c);
else {
  console.error(
    "usage: react-doctor.mjs config <out> | report <oxlint.json> <out> [config]",
  );
  process.exit(2);
}
