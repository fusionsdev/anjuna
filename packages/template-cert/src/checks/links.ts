import { isExternalUrl } from "@anjuna/contracts";
import { parseHtml } from "../html.js";
import { err } from "../issue.js";
import type { Check } from "../checks.js";

function isRuntimeOwned(p: string): boolean {
  return p === "go" || p === "api" || p.startsWith("api/") || p === "_f" || p.startsWith("_f/");
}

/** Strip query/hash and return a clean internal path reference, or null to skip. */
function stripRef(url: string): string | null {
  let u = url.trim();
  if (u === "") return null;
  if (isExternalUrl(u)) return null;
  if (/^(?:#|data:|mailto:|tel:|javascript:|blob:|about:)/i.test(u)) return null;
  u = u.split(/[?#]/)[0] ?? "";
  if (u === "") return null;
  return u;
}

function joinPosix(baseDir: string, rel: string): string | null {
  const acc = baseDir ? baseDir.split("/") : [];
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (acc.length === 0) return null; // escapes the root
      acc.pop();
    } else {
      acc.push(seg);
    }
  }
  return acc.join("/");
}

/** Resolve an internal ref against a referencing file's directory to a root-relative path. */
function resolveRef(currentPath: string, url: string): string | null {
  const baseDir = currentPath.includes("/") ? currentPath.slice(0, currentPath.lastIndexOf("/")) : "";
  let rel = url;
  try {
    const decoded = decodeURIComponent(url);
    if (decoded !== url) rel = decoded;
  } catch {
    /* keep as-is */
  }
  return url.startsWith("/") ? joinPosix("", rel.slice(1)) : joinPosix(baseDir, rel);
}

function candidates(p: string): string[] {
  if (p === "") return ["index.html"];
  const out = [p];
  if (p.endsWith("/")) {
    out.push(p + "index.html", p + "index.htm");
  } else {
    const lastSlash = p.lastIndexOf("/");
    const lastDot = p.lastIndexOf(".");
    const segment = p.slice(lastSlash + 1);
    if (lastDot === -1 || lastDot < lastSlash) {
      out.push(p + ".html", p + ".htm", p + "/index.html");
    }
    // A directory-style link with no trailing slash should still find its index.
    if (!segment.includes(".")) out.push(p + "/index.html");
  }
  return out;
}

function checkUrl(files: Map<string, Uint8Array>, currentPath: string, url: string, what: string, issues: ReturnType<typeof err>[]): void {
  const clean = stripRef(url);
  if (clean === null) return;
  const resolved = resolveRef(currentPath, clean);
  if (resolved === null) {
    issues.push(
      err("links", currentPath, `The link "${url}" (${what}) points above the build root. Use a path inside the site.`, `ลิงก์ "${url}" (${what}) ชี้ขึ้นไปเหนือโฟลเดอร์ build กรุณาใช้พาธภายในเว็บไซต์`),
    );
    return;
  }
  if (isRuntimeOwned(resolved)) return;
  const found = candidates(resolved).some((c) => files.has(c));
  if (!found) {
    issues.push(
      err(
        "links",
        currentPath,
        `The link/asset "${url}" (${what}) is broken: "${resolved}" does not exist in the build. Fix the path or add the missing file.`,
        `ลิงก์/ไฟล์ "${url}" (${what}) เสีย: ไม่พบ "${resolved}" ใน build กรุณาแก้พาธหรือเพิ่มไฟล์ที่หายไป`,
      ),
    );
  }
}

function checkSrcset(files: Map<string, Uint8Array>, currentPath: string, srcset: string, what: string, issues: ReturnType<typeof err>[]): void {
  for (const entry of srcset.split(",")) {
    const url = entry.trim().split(/\s+/)[0];
    if (url) checkUrl(files, currentPath, url, what, issues);
  }
}

export const links: Check = ({ source, checkFragments }) => {
  const issues: ReturnType<typeof err>[] = [];
  const files = source.files;
  const anchors = new Map<string, Set<string>>();

  function checkNavigation(path: string, url: string, label: string): void {
    checkUrl(files, path, url, label, issues);
    if (!checkFragments || !url.includes("#") || isExternalUrl(url) || /^(?:[^/#?]*:)/.test(url)) return;
    const [before, ...parts] = url.trim().split("#");
    const fragment = parts.join("#").split(":~:")[0]!;
    if (!fragment || fragment.toLowerCase() === "top") return;
    const ref = before!.split("?")[0]!;
    const resolved = ref ? resolveRef(path, ref) : path;
    if (resolved === null || isRuntimeOwned(resolved)) return;
    const target = candidates(resolved).find((candidate) => files.has(candidate));
    if (!target || !/\.html?$/i.test(target)) return;
    let targetAnchors = anchors.get(target);
    if (!targetAnchors) {
      const doc = parseHtml(new TextDecoder().decode(files.get(target)!));
      targetAnchors = new Set(doc.querySelectorAll("[id], a[name]").flatMap((element) =>
        [element.getAttribute("id"), element.tagName.toLowerCase() === "a" ? element.getAttribute("name") : null]
          .filter((value): value is string => value !== null)));
      anchors.set(target, targetAnchors);
    }
    let id = fragment;
    try { id = decodeURIComponent(fragment); } catch { /* The literal fragment may still name an anchor. */ }
    if (!targetAnchors.has(id)) issues.push(err("links", path,
      `The link "${url}" points to a missing section in "${target}". Fix the fragment or add the matching id.`,
      `ลิงก์ "${url}" ชี้ไปยังส่วนที่ไม่มีใน "${target}" กรุณาแก้ลิงก์หรือใส่ id ให้ตรงกัน`));
  }

  for (const [path, bytes] of files) {
    if (/\.css$/i.test(path)) {
      const css = new TextDecoder("utf-8").decode(bytes);
      for (const m of css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
        checkUrl(files, path, m[1]!.trim(), "a stylesheet url()", issues);
      }
      if (checkFragments) for (const m of css.matchAll(/@import\s+(["'])(.*?)\1/gi)) {
        checkUrl(files, path, m[2]!, "a stylesheet @import", issues);
      }
      continue;
    }
    if (!/\.html?$/i.test(path)) continue;

    const root = parseHtml(new TextDecoder("utf-8").decode(bytes));
    if (checkFragments && root.querySelector("base[href]")) {
      issues.push(err("links", path, "A <base href> changes where links resolve. Remove it and use paths in the build.",
        "<base href> เปลี่ยนปลายทางของลิงก์ กรุณาลบออกแล้วใช้พาธภายในเว็บไซต์"));
    }

    for (const a of root.querySelectorAll("a[href]")) {
      checkNavigation(path, a.getAttribute("href") ?? "", "a link");
    }
    for (const a of root.querySelectorAll("area[href]")) {
      checkNavigation(path, a.getAttribute("href") ?? "", "an image-map link");
    }
    for (const l of root.querySelectorAll("link[href]")) {
      checkUrl(files, path, l.getAttribute("href") ?? "", "a <link>", issues);
    }
    for (const s of root.querySelectorAll("script[src]")) {
      checkUrl(files, path, s.getAttribute("src") ?? "", "a script", issues);
    }
    for (const img of root.querySelectorAll("img[src]")) {
      checkUrl(files, path, img.getAttribute("src") ?? "", "an image", issues);
    }
    for (const img of root.querySelectorAll("img[srcset], source[srcset]")) {
      const srcset = img.getAttribute("srcset");
      if (srcset) checkSrcset(files, path, srcset, "a responsive image (srcset)", issues);
    }
    const otherRefs: { sel: string; attr: string; label: string }[] = [
      { sel: "iframe[src]", attr: "src", label: "an iframe" },
      { sel: "video[src]", attr: "src", label: "a video" },
      { sel: "video[poster]", attr: "poster", label: "a video poster" },
      { sel: "audio[src]", attr: "src", label: "an audio file" },
      { sel: "track[src]", attr: "src", label: "a text track" },
      { sel: "source[src]", attr: "src", label: "a media source" },
      { sel: "embed[src]", attr: "src", label: "an embed" },
      { sel: "object[data]", attr: "data", label: "an object" },
    ];
    for (const ref of otherRefs) {
      for (const el of root.querySelectorAll(ref.sel)) {
        checkUrl(files, path, el.getAttribute(ref.attr) ?? "", ref.label, issues);
      }
    }

    for (const style of root.querySelectorAll("style")) {
      for (const m of style.textContent.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
        checkUrl(files, path, m[1]!.trim(), "an inline-style url()", issues);
      }
    }
    if (checkFragments) for (const element of root.querySelectorAll("[style]")) {
      const css = element.getAttribute("style") ?? "";
      for (const m of css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
        if (isExternalUrl(m[1]!)) {
          issues.push(err("links", path, `The inline style loads an external asset (${m[1]}). Ship the file in the build.`,
            `สไตล์โหลดไฟล์ภายนอก (${m[1]}) กรุณาใส่ไฟล์ไว้ใน build`));
        } else {
          checkUrl(files, path, m[1]!.trim(), "an inline-style url()", issues);
        }
      }
    }
  }

  return issues;
};
