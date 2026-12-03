/**
 * Fast Mode seal: lint one built ZIP and store it as an already sealed version (seal_mode 'fast') of its own archived
 * template. It skips screenshots, similarity and the owner's approval step; the caller (anjuna-web) allows an owner only.
 * The lint runs on every submit, before any lookup of earlier bytes, because the deny list grows with each brand.
 * No fingerprint is stored: it would block approval of a lightly edited copy of the same site.
 */
import { detectTemplateZip, templateZipRoot, type FastSealResult } from "@anjuna/contracts";
import { InputError, readZip } from "./archive";
import { sha256Hex } from "./auth";
import { checkTemplate, normalizeRoot } from "./checker";
import type { Env } from "./env";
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
}

const answer = (status: FastSealResult["status"], partial: Partial<FastSealResult> = {}): FastSealResult =>
  ({ status, template_version_id: null, issues: [], warnings: [], ...partial });

interface StoredVersion { template_version_id: string; status: string; seal_mode: string }

const storedBySha = (env: Pick<Env, "FACTORY">, sha256: string) =>
  env.FACTORY.prepare("SELECT template_version_id, status, seal_mode FROM template_versions WHERE sha256 = ?1").bind(sha256).first<StoredVersion>();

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

  const report = checkTemplate(files, { otherBrands: await denyList(env, input.brand_id), directCta: true });
  const issues = report.issues.filter((issue) => issue.severity === "error").map(toIssue);
  const warnings = report.issues.filter((issue) => issue.severity === "warning").map(toIssue);
  if (issues.length > 0) return answer("rejected", { issues, warnings });

  const sha256 = await sha256Hex(zip);
  const existing = await storedBySha(env, sha256);
  if (existing && existing.status !== "sealed") return answer("awaiting_approval");
  if (existing && existing.seal_mode !== "fast") return answer("already_reviewed");
  if (warnings.length > 0 && !input.confirm_warnings) return answer("needs_confirmation", { warnings });
  if (existing) return answer("reused", { template_version_id: existing.template_version_id, warnings });

  const now = new Date().toISOString();
  // A random id cannot meet a template id that staff chose. Each ZIP is version 1 of its own template; sha256 is UNIQUE.
  const id = crypto.randomUUID().replaceAll("-", "");
  const template_id = `fast-${id}`;
  const template_version_id = `tv_${template_id}_v1`;
  const r2_key = `templates/fast/${sha256}.zip`;
  await env.ARTIFACTS.put(r2_key, zip, { httpMetadata: { contentType: "application/zip" } });
  try {
    await env.FACTORY.batch([
      env.FACTORY.prepare("INSERT INTO templates (template_id, name, framework, created_by, created_at, archived_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)")
        .bind(template_id, `Fast: ${input.domain} ${id.slice(0, 8)}`, detectFramework(files), input.sealed_by, now),
      env.FACTORY.prepare(`INSERT INTO template_versions
          (template_version_id, template_id, version, sha256, r2_key, status, sealed_by, sealed_at, seal_mode, created_by, created_at,
           text_defaults_json, submitted_by_key_id, submitted_by_label, theme_vars_json)
        VALUES (?1, ?2, 1, ?3, ?4, 'sealed', ?5, ?6, 'fast', ?5, ?6, ?7, NULL, ?8, ?9)`)
        .bind(template_version_id, template_id, sha256, r2_key, input.sealed_by, now,
          JSON.stringify(extractTextDefaults(files)), input.label, JSON.stringify(extractThemeVars(files))),
      env.FACTORY.prepare("INSERT INTO certifications (template_version_id, check_name, result, details_json, artifact_r2_key, created_at) VALUES (?1, 'lint', 'pass', ?2, NULL, ?3)")
        .bind(template_version_id, JSON.stringify({ seal_mode: "fast", warning_issues: warnings }), now),
      env.FACTORY.prepare(`INSERT INTO audit_log (actor_id, actor_role, action, entity_type, entity_id, before_json, after_json, created_at)
        VALUES (?1, 'owner', 'template.fast_seal', 'template_version', ?2, NULL, ?3, ?4)`)
        .bind(input.sealed_by, template_version_id, JSON.stringify({ sha256, domain: input.domain, warnings: warnings.map((issue) => issue.rule) }), now),
    ]);
  } catch (error) {
    // Another request sealed the same bytes first: use its version.
    const raced = await storedBySha(env, sha256);
    if (raced?.status === "sealed" && raced.seal_mode === "fast") return answer("reused", { template_version_id: raced.template_version_id, warnings });
    if (raced) return answer(raced.status === "sealed" ? "already_reviewed" : "awaiting_approval");
    throw error;
  }
  return answer("sealed", { template_version_id, warnings });
}
