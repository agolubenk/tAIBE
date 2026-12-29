import { markdownHeading } from "../chunk/chunk-markdown";
import { htmlToText } from "./html-text";
import type { FetchedLink } from "./link-fetch";
import { extractPdfText } from "./pdf-text";

export type ExtractedLink = { title: string; body: string };

function firstHeading(markdown: string) {
  for (const line of markdown.split("\n", 200)) {
    const heading = markdownHeading(line);
    if (heading?.title) return heading.title;
  }
  return "";
}

function plainText(body: string): ExtractedLink {
  const text = body.replace(/\r\n?/g, "\n").trim();
  return { title: firstHeading(text), body: text };
}

// TB-257, the idea from open-notebook's content-core: content type → its own
// extractor → text. A new file type adds one branch here and one MIME in
// link-fetch.ts.
export async function extractLink(link: FetchedLink): Promise<ExtractedLink> {
  switch (link.mime) {
    case "text/html": {
      const page = htmlToText(link.body);
      return { title: page.title, body: page.text };
    }
    case "text/markdown":
    case "text/plain":
      return plainText(link.body);
    case "application/pdf": {
      const { title, text } = await extractPdfText(link.bytes);
      return { title, body: text.replace(/\r\n?/g, "\n").trim() };
    }
  }
}
