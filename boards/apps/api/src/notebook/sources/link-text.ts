import { extractLink } from "./link-extract";
import type { FetchedLink } from "./link-fetch";

export const LINK_TITLE_MAX = 300;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

// The page becomes one source: its title as the top heading and its address,
// then the text, so a hit reads "Title › Section". HTML becomes Markdown-like
// text whose headings turn into chunks; a PDF's own title wins when it has one.
export async function linkSourceText(url: URL, link: FetchedLink) {
  const page = await extractLink(link);
  const fallback = `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  const title = (oneLine(page.title) || fallback).slice(0, LINK_TITLE_MAX);
  return {
    title,
    body: page.body,
    text: `# ${title}\n\n${url.href}\n\n${page.body}`,
  };
}
