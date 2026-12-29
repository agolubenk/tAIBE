import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import {
  getNotebookModel,
  type NotebookModelSettings,
} from "@/fetchers/admin/get-notebook-model";
import { updateNotebookModel } from "@/fetchers/admin/update-notebook-model";
import useNotebookModel from "@/hooks/queries/admin/use-notebook-model";
import { HttpError } from "@/lib/http-error";
import { toast } from "@/lib/toast";
import { ModelChainSection } from "./model-chain-section";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${JSON.stringify(values)}` : key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  default: () => ({ user: { id: "admin" } }),
}));
vi.mock("@/fetchers/admin/get-notebook-model", () => ({
  getNotebookModel: vi.fn(),
}));
vi.mock("@/fetchers/admin/update-notebook-model", () => ({
  updateNotebookModel: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const KEY = "settings:adminNotebookModel.chain";
const read = vi.mocked(getNotebookModel);
const write = vi.mocked(updateNotebookModel);

type Point = NotebookModelSettings["chain"][number];
const point = (id: string, changes: Partial<Point> = {}): Point => ({
  id,
  baseUrl: `https://${id}.example/v1`,
  model: `model-${id}`,
  models: [],
  hasKey: true,
  keySource: "settings",
  keyUnreadable: false,
  fileKeyWithheld: false,
  callsToday: 0,
  failsSinceStart: 0,
  ...changes,
});
const settings = (chain: Point[]): NotebookModelSettings => ({
  ...point("main"),
  embedModel: "embed",
  dailyMax: 500,
  canStoreKey: true,
  callsToday: 12,
  pointCallsToday: 9,
  usage: [],
  chain,
  chainVersion: chain.map(({ id }) => id).join(","),
});

function Page() {
  const { data } = useNotebookModel();
  return data ? <ModelChainSection settings={data} /> : null;
}

// The server keeps what was sent, as the API does.
let stored: NotebookModelSettings;
async function open(chain: Point[]) {
  stored = settings(chain);
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
        })
      }
    >
      <Page />
    </QueryClientProvider>,
  );
  await screen.findAllByRole("listitem");
}
const rows = () =>
  screen
    .getAllByRole("listitem")
    .map((row) => within(row).getByTitle(/./).title);
const button = (name: string, model: string) =>
  screen.getByRole("button", {
    name: `${KEY}.${name}:${JSON.stringify({ model })}`,
  });
async function choose(model: string, item: string) {
  fireEvent.click(button("actions", model));
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}
const sentChain = () => write.mock.calls.at(-1)?.[0].chain;

beforeEach(() => {
  read.mockImplementation(async () => stored);
  write.mockImplementation(async ({ chain, chainVersion }) => {
    if (chainVersion !== stored.chainVersion) {
      throw new HttpError(409, "stale", { code: "CHAIN_VERSION_STALE" });
    }
    stored = settings(
      (chain ?? []).map((sent, index) => {
        const old = stored.chain.find(({ id }) => id === sent.id);
        const { key, ...rest } = sent;
        return { ...point(`new${index}`), ...old, ...rest } as Point;
      }),
    );
    return stored;
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ModelChainSection (TB-308)", () => {
  it("lists the main point first, then the chain, with calls of each", async () => {
    await open([
      point("a", { callsToday: 3, failsSinceStart: 2 }),
      point("b", { hasKey: false, keySource: null }),
      point("c", { model: "model-a" }),
    ]);
    expect(rows()).toEqual(["model-main", "model-a", "model-b", "model-a"]);
    const [main, a, b, c] = screen.getAllByRole("listitem");
    expect(main.textContent).toContain(`${KEY}.calls:{"count":9}`);
    expect(within(main).queryByRole("button")).toBeNull();
    expect(a.textContent).toContain(`${KEY}.calls:{"count":3}`);
    expect(a.textContent).toContain(`${KEY}.fails:{"fails":2}`);
    expect(b.textContent).toContain(`${KEY}.skipped`);
    expect(c.textContent).toContain(`${KEY}.countedAt:{"position":2}`);
  });

  it("says that there are no other models", async () => {
    await open([]);
    expect(rows()).toEqual(["model-main"]);
    expect(screen.getByText(`${KEY}.empty`)).toBeTruthy();
  });

  it("moves a point, says where it is now and keeps the focus on it", async () => {
    await open([point("a"), point("b")]);
    const up = button("moveUp", "model-b");
    up.focus();
    fireEvent.click(up);
    await waitFor(() =>
      expect(rows()).toEqual(["model-main", "model-b", "model-a"]),
    );
    expect(sentChain()).toEqual([
      expect.objectContaining({ id: "b" }),
      expect.objectContaining({ id: "a" }),
    ]);
    expect(sentChain()?.some((sent) => "key" in sent)).toBe(false);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        `${KEY}.moved:${JSON.stringify({ model: "model-b", position: 2, total: 3 })}`,
      ),
    );
    expect(document.activeElement).toBe(button("moveUp", "model-b"));
  });

  it("does nothing at the ends of the list", async () => {
    await open([point("a"), point("b")]);
    const up = button("moveUp", "model-a");
    expect(up.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(up);
    fireEvent.click(button("moveDown", "model-b"));
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it("adds a point with a key to the end", async () => {
    await open([point("a")]);
    fireEvent.click(screen.getByRole("button", { name: `${KEY}.add` }));
    const type = (field: string, value: string) =>
      fireEvent.change(screen.getByLabelText(`${KEY}.form.${field}.label`), {
        target: { value },
      });
    expect(screen.queryByLabelText(`${KEY}.form.models.label`)).toBeNull();
    type("baseUrl", "https://openrouter.ai/api/v1");
    type("model", "x/new");
    type("models", "y/one, z/two");
    type("key", "sk-test");
    const key = screen.getByLabelText<HTMLInputElement>(
      `${KEY}.form.key.label`,
    );
    expect(key.type).toBe("password");
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:adminNotebookModel.fields.save",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sentChain()).toEqual([
      expect.objectContaining({ id: "a" }),
      {
        baseUrl: "https://openrouter.ai/api/v1",
        model: "x/new",
        models: ["y/one", "z/two"],
        key: "sk-test",
      },
    ]);
    expect(rows().at(-1)).toBe("x/new");
  });

  it("never fills the key field from a stored key", async () => {
    await open([point("a")]);
    await choose("model-a", `${KEY}.edit`);
    const key = await screen.findByLabelText<HTMLInputElement>(
      `${KEY}.form.key.label`,
    );
    expect(key.value).toBe("");
    expect(screen.getByText(`${KEY}.form.key.keepHint`)).toBeTruthy();
  });

  it("removes a point after a confirmation and puts the focus on «add»", async () => {
    await open([point("a"), point("b")]);
    await choose("model-a", "common:actions.remove");
    const dialog = await screen.findByRole("alertdialog");
    expect(write).not.toHaveBeenCalled();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "common:actions.remove" }),
    );
    await waitFor(() => expect(rows()).toEqual(["model-main", "model-b"]));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: `${KEY}.add` }),
      ),
    );
  });

  it("saves nothing over a chain changed in another window and shows it", async () => {
    await open([point("a"), point("b")]);
    stored = settings([point("a"), point("b"), point("c")]);
    fireEvent.click(button("moveUp", "model-b"));
    await waitFor(() =>
      expect(rows()).toEqual(["model-main", "model-a", "model-b", "model-c"]),
    );
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[0]).toMatchObject({ chainVersion: "a,b" });
    expect(toast.error).toHaveBeenCalledWith(
      "settings:adminNotebookModel.toast.chainChanged",
    );
  });

  it("stops at the limit of the API", async () => {
    await open(["a", "b", "c", "d"].map((id) => point(id)));
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: `${KEY}.add` })
        .disabled,
    ).toBe(true);
    expect(screen.getByText(`${KEY}.full:{"max":4}`)).toBeTruthy();
  });
});
