import { type OwnerQueueConfig, readQueueToken } from "./queue-config";

// work — plan rows of «Ход работ» (TB-106): the server only reads and patches
// them, it never creates one.
export type QueueCollection = "items" | "checks" | "work";

// One page of a collection. The console may answer the whole collection in
// one page (no next_offset) or cap it (truncated).
export type QueuePage = {
  docs: QueueDoc[];
  nextOffset: number | null;
  truncated: boolean;
  // A capped list: how many docs the token sees in the collection.
  total?: number;
  etag?: string;
  // 304 to ifNoneMatch: docs is empty, the cached page is still current.
  notModified?: boolean;
};

// TB-156: open — only items open to the owner, by the console's own rule
// (GET /db/items?open=1); ifNoneMatch — the ETag of a cached page; since —
// only documents updated at or after this time (ms).
export type QueueListOptions = {
  open?: boolean;
  ifNoneMatch?: string;
  since?: number;
};

// An attachment of an inbox item, metadata only (ops-console GET /files).
export type QueueFile = {
  id: string;
  name: string;
  kind: string;
  size: number;
  createdAt: string;
};

// Attachments are a separate reader: the sync's QueueClient fakes stay as they are.
export interface QueueFileReader {
  files(itemId: string): Promise<QueueFile[]>;
}

export type QueueDoc = {
  id: string;
  data: Record<string, unknown>;
  version: number;
  updatedAt: number;
  // Creation time (ms); the console sends it since #154. It never changes on
  // an edit, so the owner's order «oldest first» holds.
  createdAt?: number;
  product?: string;
};

// One row of the queue journal (oq_events), newest first: server time in ms,
// the writer's token name and the document after the write (F17).
export type QueueEvent = {
  at: number;
  actor: string;
  action: string;
  after: Record<string, unknown> | null;
};

// 409 from the queue: the version moved, or «create only» met an existing id.
export class QueueConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueueConflict";
  }
}

// 400 or 422 from the queue: it refused this document (schema, size). 404 on a
// write: the token does not see the product of the id (TB-270). Only this item
// is wrong; the next ones may pass (TB-110).
export class QueueRejected extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "QueueRejected";
    this.status = status;
  }
}

// 429 from the queue: this token spent its writes of the minute (120, shared
// by the 30 s pass and the plan run). The plan run stops writing and leaves
// the rest for the next run (TB-119); the 30 s pass ends and backs off.
export class QueueThrottled extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueueThrottled";
  }
}

// The queue as the sync sees it (F17, F18); tests use an in-memory fake with
// the same version rules.
export interface QueueClient {
  get(collection: QueueCollection, id: string): Promise<QueueDoc | null>;
  // ifVersion 0 creates only; otherwise the write needs this exact version.
  put(
    collection: QueueCollection,
    id: string,
    data: Record<string, unknown>,
    ifVersion: number,
  ): Promise<QueueDoc>;
  patch(
    collection: QueueCollection,
    id: string,
    data: Record<string, unknown>,
    ifVersion?: number,
  ): Promise<QueueDoc>;
  history(collection: QueueCollection, id: string): Promise<QueueEvent[]>;
  list(
    collection: QueueCollection,
    offset: number,
    options?: QueueListOptions,
  ): Promise<QueuePage>;
}

const TIMEOUT_MS = 15_000;
export const LIST_PAGE = 500;
const LIST_PAGES_MAX = 20;

// TB-355: a cut, timed-out or non-JSON body read as {} looked like a real
// empty answer ([] history, a doc without version, an empty list). A success
// must be readable JSON: otherwise the call fails and the pass retries.
async function readBody(response: Response): Promise<unknown> {
  return response.json().catch(() => undefined);
}

function objectOf(parsed: unknown): Record<string, unknown> {
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

// A successful answer of the queue names its field: no field is the same
// broken answer as a body that did not parse.
function fieldOf<T>(
  json: Record<string, unknown>,
  field: string,
  what: string,
) {
  const value = json[field];
  if (!Array.isArray(value)) {
    throw new Error(`owner queue ${what}: no ${field} in the answer`);
  }
  return value as T[];
}

export type ListResult = {
  docs: QueueDoc[];
  truncated: boolean;
  // One page: the console reads the whole visible collection in one query
  // (ops-console GET /db/:col ignores limit and offset), so the list is one
  // snapshot. A paged walk has no snapshot (the HTTP API has no as_of): a
  // write between pages can shift a doc out of the walk.
  snapshot: boolean;
};

// The whole collection page by page; a page that does not move the offset
// forward ends the walk, so a faulty next_offset cannot loop. Past the
// deadline (ms since epoch) no next page is read and the list is truncated.
export async function listAll(
  client: QueueClient,
  collection: QueueCollection,
  deadline = Number.POSITIVE_INFINITY,
  options: QueueListOptions = {},
): Promise<ListResult> {
  const docs: QueueDoc[] = [];
  let truncated = false;
  let offset = 0;
  for (let page = 0; page < LIST_PAGES_MAX; page += 1) {
    if (page > 0 && Date.now() > deadline) break;
    const next = await client.list(collection, offset, options);
    docs.push(...next.docs);
    truncated ||= next.truncated;
    if (next.nextOffset === null || next.nextOffset <= offset) {
      return { docs, truncated, snapshot: page === 0 };
    }
    offset = next.nextOffset;
  }
  return { docs, truncated: true, snapshot: false };
}

export function httpQueueClient(
  config: OwnerQueueConfig,
): QueueClient & QueueFileReader {
  const base = `${config.url}/api/oq/v1`;

  function request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    return fetch(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${readQueueToken(config)}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  // A document of a successful get/put/patch answer; one without version and
  // data is the same broken answer as a body that did not parse.
  function docOf(json: Record<string, unknown>, what: string): QueueDoc {
    const data = json.data;
    if (typeof json.version !== "number" || !data || typeof data !== "object") {
      throw new Error(`owner queue ${what}: no document in the answer`);
    }
    return json as unknown as QueueDoc;
  }

  async function call(method: string, path: string, body?: unknown) {
    const response = await request(method, path, body);
    const parsed = await readBody(response);
    const json = objectOf(parsed);
    // The console answers an unknown path with a 404 and JSON error too
    // (code «not_found», TB-335): that is a wrong address, not a missing doc.
    const wrongAddress = response.status === 404 && json.code === "not_found";
    if (response.status === 404 && method === "GET" && !wrongAddress)
      return null;
    if (response.status === 409) {
      throw new QueueConflict(String(json.error ?? "version conflict"));
    }
    if (!response.ok) {
      const message =
        `owner queue ${method} ${path}: HTTP ${response.status} ${String(json.error ?? "")}`.trim();
      // A 404 without the queue's own error is a wrong address: every write
      // would fail, so it is not about this document.
      const unseen =
        response.status === 404 &&
        typeof json.error === "string" &&
        !wrongAddress;
      if (response.status === 400 || response.status === 422 || unseen) {
        throw new QueueRejected(message, response.status);
      }
      if (response.status === 429) throw new QueueThrottled(message);
      throw new Error(message);
    }
    if (parsed === undefined) {
      throw new Error(`owner queue ${method} ${path}: unreadable answer body`);
    }
    return json;
  }

  const docPath = (collection: QueueCollection, id: string) =>
    `/db/${collection}/${encodeURIComponent(id)}`;

  return {
    async get(collection, id) {
      const doc = await call("GET", docPath(collection, id));
      return doc === null ? null : docOf(doc, `GET ${docPath(collection, id)}`);
    },
    async put(collection, id, data, ifVersion) {
      const json = await call("PUT", docPath(collection, id), {
        data,
        ifVersion,
      });
      return docOf(json ?? {}, `PUT ${docPath(collection, id)}`);
    },
    async patch(collection, id, data, ifVersion) {
      const json = await call("PATCH", docPath(collection, id), {
        data,
        ...(ifVersion === undefined ? {} : { ifVersion }),
      });
      return docOf(json ?? {}, `PATCH ${docPath(collection, id)}`);
    },
    async history(collection, id) {
      const what = `history ${collection}/${id}`;
      const json = await call(
        "GET",
        `/history/${collection}/${encodeURIComponent(id)}`,
      );
      if (json === null) return [];
      return fieldOf<QueueEvent>(json, "events", what).slice(0, 50);
    },
    async list(collection, offset, options = {}) {
      const query = new URLSearchParams({
        limit: String(LIST_PAGE),
        offset: String(offset),
      });
      if (options.open) query.set("open", "1");
      if (options.since !== undefined)
        query.set("since", String(options.since));
      const path = `/db/${collection}?${query}`;
      const response = await request(
        "GET",
        path,
        undefined,
        options.ifNoneMatch ? { "If-None-Match": options.ifNoneMatch } : {},
      );
      const etag = response.headers.get("etag") ?? undefined;
      if (response.status === 304) {
        return {
          docs: [],
          nextOffset: null,
          truncated: false,
          etag,
          notModified: true,
        };
      }
      const parsed = await readBody(response);
      const json = objectOf(parsed);
      if (!response.ok) {
        throw new Error(
          `owner queue GET ${path}: HTTP ${response.status} ${String(json.error ?? "")}`.trim(),
        );
      }
      // An old console does not know ?open=1 and answers the whole list.
      if (options.open && json.open !== true) {
        throw new Error(`owner queue GET ${path}: open filter not applied`);
      }
      const next = json.next_offset;
      return {
        docs: fieldOf<QueueDoc>(json, "docs", `GET ${path}`),
        nextOffset: typeof next === "number" ? next : null,
        truncated: json.truncated === true,
        total: typeof json.total === "number" ? json.total : undefined,
        etag,
      };
    },
    async files(itemId) {
      const what = `files ${itemId}`;
      const json = await call(
        "GET",
        `/files?item=${encodeURIComponent(itemId)}`,
      );
      if (json === null) return [];
      const files = fieldOf<QueueFile>(json, "files", what);
      return files.map(({ id, name, kind, size, createdAt }) => ({
        id,
        name,
        kind,
        size,
        createdAt,
      }));
    },
  };
}
