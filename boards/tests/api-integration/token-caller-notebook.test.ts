import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { migrateNotebookMaskedSearch } from "../../apps/api/src/utils/migrate-notebook-masked-search";
import { resetEmbedQueueForTests } from "../../apps/api/src/notebook/embed/embed-queue";
import { encodeEmbedding } from "../../apps/api/src/notebook/embed/embedding-codec";
import { clearVectorCacheForTests } from "../../apps/api/src/notebook/search/vector-index";
import { resetTestDatabase } from "./helpers/database";
import { addTask, createForest, relate } from "./helpers/forest";

// Fake secrets assembled at runtime, so this file holds no key-shaped literal.
const join = (...parts: string[]) => parts.join("");
const SECRET = join("gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
const PART = SECRET.slice(0, 12);
const MARKER = "[REDACTED:";
// Secrets of no provider format: only the label before each one marks it.
const LABELED = [
  join("Zq8f", "K2mP9xL4vB7nR1tY"),
  join("Wd3h", "N7qR2sT9vX4zB6cF"),
  join("Lp5j", "M8nQ1rS6tU3wY9aE"),
];
// Each heading ends with a label, and the text after it has its own.
const LABEL_DOC = [
  "# Staging",
  "",
  "## Staging password:",
  "",
  `password: ${LABELED[0]} перед релизом`,
  "",
  "# Config",
  "",
  "## Staging password:",
  "",
  `"password": "${LABELED[1]}" в конфиге`,
  "",
  "# Ops",
  "",
  "## Authorization: Bearer",
  "",
  `Authorization: Bearer ${LABELED[2]} для бота`,
].join("\n");

// Synthetic corpus only: the secret sits in one section, the other has none.
const KEYS_DOC = [
  "# Ключи",
  "",
  "## Ротация",
  "",
  `Ротация ключа ${SECRET} раз в квартал.`,
  "",
  "## Аренда",
  "",
  "Аренда карточки истекает через час.",
].join("\n");

const text = (body: unknown) => JSON.stringify(body);
const vector = (values: number[]) => encodeEmbedding(values).toString("base64");
const cursorId = (cursor: string) =>
  Buffer.from(cursor, "base64url").toString().split("|")[1];

type Forest = Awaited<ReturnType<typeof createForest>>;
type Hit = { heading: string; score: number; matchedBy: string[] };

// A finished tree of one card, felled by the owner into one log.
async function fellCard(forest: Forest, title: string, description?: string) {
  const card = await addTask(forest.project.id, title);
  if (!card) throw new Error("fixture");
  await db
    .update(schema.taskTable)
    .set({ status: "done", description })
    .where(inArray(schema.taskTable.id, [card.id]));
  const felled = await forest.owner("/fell", {
    kind: "tree",
    rootId: card.id,
    reason: "done",
  });
  expect(felled.status).toBe(200);
  return felled.body.logIds[0] as string;
}

// A finished tree of one card with many long comments: its history is far
// larger than its searchText, which stops at SEARCH_TEXT_CHARS (TB-208).
async function fellComments(forest: Forest, title: string, count: number) {
  const card = await addTask(forest.project.id, title);
  if (!card) throw new Error("fixture");
  await db
    .update(schema.taskTable)
    .set({ status: "done" })
    .where(inArray(schema.taskTable.id, [card.id]));
  const content = "word ".repeat(800);
  await db.insert(schema.activityTable).values(
    Array.from({ length: count }, () => ({
      taskId: card.id,
      type: "comment",
      content,
    })),
  );
  const felled = await forest.owner("/fell", {
    kind: "tree",
    rootId: card.id,
    reason: "done",
  });
  expect(felled.status).toBe(200);
  return felled.body.logIds[0] as string;
}

async function notebookFixture() {
  const forest = await createForest();
  const path = (rest: string) => `/notebook/${forest.workspace.id}${rest}`;
  const nb = {
    ...forest,
    owner: (method: string, rest: string, body?: unknown) =>
      forest.ownerApi(method, path(rest), body),
    agent: (method: string, rest: string, body?: unknown) =>
      forest.agentApi(method, path(rest), body),
  };
  const stored = await nb.owner("PUT", "/sources", {
    kind: "repo-doc",
    ref: "docs/keys.md",
    title: `Ключи ${SECRET}`,
    text: KEYS_DOC,
  });
  expect(stored.status).toBe(200);
  return nb;
}

describe("API integration: logs and notebook for callers with a token (TB-196)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    clearVectorCacheForTests();
    vi.stubEnv("NOTEBOOK_LLM_MODEL", "");
    vi.stubEnv("NOTEBOOK_LLM_KEY_FILE", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetEmbedQueueForTests();
  });

  it("masks logs for an API key and finds them only by visible text", async () => {
    const forest = await createForest();
    const root = await addTask(forest.project.id, `Rotate ${SECRET}`);
    const child = await addTask(forest.project.id, "Rotate / child");
    if (!root || !child) throw new Error("fixture");
    await relate(root.id, child.id);
    await db
      .update(schema.taskTable)
      .set({ status: "done" })
      .where(inArray(schema.taskTable.id, [root.id, child.id]));
    const felled = await forest.owner("/fell", {
      kind: "tree",
      rootId: root.id,
      reason: "done",
    });
    expect(felled.status).toBe(200);
    const logId = felled.body.logIds[0] as string;

    // The owner's session searches and reads the stored text, as before.
    const ownerFound = await forest.owner(`/logs?q=${PART}`);
    expect(ownerFound.body.items).toHaveLength(1);
    expect(text((await forest.owner(`/logs/${logId}`)).body)).toContain(SECRET);

    // A part of the secret finds nothing for the key; a visible word does.
    const hidden = await forest.agent(`/logs?q=${PART}`);
    expect(hidden.status).toBe(200);
    expect(hidden.body.items).toEqual([]);
    const marker = await forest.agent(`/logs?q=${encodeURIComponent(MARKER)}`);
    expect(marker.body).toEqual({ items: [], nextCursor: null });
    const visible = await forest.agent("/logs?q=rotate");
    expect(visible.body.items.map((item: { id: string }) => item.id)).toEqual([
      logId,
    ]);
    expect(text(visible.body)).not.toContain(SECRET);
    expect(text(visible.body)).toContain(MARKER);
    expect(visible.body.items[0]).not.toHaveProperty("searchText");

    const log = await forest.agent(`/logs/${logId}`);
    expect(log.status).toBe(200);
    expect(text(log.body)).not.toContain(SECRET);
    expect(text(log.body)).toContain(MARKER);

    // Claude #388 B2: a seed hash is of the raw body; the key gets none.
    type Seed = { contentHash?: string };
    const ownerSeeds = (await forest.owner(`/logs/${logId}`)).body
      .seeds as Seed[];
    expect(ownerSeeds.length).toBeGreaterThan(0);
    expect(ownerSeeds.every((seed) => seed.contentHash)).toBe(true);
    const seeds = log.body.seeds as Seed[];
    expect(seeds).toHaveLength(ownerSeeds.length);
    expect(seeds.filter((seed) => "contentHash" in seed)).toEqual([]);
  });

  it("pages logs for an API key by list order, not by hidden matches", async () => {
    const forest = await createForest();
    const older = await fellCard(forest, "Rotate older");
    await fellCard(forest, `Hidden ${SECRET}`);
    await fellCard(forest, `Hidden again ${SECRET}`);
    const newer = await fellCard(forest, "Rotate newer");

    // Two logs match only inside a secret: no item, and no cursor that
    // names one of them (backend lens #388 B1).
    const hidden = await forest.agent(`/logs?q=${PART}&take=1`);
    expect(hidden.body).toEqual({ items: [], nextCursor: null });
    expect(
      (await forest.owner(`/logs?q=${PART}&take=1`)).body.nextCursor,
    ).toBeTruthy();

    // Visible matches page one by one; the cursor is the last item shown.
    const first = await forest.agent("/logs?q=rotate&take=1");
    expect(first.body.items.map((item: { id: string }) => item.id)).toEqual([
      newer,
    ]);
    expect(cursorId(first.body.nextCursor)).toBe(newer);
    const second = await forest.agent(
      `/logs?q=rotate&take=1&cursor=${first.body.nextCursor}`,
    );
    expect(second.body.items.map((item: { id: string }) => item.id)).toEqual([
      older,
    ]);
    expect(second.body.nextCursor).toBeNull();
  });

  it("matches a log cut inside a secret only before the cut", async () => {
    const forest = await createForest();
    // searchText is "Cut\n" + description, cut at 100 000 characters: the
    // secret starts at 99 980, so its first 20 characters stay in the text
    // (redact masks no prefix of this token shorter than 24).
    const log = await fellCard(
      forest,
      "Cut",
      `${"x ".repeat(49_988)}${SECRET} tail`,
    );

    expect((await forest.agent(`/logs?q=${PART}`)).body.items).toEqual([]);
    expect(
      (await forest.agent("/logs?q=cut")).body.items.map(
        (item: { id: string }) => item.id,
      ),
    ).toEqual([log]);
  });

  it("finds a log for an API key by each field as it reads them", async () => {
    const forest = await createForest();
    // Claude #388 B1: searchText glues the title, the description and the
    // comments with "\n", and the answer masks each field. A title that ends
    // with a label took the first word of the description as its value, so
    // the secret stayed open in the glued text that was checked.
    const secret = LABELED[2] ?? "";
    const log = await fellCard(
      forest,
      "Ops Authorization: Bearer",
      `Authorization: Bearer ${secret} для бота`,
    );
    const ids = async (query: string, as: "owner" | "agent" = "agent") => {
      const found = await forest[as](`/logs?q=${encodeURIComponent(query)}`);
      expect(found.status).toBe(200);
      return (found.body.items as { id: string }[]).map((item) => item.id);
    };

    expect(await ids(secret, "owner")).toEqual([log]);
    for (const guess of [secret, secret.slice(0, 12)]) {
      expect(await ids(guess), guess.length.toString()).toEqual(
        await ids(`${guess.slice(0, -1)}0`),
      );
    }
    // Not vacuous: a visible word finds the log, and it reads masked.
    expect(await ids("для бота")).toEqual([log]);
    expect(text((await forest.agent(`/logs/${log}`)).body)).not.toContain(
      secret,
    );
  });

  it("cuts the logs window for an API key at 1 MiB of text", async () => {
    const forest = await createForest();
    // Each log holds about 183 000 bytes: five fit in 1 MiB, six do not.
    const body = "слово ".repeat(16_667);
    const word = encodeURIComponent("слово");
    const ids: string[] = [];
    for (const index of [1, 2, 3, 4, 5, 6]) {
      ids.unshift(await fellCard(forest, `Log ${index}`, body));
    }

    const first = await forest.agent(`/logs?q=${word}&take=100`);
    const shown = first.body.items.map((item: { id: string }) => item.id);
    expect(shown).toEqual(ids.slice(0, 5));
    expect(cursorId(first.body.nextCursor)).toBe(ids[4]);
    const second = await forest.agent(
      `/logs?q=${word}&take=100&cursor=${first.body.nextCursor}`,
    );
    expect(second.body).toEqual({
      items: [expect.objectContaining({ id: ids[5] })],
      nextCursor: null,
    });
  });

  it("counts a log's history in the logs window of an API key", async () => {
    const forest = await createForest();
    // Each log's searchText stops at 100 000 characters, while its 280
    // comments of 4000 characters make its history over 1 MiB.
    const older = await fellComments(forest, "Old", 280);
    const newer = await fellComments(forest, "New", 280);

    const first = await forest.agent("/logs?q=word&take=100");
    expect(first.body.items.map((item: { id: string }) => item.id)).toEqual([
      newer,
    ]);
    expect(cursorId(first.body.nextCursor)).toBe(newer);
    const second = await forest.agent(
      `/logs?q=word&take=100&cursor=${first.body.nextCursor}`,
    );
    expect(second.body).toEqual({
      items: [expect.objectContaining({ id: older })],
      nextCursor: null,
    });
  });

  it("fuses notebook ranks for an API key without hidden keyword hits", async () => {
    const nb = await notebookFixture();

    // Keyword only: the hidden chunk leaves before the ranks are fused, so
    // the visible one has the first rank's score.
    const keyword = await nb.agent("POST", "/search", {
      query: `аренда or ${SECRET}`,
    });
    expect(keyword.body.mode).toBe("keyword");
    expect(
      (keyword.body.results as Hit[]).map((hit) => [hit.heading, hit.score]),
    ).toEqual([["Ключи › Аренда", 1 / 61]]);

    // Hybrid: the chunk with the secret stays a vector hit, not a keyword one.
    const work = await nb.agent("GET", "/embed/work?wait=0");
    const chunks = work.body.items as {
      kind: string;
      id: string;
      text: string;
    }[];
    await nb.agent("POST", "/embed/results", {
      model: "qwen3-embedding:0.6b",
      items: chunks.map((item) => ({
        kind: item.kind,
        id: item.id,
        embedding: vector(item.text.includes("Ротация") ? [0, 1] : [1, 0]),
      })),
    });
    const search = nb.agent("POST", "/search", { query: SECRET });
    const poll = await nb.agent("GET", "/embed/work?wait=5");
    const [query] = poll.body.items as { id: string }[];
    await nb.agent("POST", "/embed/results", {
      model: "qwen3-embedding:0.6b",
      items: [{ kind: "query", id: query?.id, embedding: vector([0.1, 1]) }],
    });
    const hybrid = await search;
    expect(hybrid.body.mode).toBe("hybrid");
    expect(
      (hybrid.body.results as Hit[]).map((hit) => [hit.heading, hit.matchedBy]),
    ).toEqual([
      ["Ключи › Ротация", ["vector"]],
      ["Ключи › Аренда", ["vector"]],
    ]);
    expect((hybrid.body.results as Hit[])[0]?.score).toBe(1 / 61);
  });

  it("ranks keyword hits for an API key by the text it reads", async () => {
    const nb = await notebookFixture();
    // 19 visible sections here, «Аренда» in the keys doc and «Секрет» give
    // 21 hits on «аренда»; by the stored text «Секрет» also holds the
    // secret and has the first rank.
    const sections = Array.from({ length: 19 }, (_, index) => [
      `## Срок ${index + 1}`,
      "",
      `Аренда карточки ${index + 1} истекает через час.`,
      "",
    ]).flat();
    const stored = await nb.owner("PUT", "/sources", {
      kind: "repo-doc",
      ref: "docs/leases.md",
      title: "Аренды",
      text: [
        "# Аренды",
        "",
        ...sections,
        "## Секрет",
        "",
        `Аренда ключа ${SECRET} истекает через час.`,
      ].join("\n"),
    });
    expect(stored.status).toBe(200);

    // A guessed word in a secret must not move a chunk up or push a visible
    // one out (release lens #388): the answer is the same for any guess.
    const ranked = async (guess: string) => {
      const found = await nb.agent("POST", "/search", {
        query: `аренда or ${guess}`,
        limit: 20,
        mode: "keyword",
      });
      expect(found.status).toBe(200);
      return (found.body.results as Hit[]).map((hit) => [
        hit.heading,
        hit.score,
      ]);
    };
    const bySecret = await ranked(SECRET);
    expect(bySecret).toHaveLength(20);
    expect(bySecret).toEqual(await ranked("другое"));
    expect(bySecret.map(([heading]) => heading)).not.toContain(
      "Ключи › Ротация",
    );
  });

  it("stops at the scan cap of keyword hits and logs no query", async () => {
    const nb = await notebookFixture();
    // 200 hidden chunks rank above the visible «Аренда».
    const hidden = Array.from({ length: 200 }, (_, index) => [
      `## Секрет ${index + 1}`,
      "",
      `Аренда ключа ${SECRET} истекает через час.`,
      "",
    ]).flat();
    const stored = await nb.owner("PUT", "/sources", {
      kind: "repo-doc",
      ref: "docs/planted.md",
      title: "Секреты",
      text: ["# Секреты", "", ...hidden].join("\n"),
    });
    expect(stored.status).toBe(200);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const found = await nb.agent("POST", "/search", {
      query: `аренда or ${SECRET}`,
      limit: 20,
      mode: "keyword",
    });
    expect(found.status).toBe(200);
    expect(found.body.results).toHaveLength(20);
    expect(text(found.body)).not.toContain(SECRET);
    const capped = warn.mock.calls.filter(([message]) =>
      String(message).includes("scan cap"),
    );
    expect(capped).toHaveLength(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(PART);
    warn.mockRestore();
  });

  it("gives the same answer at the scan cap for a right and a wrong guess", async () => {
    const nb = await notebookFixture();
    // 200 visible chunks hold a word of the query, so the scan stands at its
    // cap. The hidden chunk holds no visible word, only the secret: with the
    // stored tsvector a right guess put it into the window and logged the
    // cap, a wrong guess did not (boards lens #388, TB-206).
    const visible = Array.from({ length: 200 }, (_, index) => [
      `## Отчёт ${index + 1}`,
      "",
      `Отчёт redacted за месяц ${index + 1}.`,
      "",
    ]).flat();
    const stored = await nb.owner("PUT", "/sources", {
      kind: "repo-doc",
      ref: "docs/redacted.md",
      title: "Отчёты",
      text: [
        "# Отчёты",
        "",
        ...visible,
        "## Секрет",
        "",
        `Ключ ${SECRET} лежит здесь.`,
      ].join("\n"),
    });
    expect(stored.status).toBe(200);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const answer = async (guess: string) => {
      const found = await nb.agent("POST", "/search", {
        query: `redacted or ${guess}`,
        limit: 20,
        mode: "keyword",
      });
      expect(found.status).toBe(200);
      expect(text(found.body)).not.toContain(SECRET);
      return (found.body.results as Hit[]).map((hit) => [
        hit.heading,
        hit.score,
      ]);
    };
    const right = await answer(SECRET);
    expect(right).toHaveLength(20);
    expect(right.map(([heading]) => heading)).not.toContain("Отчёты › Секрет");
    expect(right).toEqual(await answer("другое"));
    expect(right).toEqual(await answer(SECRET.slice(0, 12)));
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("fills the masked search of chunks written before the column", async () => {
    const nb = await notebookFixture();
    const workspace = eq(
      schema.notebookChunkTable.workspaceId,
      nb.workspace.id,
    );
    await db
      .update(schema.notebookChunkTable)
      .set({ searchMasked: null })
      .where(workspace);
    // The marker is written when the backfill finishes, as in the start.
    await db.delete(schema.dataMigrationTable);
    await migrateNotebookMaskedSearch();
    const rows = await db
      .select({
        id: schema.notebookChunkTable.id,
        masked: schema.notebookChunkTable.searchMasked,
      })
      .from(schema.notebookChunkTable)
      .where(and(workspace, isNotNull(schema.notebookChunkTable.searchMasked)));
    expect(rows).toHaveLength(1);
    const left = await db
      .select({ id: schema.notebookChunkTable.id })
      .from(schema.notebookChunkTable)
      .where(and(workspace, isNull(schema.notebookChunkTable.searchMasked)));
    expect(left).toHaveLength(1);

    const bySecret = await nb.agent("POST", "/search", { query: SECRET });
    expect(bySecret.body.results).toEqual([]);
    const byWord = await nb.agent("POST", "/search", { query: "ротация" });
    expect(
      byWord.body.results.map((hit: { heading: string }) => hit.heading),
    ).toEqual(["Ключи › Ротация"]);
  });

  it("masks notebook search and sources for an API key", async () => {
    const nb = await notebookFixture();

    const ownerSources = await nb.owner("GET", "/sources");
    expect(text(ownerSources.body)).toContain(SECRET);
    const sources = await nb.agent("GET", "/sources");
    expect(sources.status).toBe(200);
    expect(text(sources.body)).not.toContain(SECRET);
    expect(text(sources.body)).toContain(MARKER);

    // The owner finds the chunk by the secret; the key does not.
    const ownerBySecret = await nb.owner("POST", "/search", { query: SECRET });
    expect(ownerBySecret.body.results.length).toBeGreaterThan(0);
    const bySecret = await nb.agent("POST", "/search", { query: SECRET });
    expect(bySecret.status).toBe(200);
    expect(bySecret.body.results).toEqual([]);

    // A visible word finds the chunk for the key, with the secret masked.
    const ownerByWord = await nb.owner("POST", "/search", {
      query: "ротация",
    });
    expect(text(ownerByWord.body)).toContain(SECRET);
    const byWord = await nb.agent("POST", "/search", { query: "ротация" });
    expect(byWord.status).toBe(200);
    expect(
      byWord.body.results.map((hit: { heading: string }) => hit.heading),
    ).toEqual(["Ключи › Ротация"]);
    expect(text(byWord.body)).not.toContain(SECRET);
    expect(text(byWord.body)).toContain(MARKER);

    // A chunk with no secret keeps the stemmed match.
    const stemmed = await nb.agent("POST", "/search", { query: "аренды" });
    expect(
      stemmed.body.results.map((hit: { heading: string }) => hit.heading),
    ).toEqual(["Ключи › Аренда"]);
  });

  it("answers a negated secret word as any other negated word", async () => {
    const nb = await notebookFixture();
    const headings = async (query: string, as: "owner" | "agent" = "agent") => {
      const found = await nb[as]("POST", "/search", { query, mode: "keyword" });
      expect(found.status).toBe(200);
      return (found.body.results as Hit[]).map((hit) => hit.heading);
    };

    // The owner's session decides `-word` on the stored text, as before.
    expect(await headings(`ротация -${SECRET}`, "owner")).toEqual([]);
    // Claude #388 B1: for the key the whole query is checked on the masked
    // text, so a secret word and another word give the same answer.
    expect(await headings(`ротация -${SECRET}`)).toEqual(["Ключи › Ротация"]);
    expect(await headings("ротация -другое")).toEqual(["Ключи › Ротация"]);
    // Only negations: on the masked text a guess at a secret is as absent
    // as any other word, so the chunk with a secret stays (TB-206).
    const negated = await headings(`-${SECRET}`);
    expect(negated).toEqual(await headings("-другое"));
    expect([...negated].sort()).toEqual(["Ключи › Аренда", "Ключи › Ротация"]);
  });

  it("answers a guess at a part of a secret as any other word", async () => {
    const nb = await notebookFixture();
    const stored = await nb.owner("PUT", "/sources", {
      kind: "link",
      ref: "https://example.com/passwords",
      title: "Пароли",
      text: `# Пароли\n\nСмена: password=${join("Summer", "-Hunter-", "2026")} раз в квартал.`,
    });
    expect(stored.status).toBe(200);
    const headings = async (query: string) => {
      const found = await nb.agent("POST", "/search", {
        query,
        mode: "keyword",
      });
      expect(found.status).toBe(200);
      return (found.body.results as Hit[]).map((hit) => hit.heading);
    };

    // Backend #388 B1: the words of a marker ([REDACTED:password_assignment]
    // reads `redact`, `password`, `assign`) are not in the stored text, so
    // with them `<marker word> or <part>` found a chunk only for a right
    // guess. A part of either secret answers as a word in no chunk.
    const parts = ["ghp", "summer", "hunter", "2026"];
    for (const words of [
      "redacted or ",
      "assignment or ",
      "api or ",
      "key or ",
      '"redacted" ',
      "password or ",
      "смена -",
      "ротация -",
    ]) {
      const other = await headings(`${words}другое`);
      for (const part of parts) {
        expect(await headings(`${words}${part}`), words + part).toEqual(other);
      }
    }
    // Not vacuous: a visible word still finds the chunk.
    expect(await headings("password or summer")).toEqual(["Пароли"]);
    expect(await headings("смена -summer")).toEqual(["Пароли"]);
  });

  it("answers a phrase around a secret as the masked text reads", async () => {
    const nb = await notebookFixture();
    const headings = async (query: string, as: "owner" | "agent" = "agent") => {
      const found = await nb[as]("POST", "/search", { query, mode: "keyword" });
      expect(found.status).toBe(200);
      return (found.body.results as Hit[]).map((hit) => hit.heading);
    };

    // Boards #388 B2: in the masked text the words around the secret stand
    // together, in the stored text the secret stands between them. With a
    // phrase in the candidate gate, `or <guess>` decided the candidate.
    const phrase = '"ключа раз в квартал"';
    const right = SECRET.slice(4).toLowerCase();
    const wrong = `${right.slice(0, -1)}9`;
    for (const part of ["ghp", right]) {
      expect(await headings(`${phrase} or ${part}`), part).toEqual([
        "Ключи › Ротация",
      ]);
    }
    for (const part of ["ghx", wrong, "другое"]) {
      expect(await headings(`${phrase} or ${part}`), part).toEqual([
        "Ключи › Ротация",
      ]);
    }
    // The phrase is checked on the masked text: the stored text keeps the
    // secret between the words, so the owner does not find it.
    expect(await headings(`${phrase} or другое`, "owner")).toEqual([]);
    // Phrase marks typed by hand (`<2>` glued to a word is a phrase to
    // websearch) leave no operator in the gate; the answer is the owner's.
    for (const query of [
      "ротация <-> квартал",
      "аренда <-> час",
      "ротация<2>квартал",
    ]) {
      expect(await headings(query), query).toEqual(
        await headings(query, "owner"),
      );
    }
    expect(await headings("ротация <-> квартал")).toEqual(["Ключи › Ротация"]);
  });

  it("answers a phrase across a secret the same for any kind of value", async () => {
    const nb = await notebookFixture();
    // Backend #388 N1 (TB-206): a value of letters or digits puts lexemes
    // between the words around it in the stored text, a value of only
    // punctuation puts none. When the gate checked the phrase on the stored
    // text, the answer told which of the two the value was.
    const values = {
      "Пароли 1": join("Summer", "-Hunter-", "2026"),
      "Пароли 2": join("!@#$%", "^&*()_+{}|"),
    };
    for (const [title, value] of Object.entries(values)) {
      const stored = await nb.owner("PUT", "/sources", {
        kind: "link",
        ref: `https://example.com/${encodeURIComponent(title)}`,
        title,
        text: `# ${title}\n\nСмена: password=${value} раз в квартал.`,
      });
      expect(stored.status).toBe(200);
    }
    const headings = async (query: string, as: "owner" | "agent" = "agent") => {
      const found = await nb[as]("POST", "/search", { query, mode: "keyword" });
      expect(found.status).toBe(200);
      return (found.body.results as Hit[]).map((hit) => hit.heading).sort();
    };

    const phrase = '"password раз в квартал"';
    // Both values are masked the same: the caller finds both chunks.
    expect(await headings(phrase)).toEqual(["Пароли 1", "Пароли 2"]);
    expect(await headings(`${phrase} or другое`)).toEqual([
      "Пароли 1",
      "Пароли 2",
    ]);
    // Not vacuous: in the stored text only the value of punctuation keeps
    // the words together, so the owner finds one chunk.
    expect(await headings(phrase, "owner")).toEqual(["Пароли 2"]);
  });

  it("answers a guess under a label heading as any other word", async () => {
    const nb = await notebookFixture();
    const stored = await nb.owner("PUT", "/sources", {
      kind: "link",
      ref: "https://example.com/staging",
      title: "Staging",
      text: LABEL_DOC,
    });
    expect(stored.status).toBe(200);
    const search = async (query: string, as: "owner" | "agent" = "agent") => {
      const found = await nb[as]("POST", "/search", { query, mode: "keyword" });
      expect(found.status).toBe(200);
      return found.body;
    };
    const headings = async (query: string, as: "owner" | "agent" = "agent") =>
      ((await search(query, as)).results as Hit[]).map((hit) => hit.heading);

    // Claude #388 B1: the check masked the heading and the text joined, and
    // the answer masks each field. A heading that ends with a label took the
    // first word of the text as its value, so the secret stayed open in the
    // checked text: a right guess found the chunk, a wrong one did not.
    for (const secret of LABELED) {
      expect(await headings(secret, "owner"), secret.slice(0, 4)).toHaveLength(
        1,
      );
      expect(await headings(secret), secret.slice(0, 4)).toEqual(
        await headings(`${secret.slice(0, -1)}0`),
      );
    }
    // Not vacuous: a visible word finds each chunk, and it reads masked.
    for (const [word, heading] of [
      ["релизом", "Staging › Staging password:"],
      ["конфиге", "Config › Staging password:"],
      ["бота", "Ops › Authorization: Bearer"],
    ]) {
      expect(await headings(word ?? ""), word).toEqual([heading]);
      const found = text(await search(word ?? ""));
      for (const secret of LABELED) expect(found).not.toContain(secret);
    }
  });

  it("gives an API key no hash or length of a raw source", async () => {
    const nb = await notebookFixture();
    // Claude #388 B3: the hash and the length of the raw text stay only on a
    // repo-doc (the sync compares the hash; the text is in git).
    const link = await nb.owner("PUT", "/sources", {
      kind: "link",
      ref: "https://example.com/keys",
      title: "Ссылка",
      text: `Ротация ключа ${SECRET} раз в квартал.`,
    });
    expect(link.status).toBe(200);
    type Shape = { kind: string; contentSha256?: string; chars?: number };
    const shapes = async (as: "owner" | "agent") =>
      ((await nb[as]("GET", "/sources")).body.sources as Shape[]).map(
        ({ kind, contentSha256, chars }) => [kind, !!contentSha256, !!chars],
      );
    expect(await shapes("owner")).toEqual([
      ["link", true, true],
      ["repo-doc", true, true],
    ]);
    expect(await shapes("agent")).toEqual([
      ["link", false, false],
      ["repo-doc", true, true],
    ]);
  });

  it("hands chunks to the embedding worker masked", async () => {
    const nb = await notebookFixture();

    const work = await nb.agent("GET", "/embed/work?wait=0");
    expect(work.status).toBe(200);
    const items = work.body.items as { kind: string; text: string }[];
    expect(items.map((item) => item.kind)).toEqual(["chunk", "chunk"]);
    expect(text(items)).not.toContain(SECRET);
    expect(items.filter((item) => item.text.includes(MARKER))).toHaveLength(1);
    expect(items.some((item) => item.text.includes("Ротация ключа"))).toBe(
      true,
    );
  });

  it("hands a chunk under a label heading to the embedding worker masked", async () => {
    const nb = await notebookFixture();
    const stored = await nb.owner("PUT", "/sources", {
      kind: "link",
      ref: "https://example.com/staging",
      title: "Staging",
      text: LABEL_DOC,
    });
    expect(stored.status).toBe(200);

    // Claude #388 B1: the passage glued the heading to the text before
    // redact, so a heading that ends with a label hid the text's own label.
    const work = await nb.agent("GET", "/embed/work?wait=0");
    expect(work.status).toBe(200);
    const items = work.body.items as { kind: string; text: string }[];
    expect(items).toHaveLength(5);
    for (const secret of LABELED) expect(text(items)).not.toContain(secret);
    expect(items.some((item) => item.text.includes("для бота"))).toBe(true);
  });

  it("masks chat threads for an API key", async () => {
    const nb = await notebookFixture();

    const asked = await nb.owner("POST", "/threads", {
      question: `ротация ${SECRET}`,
    });
    expect(asked.status).toBe(201);
    const threadId = asked.body.thread.id as string;
    expect(
      text((await nb.owner("GET", `/threads/${threadId}`)).body),
    ).toContain(SECRET);

    const list = await nb.agent("GET", "/threads");
    expect(list.status).toBe(200);
    expect(text(list.body)).not.toContain(SECRET);
    expect(text(list.body)).toContain(MARKER);
    const read = await nb.agent("GET", `/threads/${threadId}`);
    expect(read.status).toBe(200);
    expect(text(read.body)).not.toContain(SECRET);

    const started = await nb.agent("POST", "/threads", {
      question: `аренда ${SECRET}`,
    });
    expect(started.status).toBe(201);
    expect(text(started.body)).not.toContain(SECRET);
    const followUp = await nb.agent("POST", `/threads/${threadId}/messages`, {
      question: `и ещё ${SECRET}`,
    });
    expect(followUp.status).toBe(200);
    expect(text(followUp.body)).not.toContain(SECRET);
  });

  it("cites a source for an API key only by visible text", async () => {
    const nb = await notebookFixture();
    type Message = { citations?: { heading: string }[] | null };
    const cited = (body: { messages: Message[] }) =>
      body.messages.flatMap((message) =>
        (message.citations ?? []).map((citation) => citation.heading),
      );

    // The owner's question finds the chunk by its secret and cites it.
    const owner = await nb.owner("POST", "/threads", { question: SECRET });
    expect(cited(owner.body)).toEqual(["Ключи › Ротация"]);

    // The same question from a key cites nothing: a citation would tell
    // that the secret holds the question, as a search hit would (TB-191).
    const started = await nb.agent("POST", "/threads", { question: SECRET });
    expect(started.status).toBe(201);
    expect(cited(started.body)).toEqual([]);
    const followUp = await nb.agent(
      "POST",
      `/threads/${started.body.thread.id}/messages`,
      { question: SECRET },
    );
    expect(followUp.status).toBe(200);
    expect(cited(followUp.body)).toEqual([]);

    // A visible word still cites the chunk for the key.
    const visible = await nb.agent("POST", "/threads", { question: "ротация" });
    expect(cited(visible.body)).toEqual(["Ключи › Ротация"]);
  });
});
