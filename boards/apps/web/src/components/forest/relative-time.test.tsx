import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { RelativeTime } from "./relative-time";

afterEach(cleanup);

vi.mock("@/lib/format", () => ({
  formatDateTime: (value: string) => `at ${value}`,
  formatRelativeTime: () => "5 min ago",
}));

const VALUE = "2026-12-28T17:56:00.000Z";

describe("RelativeTime", () => {
  it("keeps the exact moment in the machine-readable time element", () => {
    render(<RelativeTime value={VALUE} />);

    const time = screen.getByText("5 min ago");
    expect(time.tagName).toBe("TIME");
    expect(time.getAttribute("dateTime")).toBe(VALUE);
    expect(time.getAttribute("title")).toBe(`at ${VALUE}`);
  });

  it("shows the exact moment on keyboard focus", async () => {
    render(<RelativeTime value={VALUE} />);

    fireEvent.focus(screen.getByText("5 min ago"));

    expect(await screen.findByText(`at ${VALUE}`)).toBeTruthy();
  });

  it("keeps the exact moment beside the relative label in the text", () => {
    render(<RelativeTime value={VALUE}>expires 5 min ago</RelativeTime>);

    const time = screen.getByText("expires 5 min ago");
    expect(time.getAttribute("dateTime")).toBe(VALUE);
  });
});
