import type { TemplateSubmitIssue } from "@anjuna/contracts";
import type { FileMap } from "./archive";
import { allElements, decode, parseHtml, visibleText } from "./html";
import { safeFetch } from "./input";

const brandText = (value: string): string => value.normalize("NFC").replace(/\s+/gu, " ").trim();

/** Check the explicit brand labels that the runtime will display or rewrite. */
export function fastBrandIssues(files: FileMap, name: string): TemplateSubmitIssue[] {
  const issues: TemplateSubmitIssue[] = [];
  let landingBrand = false;
  for (const [file, bytes] of files) {
    if (!/\.html?$/i.test(file)) continue;
    for (const el of allElements(parseHtml(decode(bytes)))) {
      const slot = "data-brand" in el.attribs;
      const metadata = el.name === "meta" && el.attribs.property?.toLowerCase() === "og:site_name";
      if (!slot && !metadata) continue;
      if (slot && file === "index.html") landingBrand = true;
      const value = slot ? visibleText(el) : (el.attribs.content ?? "");
      if (brandText(value) !== brandText(name)) {
        issues.push({ rule: "brand-name", file, message: `Found brand name ${JSON.stringify(value)}. Expected ${JSON.stringify(name)}.`, fix: `Use ${JSON.stringify(name)} in every data-brand slot and og:site_name tag.` });
      }
    }
  }
  if (!landingBrand) issues.push({ rule: "brand-name", file: "index.html", message: "The landing page does not declare its brand name.", fix: `Wrap the visible brand name in a data-brand element containing ${JSON.stringify(name)}.` });
  return issues;
}

const MAX_EXTERNAL_LINKS = 20;
const linkIssue = (file: string, href: string, reason: string): TemplateSubmitIssue => ({
  rule: "links", file, message: `Link ${JSON.stringify(href)} ${reason}.`, fix: "Correct the link or remove it, then publish again.",
});

/** Only navigation can leave the build. Check public HTTPS destinations without executing page code. */
export async function fastExternalLinkIssues(files: FileMap, publishedHosts: readonly string[] = []): Promise<TemplateSubmitIssue[]> {
  const issues: TemplateSubmitIssue[] = [];
  const destinations = new Map<string, { file: string; href: string }>();
  for (const [file, bytes] of files) {
    if (!/\.html?$/i.test(file)) continue;
    for (const el of allElements(parseHtml(decode(bytes)))) {
      if (el.name !== "a" && el.name !== "area") continue;
      const href = el.attribs.href?.trim();
      if (!href || /^(?:mailto|tel|sms):/i.test(href)) continue;
      if (!/^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(href)) continue;
      try {
        const url = new URL(href, "https://static.invalid");
        if (url.protocol !== "https:") throw new Error("Unsupported link scheme");
        if (publishedHosts.includes(url.host)) {
          issues.push({ ...linkIssue(file, href, "points back to the published preview"), fix: "Use a root-relative link so it resolves on the installed brand." });
          continue;
        }
        url.hash = "";
        if (!destinations.has(url.href)) destinations.set(url.href, { file, href });
      } catch {
        issues.push(linkIssue(file, href, "must be a valid public HTTPS destination"));
      }
    }
  }
  if (destinations.size > MAX_EXTERNAL_LINKS) {
    return [...issues, { rule: "links", message: `The build has more than ${MAX_EXTERNAL_LINKS} external destinations.`, fix: "Remove unused external links so all remaining destinations can be checked." }];
  }
  const signal = AbortSignal.timeout(10_000);
  const links = [...destinations];
  for (let i = 0; i < links.length; i += 5) {
    const findings = await Promise.all(links.slice(i, i + 5).map(async ([url, { file, href }]) => {
      try {
        let { response } = await safeFetch(url, { method: "HEAD", signal });
        await response.body?.cancel();
        if (response.status === 405 || response.status === 501) {
          ({ response } = await safeFetch(url, { headers: { range: "bytes=0-0" }, signal }));
          await response.body?.cancel();
        }
        return response.ok ? null : linkIssue(file, href, `returned HTTP ${response.status}`);
      } catch {
        return linkIssue(file, href, "could not be verified as reachable");
      }
    }));
    issues.push(...findings.filter((finding): finding is TemplateSubmitIssue => finding !== null));
  }
  return issues;
}
