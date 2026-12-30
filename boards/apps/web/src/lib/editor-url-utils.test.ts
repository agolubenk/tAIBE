import { describe, expect, it } from "vite-plus/test";
import {
  extractIssueKeyFromUrl,
  extractTaskIdFromUrl,
  isYouTubeUrl,
  normalizeUrl,
} from "./editor-url-utils";

describe("normalizeUrl", () => {
  it("adds https to a bare host and trims surrounding whitespace", () => {
    expect(normalizeUrl("example.com/path")).toBe("https://example.com/path");
    expect(normalizeUrl("  https://example.com/a  ")).toBe(
      "https://example.com/a",
    );
  });

  it("keeps the protocol in an explicit http(s) address", () => {
    expect(normalizeUrl("http://example.com")).toBe("http://example.com/");
  });

  it("rejects empty and unparseable input", () => {
    expect(normalizeUrl("")).toBeNull();
    expect(normalizeUrl("   ")).toBeNull();
    expect(normalizeUrl("not a url")).toBeNull();
  });

  it("does not turn script or data URLs into an https address", () => {
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
  });
});

describe("isYouTubeUrl", () => {
  it("accepts the YouTube hosts and their www prefix", () => {
    expect(isYouTubeUrl("https://www.youtube.com/watch?v=abc")).toBe(true);
    expect(isYouTubeUrl("https://youtube.com/watch?v=abc")).toBe(true);
    expect(isYouTubeUrl("https://m.youtube.com/watch?v=abc")).toBe(true);
    expect(isYouTubeUrl("https://youtu.be/abc")).toBe(true);
  });

  it("rejects look-alike hosts and selected non-YouTube hosts", () => {
    expect(isYouTubeUrl("https://notyoutube.com/watch?v=abc")).toBe(false);
    expect(isYouTubeUrl("https://youtube.com.evil.example/watch")).toBe(false);
    expect(isYouTubeUrl("https://vimeo.com/123")).toBe(false);
    expect(isYouTubeUrl("not a url")).toBe(false);
  });
});

describe("extractIssueKeyFromUrl", () => {
  it("reads an upper-case issue key from an issue path", () => {
    expect(
      extractIssueKeyFromUrl("https://linear.app/team/issue/ENG-123/title"),
    ).toBe("ENG-123");
  });

  it("normalizes a lower-case key to upper case", () => {
    expect(extractIssueKeyFromUrl("https://linear.app/t/issue/eng-7")).toBe(
      "ENG-7",
    );
  });

  it("returns null for other paths and malformed input", () => {
    expect(
      extractIssueKeyFromUrl("https://github.com/o/r/issues/12"),
    ).toBeNull();
    expect(extractIssueKeyFromUrl("https://example.com/issue/")).toBeNull();
    expect(extractIssueKeyFromUrl("not a url")).toBeNull();
  });
});

describe("extractTaskIdFromUrl", () => {
  it("reads the id from the full task route", () => {
    expect(
      extractTaskIdFromUrl(
        "https://app.example.com/dashboard/workspace/ws/project/p/task/abc123?x=1",
      ),
    ).toBe("abc123");
  });

  it("does not mistake a hyphenated ticket link for a task id", () => {
    expect(
      extractTaskIdFromUrl("https://app.example.com/acme/task/web-42"),
    ).toBeNull();
  });

  it("returns null for malformed input", () => {
    expect(extractTaskIdFromUrl("not a url")).toBeNull();
    expect(extractTaskIdFromUrl("https://example.com/task/")).toBeNull();
  });
});
