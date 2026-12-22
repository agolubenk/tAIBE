import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { PulseBugBalance } from "./pulse-bug-balance";
import { parseLimit, signed } from "./pulse-bug-limit";

afterEach(cleanup);

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${Object.values(values).join(" ")}` : key,
  }),
}));

const state = vi.hoisted(() => ({
  admin: false,
  saved: [] as unknown[],
  failed: false,
  balance: {
    settings: {
      openBugs: 3 as number | null,
      weeklyGrowth: null as number | null,
    },
    openBugs: 4,
    newBugs: 5,
    closedBugs: 2,
    weeklyGrowth: 3,
    over: { openBugs: true, weeklyGrowth: false },
  },
}));

vi.mock("@/hooks/queries/forest/use-bug-balance", () => ({
  default: () => ({
    data: state.balance,
    isLoading: false,
    isError: state.failed,
  }),
}));
vi.mock("@/hooks/mutations/forest/use-set-bug-balance", () => ({
  default: () => ({
    isPending: false,
    mutate: (limits: unknown, options?: { onSuccess?: () => void }) => {
      state.saved.push(limits);
      options?.onSuccess?.();
    },
  }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({ canManageSettings: () => state.admin }),
}));

describe("PulseBugBalance (TB-171)", () => {
  it("shows the counts, the limits and the signal over a limit", () => {
    state.admin = false;
    render(<PulseBugBalance workspaceId="w1" />);
    expect(screen.getByText(/bugBalance.open 4/)).toBeTruthy();
    expect(screen.getByText(/bugBalance.limit 3/)).toBeTruthy();
    expect(screen.getByText(/bugBalance.week \+3 5 2/)).toBeTruthy();
    expect(screen.getByText(/bugBalance.noLimit/)).toBeTruthy();
    expect(
      screen.getByText("workspace:forest.pulse.bugBalance.over"),
    ).toBeTruthy();
    expect(
      screen.getByText("workspace:forest.pulse.bugBalance.overHint"),
    ).toBeTruthy();
    // only the limit that is over stands out
    expect(screen.getByText(/bugBalance.limit 3/).className).toContain(
      "text-warning-foreground",
    );
    expect(screen.getByText(/bugBalance.noLimit/).className).not.toContain(
      "text-warning-foreground",
    );
    // a member sees the balance but not the way to change the limits
    expect(
      screen.queryByText("workspace:forest.pulse.bugBalance.edit"),
    ).toBeNull();
  });

  it("no signal while under every limit", () => {
    state.balance = {
      ...state.balance,
      over: { openBugs: false, weeklyGrowth: false },
    };
    render(<PulseBugBalance workspaceId="w1" />);
    expect(
      screen.queryByText("workspace:forest.pulse.bugBalance.over"),
    ).toBeNull();
  });

  it("the admin changes a limit; an empty field saves as no limit", () => {
    state.admin = true;
    state.saved = [];
    render(<PulseBugBalance workspaceId="w1" />);
    fireEvent.click(screen.getByText("workspace:forest.pulse.bugBalance.edit"));
    const [open, growth] = screen.getAllByRole(
      "spinbutton",
    ) as HTMLInputElement[];
    expect(open?.value).toBe("3");
    expect(growth?.value).toBe("");
    fireEvent.change(open as HTMLInputElement, { target: { value: "" } });
    fireEvent.change(growth as HTMLInputElement, { target: { value: "4" } });
    fireEvent.click(screen.getByText("workspace:forest.pulse.bugBalance.save"));
    expect(state.saved).toEqual([{ openBugs: null, weeklyGrowth: 4 }]);
    expect(screen.queryByRole("spinbutton")).toBeNull(); // the form closes on save
  });

  it("keeps the typed limit when a background poll fails", () => {
    state.admin = true;
    const { rerender } = render(<PulseBugBalance workspaceId="w1" />);
    fireEvent.click(screen.getByText("workspace:forest.pulse.bugBalance.edit"));
    const [open] = screen.getAllByRole("spinbutton") as HTMLInputElement[];
    fireEvent.change(open as HTMLInputElement, { target: { value: "17" } });
    state.failed = true;
    rerender(<PulseBugBalance workspaceId="w1" />);
    state.failed = false;
    expect(
      (screen.getAllByRole("spinbutton")[0] as HTMLInputElement).value,
    ).toBe("17");
  });

  it("does not save a limit below 1", () => {
    state.admin = true;
    state.saved = [];
    render(<PulseBugBalance workspaceId="w1" />);
    fireEvent.click(screen.getByText("workspace:forest.pulse.bugBalance.edit"));
    const [open] = screen.getAllByRole("spinbutton") as HTMLInputElement[];
    fireEvent.change(open as HTMLInputElement, { target: { value: "0" } });
    expect(
      screen.getByText("workspace:forest.pulse.bugBalance.invalid 100000"),
    ).toBeTruthy();
    fireEvent.click(screen.getByText("workspace:forest.pulse.bugBalance.save"));
    expect(state.saved).toEqual([]);
  });

  it("names the growth bound, which is lower than the open-bugs bound", () => {
    state.admin = true;
    state.saved = [];
    render(<PulseBugBalance workspaceId="w1" />);
    fireEvent.click(screen.getByText("workspace:forest.pulse.bugBalance.edit"));
    const [, growth] = screen.getAllByRole("spinbutton") as HTMLInputElement[];
    fireEvent.change(growth as HTMLInputElement, {
      target: { value: "10001" },
    });
    expect(
      screen.getByText("workspace:forest.pulse.bugBalance.invalid 10000"),
    ).toBeTruthy();
    fireEvent.click(screen.getByText("workspace:forest.pulse.bugBalance.save"));
    expect(state.saved).toEqual([]);
  });
});

describe("bug limit helpers", () => {
  it("parses a limit field", () => {
    expect(parseLimit("", 100_000)).toBeNull();
    expect(parseLimit("  ", 100_000)).toBeNull();
    expect(parseLimit("20", 100_000)).toBe(20);
    expect(parseLimit("0", 100_000)).toBeUndefined();
    expect(parseLimit("2.5", 100_000)).toBeUndefined();
    expect(parseLimit("-1", 100_000)).toBeUndefined();
    expect(parseLimit("100001", 100_000)).toBeUndefined();
    // Growth has its own server bound (bug-balance-settings.ts).
    expect(parseLimit("10000", 10_000)).toBe(10_000);
    expect(parseLimit("10001", 10_000)).toBeUndefined();
  });

  it("signs the weekly growth", () => {
    expect([signed(3), signed(0), signed(-2)]).toEqual(["+3", "0", "−2"]);
  });
});
