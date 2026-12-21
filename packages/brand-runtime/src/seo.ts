/**
 * Canonical and Open Graph tags the brand Worker writes into public HTML. Values come from the brand
 * hostname and the page's own title/description after site-text rules. Query strings never enter a URL.
 */
import { brandSourceReplacer, escapeText, type EffectiveSiteText } from "./site-text.js";

/** Public marketing and legal paths. Sitemap generation keeps only those the sealed template actually ships. */
export const SITEMAP_PATHS = [
  "/",
  "/privacy/",
  "/terms/",
  "/lending-policy/",
  "/disclosures/",
  "/fraud/",
  "/ccpa/",
  "/do-not-sell/",
  "/e-consent/",
  "/contact/",
] as const;

export interface SeoFields {
  canonical: string;
  title: string | null;
  description: string | null;
  titlePlain: boolean;
  descriptionPlain: boolean;
  present: { canonical: boolean; type: boolean; url: boolean; title: boolean; description: boolean };
}

/** `/` stays `/`. Every other public path uses a trailing slash so `/privacy` and `/privacy/` share one URL. */
export function canonicalPath(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed.startsWith("/") ? `${trimmed}/` : `/${trimmed}/`;
}

export function canonicalHref(hostname: string, pathname: string): string {
  return `https://${hostname}${canonicalPath(pathname)}`;
}

const attrPlain = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const attrSource = (value: string) => value.replace(/"/g, "&quot;");

function headSource(html: string): string {
  return html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? html;
}

function titleSource(head: string): string | null {
  const match = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return match ? match[1]!.replace(/\s+/g, " ").trim() : null;
}

function metaContent(head: string, attr: "name" | "property", key: string): string | null {
  const tags = head.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const named = tag.match(new RegExp(`\\b${attr}\\s*=\\s*["']${key}["']`, "i"));
    if (!named) continue;
    const content = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i);
    if (content) return content[1]!;
  }
  return null;
}

function replaceBrand(source: string, site: EffectiveSiteText): string {
  const from = site.templateBrand;
  if (!from || from === site.brand) return source;
  return brandSourceReplacer(from, escapeText(site.brand))(source);
}

/**
 * Open Graph title and description follow site-text.ts: dashboard values on the index, else the template
 * text with the brand name replaced. A keyword label changes the visible title and meta description only.
 */
export function seoFields(source: string, site: EffectiveSiteText, page: "index" | "other", hostname: string, pathname: string): SeoFields {
  const head = headSource(source);
  const templateTitle = titleSource(head);
  const templateDescription = metaContent(head, "name", "description");
  const templateOgTitle = metaContent(head, "property", "og:title");
  const templateOgDescription = metaContent(head, "property", "og:description");
  const present = {
    canonical: /<link\b[^>]*\brel\s*=\s*["']canonical["']/i.test(head),
    type: /<meta\b[^>]*\bproperty\s*=\s*["']og:type["']/i.test(head),
    url: /<meta\b[^>]*\bproperty\s*=\s*["']og:url["']/i.test(head),
    title: /<meta\b[^>]*\bproperty\s*=\s*["']og:title["']/i.test(head),
    description: /<meta\b[^>]*\bproperty\s*=\s*["']og:description["']/i.test(head),
  };
  if (page === "index") {
    if (site.title !== null) {
      return {
        canonical: canonicalHref(hostname, pathname),
        title: site.title,
        description: site.description ?? templateOgDescription ?? templateDescription,
        titlePlain: true,
        descriptionPlain: site.description !== null,
        present,
      };
    }
    const title = templateOgTitle ?? templateTitle;
    return {
      canonical: canonicalHref(hostname, pathname),
      title: title === null ? site.brand : replaceBrand(title, site),
      description: site.description ?? templateOgDescription ?? templateDescription,
      titlePlain: false,
      descriptionPlain: site.description !== null,
      present,
    };
  }
  const title = templateOgTitle ?? templateTitle;
  return {
    canonical: canonicalHref(hostname, pathname),
    title: title === null ? null : replaceBrand(title, site),
    description: templateOgDescription ?? templateDescription,
    titlePlain: false,
    descriptionPlain: false,
    present,
  };
}

/** Fill missing canonical and Open Graph tags. Existing tags stay, except canonical and og:url which always match. */
export function applySeo(rewriter: HTMLRewriter, seo: SeoFields): HTMLRewriter {
  const title = seo.title === null ? null : seo.titlePlain ? attrPlain(seo.title) : attrSource(seo.title);
  const description = seo.description === null ? null : seo.descriptionPlain ? attrPlain(seo.description) : attrSource(seo.description);
  const missing: string[] = [];
  if (!seo.present.canonical) missing.push(`<link rel="canonical" href="${attrSource(seo.canonical)}">`);
  if (!seo.present.type) missing.push('<meta property="og:type" content="website">');
  if (!seo.present.url) missing.push(`<meta property="og:url" content="${attrSource(seo.canonical)}">`);
  if (!seo.present.title && title) missing.push(`<meta property="og:title" content="${title}">`);
  if (!seo.present.description && description) missing.push(`<meta property="og:description" content="${description}">`);
  return rewriter
    .on('link[rel="canonical"]', { element(element) { element.setAttribute("href", seo.canonical); } })
    .on('meta[property="og:url"]', { element(element) { element.setAttribute("content", seo.canonical); } })
    .on("head", { element(element) {
      // Append on the start tag so a later theme handler can still place its block last in <head>.
      if (missing.length) element.append(missing.join(""), { html: true });
    } });
}

export function sitemapXml(hostname: string, paths: readonly string[]): string {
  const urls = paths.map((path) => `  <url><loc>https://${hostname}${path}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

export function sitemapAssetPath(path: string): string {
  return path === "/" ? "/index.html" : `${path.replace(/\/$/, "")}/index.html`;
}
