import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import SearchCommandMenu from "./index";

const TITLE = "Access t_boards as a superuser Postgres";

const { useGlobalSearch } = vi.hoisted(() => ({
  useGlobalSearch: vi.fn((params: { q: string }) => ({
    data:
      params.q.trim().length >= 3 && !params.q.includes("nothing")
        ? {
            results: [
              {
                id: "task-150",
                type: "task",
                title: "Access t_boards as a superuser Postgres",
                description: "The application reads the database.",
                projectId: "project-1",
                projectSlug: "tb",
                taskNumber: 150,
              },
            ],
          }
        : { results: [] },
  })),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" } }),
}));
vi.mock("@/hooks/queries/search/use-global-search", () => ({
  default: useGlobalSearch,
}));

afterEach(cleanup);

function search(query: string) {
  render(<SearchCommandMenu open setOpen={() => {}} />);
  fireEvent.change(screen.getByRole("combobox"), {
    target: { value: query },
  });
}

// TB-162: the server finds a row when each word of the query is in one of its
// fields, in any order. The menu shows what the server found and does not
// match the whole query as one substring again.
describe("search menu shows every row the server matched", () => {
  it.each([
    ["one word", "superuser"],
    ["words in the title order", "t_boards as"],
    ["words that are not next to each other", "t_boards superuser"],
    ["words in another order", "superuser t_boards"],
    ["a word from the description", "Postgres application"],
  ])("%s: %s", (_name, query) => {
    search(query);

    expect(screen.getByText(TITLE)).toBeTruthy();
    expect(screen.queryByText("navigation:commandPalette.empty")).toBeNull();
  });

  it("says nothing was found when the server found nothing", () => {
    search("nothing here");

    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByText("navigation:commandPalette.empty")).toBeTruthy();
  });
});
