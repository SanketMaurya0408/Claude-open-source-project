/**
 * Structured, read-only web page fetch for research without driving the UI.
 * The returned text is untrusted content: it is shown to the planner inside
 * an untrusted block and can never authorize an action.
 */
import { readResponseTextWithLimit, safeFetch } from "../shared/netSafety";

export interface FetchedPage {
  url: string;
  finalUrl: string;
  title: string;
  headings: string[];
  text: string;
  links: Array<{ text: string; href: string }>;
  downloadLinks: Array<{ text: string; href: string }>;
}

const DOWNLOAD_EXT = /\.(exe|msi|msix|zip|7z|dmg|pkg|tar\.(gz|xz)|deb|rpm|appimage|pdf|iso)(\?|#|$)/i;
const NOISE_TAGS = ["script", "style", "noscript"] as const;
const HTML_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export async function fetchPage(url: string, signal?: AbortSignal): Promise<FetchedPage> {
  const response = await safeFetch(url, {
    signal,
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml",
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const type = response.headers.get("content-type") || "";
  if (!/html|text/i.test(type)) throw new Error(`Not a web page (${type || "unknown type"}).`);
  const html = await readResponseTextWithLimit(response, 2_000_000, "Web page");
  const finalUrl = (response as Response & { finalUrl?: string }).finalUrl || url;
  return parseHtml(html, finalUrl, url);
}

function isTagNameBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === ">" || ch === "/" || /\s/.test(ch);
}

/**
 * Linear-time removal of HTML comments and script/style/noscript blocks.
 * Avoids regex tag filtering bypasses such as "</script >" or malformed tags.
 */
export function stripHtmlNoise(html: string): string {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let cursor = 0;

  while (cursor < html.length) {
    const nextLt = html.indexOf("<", cursor);
    if (nextLt === -1) {
      out.push(html.slice(cursor));
      break;
    }
    if (nextLt > cursor) {
      out.push(html.slice(cursor, nextLt));
    }
    if (lower.startsWith("<!--", nextLt)) {
      const commentEnd = lower.indexOf("-->", nextLt + 4);
      out.push(" ");
      cursor = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }
    let matchedTag: string | null = null;
    for (const tag of NOISE_TAGS) {
      if (lower.startsWith(`<${tag}`, nextLt) && isTagNameBoundary(lower[nextLt + 1 + tag.length])) {
        matchedTag = tag;
        break;
      }
    }
    if (!matchedTag) {
      out.push("<");
      cursor = nextLt + 1;
      continue;
    }
    const openEnd = findTagClose(html, nextLt + 1 + matchedTag.length);
    out.push(" ");
    if (openEnd === -1) {
      cursor = html.length;
      break;
    }
    const selfClosing = html.slice(nextLt, openEnd).trimEnd().endsWith("/");
    if (selfClosing) {
      cursor = openEnd + 1;
      continue;
    }
    const closeToken = `</${matchedTag}`;
    let searchFrom = openEnd + 1;
    let blockEnd = html.length;
    while (searchFrom < html.length) {
      const closeStart = lower.indexOf(closeToken, searchFrom);
      if (closeStart === -1) break;
      const afterName = closeStart + closeToken.length;
      if (isTagNameBoundary(lower[afterName])) {
        const closeGt = html.indexOf(">", afterName);
        blockEnd = closeGt === -1 ? html.length : closeGt + 1;
        break;
      }
      searchFrom = afterName;
    }
    cursor = blockEnd;
  }
  return out.join("");
}

function findTagClose(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/**
 * Linear-time HTML tag stripper. Handles quoted attributes containing ">",
 * unclosed trailing tags, and avoids incomplete multi-character sanitization.
 */
export function stripHtmlTags(html: string, replacement = " "): string {
  const out: string[] = [];
  let i = 0;
  while (i < html.length) {
    const ch = html[i];
    if (ch === "<") {
      const next = html[i + 1];
      if (next && /[a-zA-Z/!?]/.test(next)) {
        const closeIdx = findTagClose(html, i + 1);
        if (replacement) out.push(replacement);
        i = closeIdx === -1 ? html.length : closeIdx + 1;
        continue;
      }
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

export function parseHtml(html: string, finalUrl: string, requestedUrl = finalUrl): FetchedPage {
  const stripped = stripHtmlNoise(html);
  const title = decode(stripped.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").trim().slice(0, 200);
  const headings = [...stripped.matchAll(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi)]
    .map((match) => clean(match[2])).filter((text) => text.length > 2 && text.length < 160).slice(0, 25);
  const links: FetchedPage["links"] = [];
  for (const match of stripped.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const text = clean(match[2]).slice(0, 120);
    let href: string;
    try {
      href = new URL(decode(match[1]), finalUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(href)) continue;
    links.push({ text, href });
    if (links.length >= 400) break;
  }
  const body = clean(stripped.replace(/<(br|p|div|li|tr|h\d)\b[^>]*>/gi, "\n$&"))
    .replace(/\n{3,}/g, "\n\n")
    .slice(0, 12_000);
  return {
    url: requestedUrl,
    finalUrl,
    title,
    headings,
    text: body,
    links: dedupe(links).slice(0, 80),
    downloadLinks: dedupe(links.filter((link) => DOWNLOAD_EXT.test(link.href) || /download/i.test(link.text))).slice(0, 30),
  };
}

function clean(value: string): string {
  return decode(stripHtmlTags(value, " ")).replace(/[ \t\r\f\v]+/g, " ").replace(/ *\n */g, "\n").trim();
}

function safeCodePoint(codePoint: number): string {
  return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
    ? String.fromCodePoint(codePoint)
    : "";
}

function decode(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (match, dec, hex, name) => {
    if (dec !== undefined) return safeCodePoint(Number(dec));
    if (hex !== undefined) return safeCodePoint(parseInt(hex, 16));
    const mapped = HTML_ENTITIES[String(name).toLowerCase()];
    return mapped !== undefined ? mapped : match;
  });
}

function dedupe<T extends { href: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => (seen.has(item.href) ? false : (seen.add(item.href), true)));
}
