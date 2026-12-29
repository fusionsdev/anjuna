/**
 * Fast Mode seal: lint one built ZIP and store it as an already sealed version (seal_mode 'fast') of its own archived
 * template. It skips screenshots, similarity and the owner's approval step; the caller (anjuna-web) allows an owner only.
 * The lint runs on every submit, before any lookup of earlier bytes, because the deny list grows with each brand.
 * No fingerprint is stored: it would block approval of a lightly edited copy of the same site.
 * A queued version of the normal path with the same bytes (certified or rejected) moves into a new archived fast template
 * and is sealed there, so it leaves the approval queue. A version still in its checks (draft, certifying) answers
 * awaiting_approval, because the certifier writes its status next.
 */
import { detectTemplateZip, templateZipRoot, type FastSealResult } from "@anjuna/contracts";
import { InputError, readZip } from "./archive";
import { sha256Hex } from "./auth";
import { checkTemplate, normalizeRoot } from "./checker";
import type { Env } from "./env";
import { fastBrandIssues, fastExternalLinkIssues } from "./fast-template-checks";
import { assembleZip, detectFramework, limitRejection, toIssue } from "./submit";
import { extractTextDefaults } from "./text-defaults";
import { extractThemeVars } from "./theme-vars";
import type { OtherBrand } from "./checker";

export interface FastSealInput {
  zip: Uint8Array;
  domain: string;
  /** The never-live brand whose ZIP is being replaced: its own name and domain are allowed in the ZIP. */
  brand_id: string | null;
  confirm_warnings: boolean;
  /** Owner user id, recorded as sealed_by, created_by and the audit actor. */
  sealed_by: string;
  /** Owner email, shown as the submitter. */
  label: string;
  /** Published MCP imports enforce exact brand labels and block unresolved links. */
  expected_brand_name?: string;
  published_hosts?: readonly string[];
}

const answer = (status: FastSealResult["status"], partial: Partial<FastSealResult> = {}): FastSealResult =>
  ({ status, template_version_id: null, issues: [], warnings: [], ...partial });

interface StoredVersion { template_version_id: string; template_id: string; status: string; seal_mode: string }

const storedBySha = (env: Pick<Env, "FACTORY">, sha256: string) =>
  env.FACTORY.prepare("SELECT template_version_id, template_id, status, seal_mode FROM template_versions WHERE sha256 = ?1").bind(sha256).first<StoredVersion>();

/** Queued versions whose checks have finished. Their status is no longer written by the certifier. */
const TAKEABLE = new Set(["certified", "rejected"]);

/** Every other brand, retired ones included: no review follows that could catch an old brand's name. */
async function denyList(env: Pick<Env, "FACTORY">, brandId: string | null): Promise<OtherBrand[]> {
  const { results } = await env.FACTORY.prepare("SELECT brand_id, name, domain FROM brands WHERE brand_id != ?1").bind(brandId ?? "").all<OtherBrand>();
  return results;
}

export async function fastSealZip(env: Pick<Env, "FACTORY" | "ARTIFACTS">, input: FastSealInput): Promise<FastSealResult> {
  const root = templateZipRoot(readZip(input.zip));
  try {
    detectTemplateZip(root);
  } catch (error) {
    throw new InputError("needs_build", error instanceof Error ? error.message : "Upload the built dist folder");
  }
  // One file map is linted, extracted from, hashed and stored.
  const { files } = normalizeRoot(root);
  let zip: Uint8Array;
  try {
    zip = assembleZip(files);
    readZip(zip);
  } catch (error) {
    const rejected = limitRejection(error);
    if (rejected) return answer("rejected", { issues: rejected.issues });
    throw error;
  }

  const report = checkTemplate(files, { otherBrands: await denyList(env, input.brand_id), directCta: true, strictLinks: input.expected_brand_name !== undefined });
  const issues = report.issues.filter((issue) => issue.severity === "error").map(toIssue);
  if (input.expected_brand_name !== undefined) issues.push(...fastBrandIssues(files, input.expected_brand_name));
  const warnings = report.issues.filter((issue) => issue.severity === "warning").map(toIssue);
  if (issues.length > 0) return answer("rejected", { issues, warnings });
  if (input.published_hosts) {
    const unreachable = await fastExternalLinkIssues(files, input.published_hosts);
    if (unreachable.length > 0) return answer("rejected", { issues: unreachable, warnings });
  }

  const sha256 = await sha256Hex(zip);
  const existing = await storedBySha(env, sha256);
  if (existing && existing.status !== "sealed" && !TAKEABLE.has(existing.status)) return answer("awaiting_approval");
  if (existing?.status === "sealed" && existing.seal_mode !== "fast") return answer("already_reviewed");
  if (warnings.length > 0 && !input.confirm_warnings) return answer("needs_confirmation", { warnings });
  if (existing?.status === "sealed") return answer("reused", { template_version_id: existing.template_version_id, warnings });

  const now = new Date().toISOString();
  // A random id cannot meet a template id that staff chose. Each ZIP is version 1 of its own template; sha256 is UNIQUE.
  const id = crypto.randomUUID().replaceAll("-", "");
  const template_id = `fast-${id}`;
  const template_version_id = existing?.template_version_id ?? `tv_${template_id}_v1`;
  const textDefaults = JSON.stringify(extractTextDefaults(files));
  const themeVars = JSON.stringify(extractThemeVars(files));
  const after = JSON.stringify({ sha256, domain: input.domain, warnings: warnings.map((issue) => issue.rule) });
  try {
    if (existing) {
      // The same bytes are already in R2 under the queued row's key. Each statement is guarded on the row's state, so a
      // row that changed since it was read leaves the batch without effect.
      const moved = (n: number) => `EXISTS (SELECT 1 FROM template_versions WHERE template_version_id = ?1 AND template_id = ?${n})`;
      const results = await env.FACTORY.batch([
        env.FACTORY.prepare(`INSERT INTO templates (template_id, name, framework, created_by, created_at, archived_at) SELECT ?1, ?2, ?3, ?4, ?5, ?5
            WHERE EXISTS (SELECT 1 FROM template_versions WHERE template_version_id = ?6 AND status = ?7)`)
          .bind(template_id, `Fast: ${input.domain} ${id.slice(0, 8)}`, detectFramework(files), input.sealed_by, now, template_version_id, existing.status),
        env.FACTORY.prepare(`UPDATE template_versions SET template_id = ?2, version = 1, status = 'sealed', seal_mode = 'fast', sealed_by = ?3, sealed_at = ?4,
            text_defaults_json = ?5, theme_vars_json = ?6
          WHERE template_version_id = ?1 AND status = ?7 AND EXISTS (SELECT 1 FROM templates WHERE template_id = ?2)`)
          .bind(template_version_id, template_id, input.sealed_by, now, textDefaults, themeVars, existing.status),
        env.FACTORY.prepare(`INSERT INTO certifications (template_version_id, check_name, result, details_json, artifact_r2_key, created_at)
            SELECT ?1, 'lint', 'pass', ?2, NULL, ?3 WHERE ${moved(4)}`)
          .bind(template_version_id, JSON.stringify({ seal_mode: "fast", warning_issues: warnings }), now, template_id),
        env.FACTORY.prepare(`INSERT INTO audit_log (actor_id, actor_role, action, entity_type, entity_id, before_json, after_json, created_at)
            SELECT ?2, 'owner', 'template.fast_seal', 'template_version', ?1, ?3, ?4, ?5 WHERE ${moved(6)}`)
          .bind(template_version_id, input.sealed_by, JSON.stringify({ template_id: existing.template_id, status: existing.status }), after, now, template_id),
        // The old template keeps its other versions; with none left it is archived like any fast template.
        env.FACTORY.prepare(`UPDATE templates SET archived_at = ?2 WHERE template_id = ?1 AND archived_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM template_versions WHERE template_id = ?1)`).bind(existing.template_id, now),
      ]);
      if (results[1]!.meta.changes !== 1) throw new Error("fast_take_raced");
    } else {
      const r2_key = `templates/fast/${sha256}.zip`;
      await env.ARTIFACTS.put(r2_key, zip, { httpMetadata: { contentType: "application/zip" } });
      await env.FACTORY.batch([
        env.FACTORY.prepare("INSERT INTO templates (template_id, name, framework, created_by, created_at, archived_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)")
          .bind(template_id, `Fast: ${input.domain} ${id.slice(0, 8)}`, detectFramework(files), input.sealed_by, now),
        env.FACTORY.prepare(`INSERT INTO template_versions
            (template_version_id, template_id, version, sha256, r2_key, status, sealed_by, sealed_at, seal_mode, created_by, created_at,
             text_defaults_json, submitted_by_key_id, submitted_by_label, theme_vars_json)
          VALUES (?1, ?2, 1, ?3, ?4, 'sealed', ?5, ?6, 'fast', ?5, ?6, ?7, NULL, ?8, ?9)`)
          .bind(template_version_id, template_id, sha256, r2_key, input.sealed_by, now, textDefaults, input.label, themeVars),
        env.FACTORY.prepare("INSERT INTO certifications (template_version_id, check_name, result, details_json, artifact_r2_key, created_at) VALUES (?1, 'lint', 'pass', ?2, NULL, ?3)")
          .bind(template_version_id, JSON.stringify({ seal_mode: "fast", warning_issues: warnings }), now),
        env.FACTORY.prepare(`INSERT INTO audit_log (actor_id, actor_role, action, entity_type, entity_id, before_json, after_json, created_at)
          VALUES (?1, 'owner', 'template.fast_seal', 'template_version', ?2, NULL, ?3, ?4)`)
          .bind(input.sealed_by, template_version_id, after, now),
      ]);
    }
  } catch (error) {
    // Another request sealed the same bytes first: use its version.
    const raced = await storedBySha(env, sha256);
    if (raced?.status === "sealed" && raced.seal_mode === "fast") return answer("reused", { template_version_id: raced.template_version_id, warnings });
    if (raced) return answer(raced.status === "sealed" ? "already_reviewed" : "awaiting_approval");
    throw error;
  }
  return answer("sealed", { template_version_id, warnings });
}
