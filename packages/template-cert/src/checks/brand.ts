import { FORBIDDEN_BRAND_STRINGS } from "@anjuna/contracts";
import { err } from "../issue.js";
import type { Check } from "../checks.js";

export function normalizeDenyDomain(input: string): string {
  let d = input.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ""); // strip scheme
  d = d.split(/[/?#]/)[0]!; // drop path/query/hash
  d = d.replace(/:\d+$/, ""); // drop port
  d = d.replace(/^www\./, ""); // drop leading www
  return d.replace(/\.+$/, "");
}

const SCRIPT_FILE = /\.(?:m?js|cjs)$/i;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Another brand's name or id as a whole word: no letter or digit on either side, so "Test" does not match
 * "fastest". Script files compare the name as written and in capitals, because JavaScript has lowercase
 * keywords and methods (`.test(`, "test" events) that a case-blind match would take for a brand named Test.
 * Every other file, file names included, compares in any case.
 */
function identifierPattern(identifier: string, script: boolean): RegExp {
  const forms = script ? [...new Set([identifier, identifier.toUpperCase()])] : [identifier];
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${forms.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}])`, script ? "u" : "iu");
}

export const brand: Check = ({ source, denyDomains, denyIdentifiers }) => {
  const issues: ReturnType<typeof err>[] = [];
  const deny = denyDomains.map(normalizeDenyDomain).filter((d) => d.length > 0);
  const identifiers = [...new Set(denyIdentifiers.map((value) => value.trim()).filter(Boolean))];

  const scan = (path: string, text: string, script: boolean) => {
    const lower = text.toLowerCase();
    for (const word of FORBIDDEN_BRAND_STRINGS) {
      if (lower.includes(word)) {
        issues.push(
          err(
            "brand",
            path,
            `The platform name "${word}" must not appear anywhere in a brand's files. Rename or remove it.`,
            `ห้ามมีชื่อแพลตฟอร์ม "${word}" ปรากฏในไฟล์ของแบรนด์ กรุณาเปลี่ยนชื่อหรือลบออก`,
          ),
        );
      }
    }
    for (const identifier of identifiers) {
      if (identifierPattern(identifier, script).test(text)) issues.push(err("brand", path,
        `The other brand identifier "${identifier}" appears in the template. Remove it.`,
        `พบชื่อหรือรหัสของแบรนด์อื่น "${identifier}" กรุณาลบออก`));
    }
    if (/phc_[a-z0-9_-]+/i.test(text)) issues.push(err("brand", path,
      "A PostHog project key appears in the template. Remove it; use the first-party proxy.",
      "พบ PostHog key ใน template กรุณาลบออกและใช้พร็อกซีของโดเมนตนเอง"));
    if (/https?:\/\/[^\s/@]+(?::[^\s/@]*)?@[^\s/]*sentry\.io\/\d+/i.test(text)) issues.push(err("brand", path,
      "A Sentry DSN appears in the template. Remove it; use the first-party proxy.",
      "พบ Sentry DSN ใน template กรุณาลบออกและใช้พร็อกซีของโดเมนตนเอง"));
    for (const domain of deny) {
      if (lower.includes(domain)) {
        issues.push(
          err(
            "brand",
            path,
            `The other brand's domain "${domain}" appears in the template. Remove every reference to it.`,
            `พบโดเมนของแบรนด์อื่น "${domain}" ใน template กรุณาลบการอ้างถึงทั้งหมด`,
          ),
        );
      }
    }
  };

  for (const [path, bytes] of source.files) {
    scan(path, path, false); // file names are brand bytes too
    scan(path, new TextDecoder("utf-8").decode(bytes), SCRIPT_FILE.test(path));
  }

  return issues;
};