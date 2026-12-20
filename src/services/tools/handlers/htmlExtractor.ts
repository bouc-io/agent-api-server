import * as cheerio from "cheerio";
import { checkUrl } from "../../../lib/urlGuard";

/**
 * Result from extracting readable text from an HTML page
 */
export interface ExtractedPage {
  title: string;
  content: string;
  word_count: number;
  truncated: boolean;
}

/**
 * Tags to remove entirely (including content) before extracting text
 */
const REMOVE_TAGS = [
  "script",
  "style",
  "noscript",
  "nav",
  "footer",
  "header",
  "aside",
  "form",
  "button",
  "input",
  "select",
  "textarea",
  "iframe",
  "svg",
  "canvas",
  "video",
  "audio",
  "figure",
  "figcaption",
];

/**
 * Extract clean readable text from an HTML string.
 *
 * Removes boilerplate elements (nav, footer, scripts, styles) and returns
 * plain text up to maxLength characters.
 */
export function extractTextFromHtml(
  html: string,
  options: { selector?: string; maxLength?: number } = {},
): ExtractedPage {
  const { selector = "body", maxLength = 5000 } = options;

  const $ = cheerio.load(html);

  // Extract the page title
  const title = $("title").text().trim() || $("h1").first().text().trim() || "";

  // Remove noise elements
  $(REMOVE_TAGS.join(",")).remove();

  // Focus on the requested selector
  let root = $(selector);
  if (!root.length) {
    root = $("body");
  }

  // Extract and normalise text: collapse whitespace, remove empty lines
  let text = root
    .text()
    .replace(/[ \t]+/g, " ") // collapse horizontal whitespace
    .replace(/\n{3,}/g, "\n\n") // at most two consecutive newlines
    .replace(/^\s+|\s+$/gm, "") // trim each line
    .trim();

  const word_count = text.split(/\s+/).filter(Boolean).length;

  let truncated = false;
  if (text.length > maxLength) {
    text = text.slice(0, maxLength).trimEnd() + "…";
    truncated = true;
  }

  return { title, content: text, word_count, truncated };
}

/**
 * Validate that a URL is safe to fetch. The first pass only: the request itself
 * must also carry `guardedAxiosConfig()` so the resolved address and every
 * redirect are checked (see lib/urlGuard.ts).
 */
export const validateFetchUrl = checkUrl;
