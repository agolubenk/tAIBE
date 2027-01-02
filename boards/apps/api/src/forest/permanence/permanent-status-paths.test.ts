import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vite-plus/test";

// Rule 1 of the TB-45 spec: every write of task.status checks the category —
// a request answers 409 permanent (assertStatusMayChange, and
// assertTaskStatusTransition which adds the Brevna guards), a sync keeps the
// status and logs it (statusFromSync, syncedStatus). A new path that sets
// status fails here until it does one of them or names why it cannot meet a
// permanent card.
const SRC = join(__dirname, "..", "..");

const NO_PERMANENT_CARD: Record<string, string> = {
  "forest/fell/fell-trees.ts":
    "fells only trees whose cards are all final; a permanent card never is (rule 10)",
  "forest/approval/migrate-stuck.ts":
    "puts back the status a stuck approval moved away from: the status the card had",
  "forest/card-fill/fill-card.ts":
    "set gets the empty fields of the card and its assignee, never the status",
  "plugins/gitlab/webhooks/issue-updated.ts":
    "updateData gets title and description; the status goes through updateTaskStatus (statusFromSync)",
};

const CHECKS =
  /\b(assertStatusMayChange|assertTaskStatusTransition|statusFromSync|syncedStatus)\(/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : [];
  });
}

// The text from .update(taskTable) to its .where( — the set part. A set part
// that is a variable (.set(updateData)) counts when the file names status at
// all: the key may be put in before (updateData.status = …, release #589 B1).
const SET_VARIABLE = /^\s*\.set\(\s*[A-Za-z_$][\w$]*\s*\)/;
function setsStatus(source: string) {
  return source
    .split(".update(taskTable)")
    .slice(1)
    .some((rest) => {
      const setPart = rest.split(".where(")[0] ?? "";
      if (/\bstatus\b/.test(setPart)) return true;
      return SET_VARIABLE.test(rest) && /\bstatus\b/.test(source);
    });
}

describe("rule 1: every status write checks the category", () => {
  const writers = sources(SRC)
    .filter((path) => setsStatus(readFileSync(path, "utf8")))
    .map((path) => relative(SRC, path));

  it("finds the known paths", () => {
    expect(writers).toEqual(
      expect.arrayContaining([
        "task/controllers/apply-task-status.ts",
        "task/controllers/bulk-update-status.ts",
        "plugins/github/services/task-service.ts",
        "gitea-integration/controllers/import-gitea-issues.ts",
        "gitlab-integration/controllers/import-gitlab-issues.ts",
      ]),
    );
  });

  it("lists only files that do set the status", () => {
    expect(writers).toEqual(
      expect.arrayContaining(Object.keys(NO_PERMANENT_CARD)),
    );
  });

  for (const file of writers) {
    it(`guards ${file}`, () => {
      if (NO_PERMANENT_CARD[file]) return;
      const source = readFileSync(join(SRC, file), "utf8");
      expect(
        CHECKS.test(source),
        `${file} sets task.status without assertTaskStatusTransition or statusFromSync`,
      ).toBe(true);
    });
  }
});
