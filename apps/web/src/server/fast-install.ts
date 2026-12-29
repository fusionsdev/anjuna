/**
 * POST /api/brands/fast-install (Fast Mode, owner only): one multipart submit of a built ZIP with a domain, name and keyword.
 * Order: CSRF and role, fields, brand lookup, zone check, fast seal (template MCP), draft or replacement revision, second lint, install.
 * Nothing is written before the seal, and a repeated submit of the same bytes reuses the sealed version.
 */
import { BrandProfile, FastInstallFields, FastInstallResponse, FastSealResult, withTextDefaults, withThemeVars, type AdminRequestContext } from "@anjuna/contracts";
import { effectiveThemeVarsSql } from "@anjuna/factory-db";
import { DraftDomain } from "../shared/wizard.js";
import { sessionWriteAllowed } from "./api-v1.js";
import type { Env } from "./env.js";
import { createDraft, startInstall, storedProfile } from "./lifecycle.js";
import { authorizePanel } from "./panel-roles.js";
import { readZone } from "./wizard.js";
import { readZipForm } from "./zip-form.js";

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});
const ROUTE = "/api/brands/fast-install";
const Fields = FastInstallFields.extend({ domain: DraftDomain });

interface ExistingBrand {
  brand_id: string; name: string; keyword_default: string | null; status: string; current_revision_id: string | null;
  revision_id: string; revision: number; config_json: string; form_artifact_id: string; template_version_id: string; seal_mode: string; /** An install runs, or one succeeded before ('rolled_back' is a failed install after its compensation): a brand that was live keeps its ZIP even after a rollback. */
  active: number;
}

/** A never-live Fast Mode brand whose ZIP may be replaced; any other brand on the domain is a conflict. */
const replaceable = (row: ExistingBrand): boolean =>
  (row.status === "draft" || row.status === "failed") && row.current_revision_id === null && row.seal_mode === "fast" && row.active === 0;

async function existingBrand(env: Env, domain: string): Promise<{ brand_id: string; replace: ExistingBrand | null } | null> {
  const brand = await env.FACTORY.prepare("SELECT brand_id FROM brands WHERE domain = ?1").bind(domain).first<{ brand_id: string }>();
  if (!brand) return null;
  const row = await env.FACTORY.prepare(`SELECT b.brand_id, b.name, b.keyword_default, b.status, b.current_revision_id,
      r.revision_id, r.revision, r.config_json, r.form_artifact_id, r.template_version_id, v.seal_mode,
      EXISTS(SELECT 1 FROM installs i WHERE i.brand_id = b.brand_id AND (i.status IN ('queued','running') OR (i.kind = 'install' AND i.status = 'ready'))) AS active
    FROM brands b JOIN brand_revisions r ON r.brand_id = b.brand_id JOIN template_versions v ON v.template_version_id = r.template_version_id
    WHERE b.brand_id = ?1 ORDER BY r.revision DESC LIMIT 1`).bind(brand.brand_id).first<ExistingBrand>();
  return { brand_id: brand.brand_id, replace: row && replaceable(row) ? row : null };
}

/** The profile of a replacement: the submitted contact, or none, over the other groups the brand already had. */
function replacedProfile(configJson: string, contact: FastInstallFields["contact"]): BrandProfile | undefined {
  const { contact: _old, ...rest } = storedProfile(configJson) ?? {};
  const profile = BrandProfile.parse({ ...rest, ...(contact ? { contact } : {}) });
  return Object.keys(profile).length > 0 ? profile : undefined;
}

/**
 * A new revision with the new ZIP. The failed revision stays as it is, because its install receipts describe its own bytes.
 * Every statement is gated on the state read before the seal; a brand that changed since is left untouched.
 */
async function addReplacement(env: Env, ctx: AdminRequestContext, brand: ExistingBrand, fields: FastInstallFields, versionId: string): Promise<string | null> {
  const template = await env.FACTORY.prepare(`SELECT text_defaults_json, ${effectiveThemeVarsSql("template_versions")} AS theme_vars_json
    FROM template_versions WHERE template_version_id = ?1 AND status = 'sealed' AND seal_mode = 'fast'`).bind(versionId)
    .first<{ text_defaults_json: string | null; theme_vars_json: string | null }>();
  if (!template) return null;
  const stored = JSON.parse(brand.config_json) as Record<string, unknown>;
  // Text defaults and theme map belong to the old ZIP.
  for (const key of ["profile", "text_defaults", "theme_vars"]) delete stored[key];
  const profile = replacedProfile(brand.config_json, fields.contact);
  const base = JSON.stringify({ ...stored, direct_form: true, keyword_default: fields.keyword_default, ...(profile ? { profile } : {}) });
  const config = withThemeVars(withTextDefaults(base, template.text_defaults_json), template.theme_vars_json);
  const revision = brand.revision + 1;
  const revisionId = `${brand.brand_id}_rev_${revision}`;
  const now = new Date().toISOString();
  const gate = `EXISTS (SELECT 1 FROM brands b WHERE b.brand_id = ?1 AND b.status IN ('draft','failed') AND b.current_revision_id IS NULL AND b.name = ?5 AND b.keyword_default IS ?6)
    AND (SELECT r.revision_id FROM brand_revisions r WHERE r.brand_id = ?1 ORDER BY r.revision DESC LIMIT 1) = ?2
    AND EXISTS (SELECT 1 FROM brand_revisions r WHERE r.revision_id = ?2 AND r.config_json = ?3 AND r.template_version_id = ?4)
    AND NOT EXISTS (SELECT 1 FROM installs WHERE brand_id = ?1 AND (status IN ('queued','running') OR (kind = 'install' AND status = 'ready')))`;
  const gateArgs = [brand.brand_id, brand.revision_id, brand.config_json, brand.template_version_id, brand.name, brand.keyword_default] as const;
  // The insert claims; the brand and audit statements run only when the statement before them changed a row.
  const [claim] = await env.FACTORY.batch([
    env.FACTORY.prepare(`INSERT INTO brand_revisions (revision_id,brand_id,revision,template_version_id,form_artifact_id,config_json,created_by,created_at)
      SELECT ?7,?1,?8,?9,?10,?11,?12,?13 WHERE ${gate}`).bind(...gateArgs, revisionId, revision, versionId, brand.form_artifact_id, config, ctx.actor_id, now),
    env.FACTORY.prepare(`UPDATE brands SET name = ?2, keyword_default = ?3, updated_at = ?4 WHERE brand_id = ?1 AND changes() = 1`)
      .bind(brand.brand_id, fields.name, fields.keyword_default, now),
    env.FACTORY.prepare(`INSERT INTO audit_log (actor_id,actor_role,action,entity_type,entity_id,after_json,created_at)
      SELECT ?1,?2,'brand.fast_replace','brand',?3,?4,?5 WHERE changes() = 1`).bind(ctx.actor_id, ctx.actor_role, brand.brand_id, JSON.stringify({ revision_id: revisionId, template_version_id: versionId }), now),
  ]);
  return claim!.meta.changes === 1 ? revisionId : null;
}

/** Removes the revision this request added, and its brand when the request created it, unless an install took the revision. */
async function withdraw(env: Env, ctx: AdminRequestContext, brandId: string, revisionId: string, fields: FastInstallFields, replaced: ExistingBrand | null): Promise<void> {
  await env.FACTORY.batch([
    env.FACTORY.prepare("DELETE FROM brand_revisions WHERE revision_id = ?1 AND NOT EXISTS (SELECT 1 FROM installs WHERE to_revision_id = ?1 OR from_revision_id = ?1)").bind(revisionId),
    env.FACTORY.prepare(`INSERT INTO audit_log (actor_id,actor_role,action,entity_type,entity_id,after_json,created_at)
      SELECT ?1,?2,'brand.fast_withdraw','brand',?3,?4,?5 WHERE changes() = 1`).bind(ctx.actor_id, ctx.actor_role, brandId, JSON.stringify({ revision_id: revisionId }), new Date().toISOString()),
    ...(replaced
      // The replacement renamed the brand; its old revision gets the old name and keyword back unless someone edited them since.
      ? [env.FACTORY.prepare("UPDATE brands SET name = ?2, keyword_default = ?3 WHERE brand_id = ?1 AND name = ?4 AND keyword_default IS ?5 AND NOT EXISTS (SELECT 1 FROM brand_revisions WHERE revision_id = ?6)")
        .bind(brandId, replaced.name, replaced.keyword_default, fields.name, fields.keyword_default, revisionId)]
      : [env.FACTORY.prepare("DELETE FROM brands WHERE brand_id = ?1 AND status = 'draft' AND NOT EXISTS (SELECT 1 FROM brand_revisions WHERE brand_id = ?1) AND NOT EXISTS (SELECT 1 FROM installs WHERE brand_id = ?1)").bind(brandId)]),
  ]);
}

async function fastSeal(env: Env, ctx: AdminRequestContext, label: string, input: { file: File; domain: string; brand_id: string | null; confirm: boolean; expectedBrandName?: string; checkExternalLinks?: boolean }): Promise<FastSealResult | Response> {
  const unavailable = () => json(502, { error: "fast_seal_unavailable", message: "Template MCP did not answer the Fast Mode request" });
  if (!env.TEMPLATE_MCP) return unavailable();
  // Rebuilt, so identity never comes from the browser.
  const payload = new FormData();
  payload.set("file", input.file);
  payload.set("domain", input.domain);
  payload.set("brand_id", input.brand_id ?? "");
  payload.set("confirm_warnings", input.confirm ? "1" : "");
  payload.set("sealed_by", ctx.actor_id);
  payload.set("label", label);
  if (input.expectedBrandName !== undefined) payload.set("expected_brand_name", input.expectedBrandName);
  if (input.checkExternalLinks) payload.set("check_external_links", "1");
  let response: Response;
  try {
    response = await env.TEMPLATE_MCP.fetch(new Request("https://template-mcp/fast-seal-zip", { method: "POST", body: payload }));
  } catch {
    return unavailable();
  }
  const body = await response.json().catch(() => null);
  if (response.status === 422) return json(422, body ?? { error: "invalid" });
  const parsed = FastSealResult.safeParse(body);
  return response.ok && parsed.success ? parsed.data : unavailable();
}

async function fastInstall(request: Request, env: Env, ctx: AdminRequestContext, email: string): Promise<Response> {
  let form: FormData;
  try {
    form = await readZipForm(request);
  } catch (error) {
    return json(422, { error: "invalid", message: error instanceof Error ? error.message : "Invalid ZIP upload" });
  }
  const text = (key: string) => { const value = form.get(key); return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined; };
  const contact = Object.fromEntries((["phone", "address", "email"] as const).flatMap((key) => { const value = text(key); return value ? [[key, value]] : []; }));
  const parsed = Fields.safeParse({
    domain: text("domain") ?? "", name: text("name") ?? "", keyword_default: text("keyword_default") ?? "",
    ...(Object.keys(contact).length > 0 ? { contact } : {}),
  });
  if (!parsed.success) return json(422, { error: "invalid", issues: parsed.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })) });

  return installFastTemplate(request.url, env, ctx, email, parsed.data, {
    file: form.get("file") as File, confirm: form.get("confirm_warnings") === "1",
  });
}

/** Shared installation after the panel session or the private MCP service has authorized the caller. */
export async function installFastTemplate(requestUrl: string, env: Env, ctx: AdminRequestContext, label: string, fields: FastInstallFields, source: {
  file: File;
  confirm: boolean;
  importedVersionId?: string;
}): Promise<Response> {

  const existing = await existingBrand(env, fields.domain);
  const conflict = (brandId: string) => json(409, { error: "conflict", brand_id: brandId, message: "Domain is already registered" });
  if (existing && !existing.replace) return conflict(existing.brand_id);

  const read = await readZone(env, { domain: fields.domain, ...(existing ? { brand_id: existing.brand_id } : {}) });
  if (!read.ok) return read.response;
  if (!read.zone.zone_active || read.zone.conflicting_records.length > 0) return json(422, { error: "zone_not_ready", zone: read.zone });

  const input = {
    file: source.file, domain: fields.domain, confirm: source.confirm,
    ...(source.importedVersionId ? { expectedBrandName: fields.name } : {}),
  };
  const sealed = await fastSeal(env, ctx, label, { ...input, brand_id: existing?.brand_id ?? null, checkExternalLinks: source.importedVersionId !== undefined });
  if (sealed instanceof Response) return sealed;
  if (sealed.status === "rejected") return json(422, { error: "template_rejected", issues: sealed.issues, warnings: sealed.warnings });
  if (sealed.status === "needs_confirmation") return json(409, { error: "confirm_warnings", warnings: sealed.warnings });
  if (sealed.status === "already_reviewed" || sealed.status === "awaiting_approval") return json(409, { error: `template_${sealed.status}` });
  const versionId = sealed.template_version_id;
  if (!versionId) return json(502, { error: "fast_seal_unavailable", message: "Template MCP sealed no version" });
  if (source.importedVersionId && source.importedVersionId !== versionId) return json(409, { error: "fast_import_version_changed" });

  let brandId: string;
  let revisionId: string;
  if (existing?.replace) {
    const added = await addReplacement(env, ctx, existing.replace, fields, versionId);
    if (!added) return conflict(existing.brand_id);
    brandId = existing.brand_id;
    revisionId = added;
  } else {
    const created = await createDraft(new Request(requestUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ domain: fields.domain, name: fields.name, keyword_default: fields.keyword_default, template_version_id: versionId, ...(fields.contact ? { profile: { contact: fields.contact } } : {}) }),
    }), env, ctx, { fast: true });
    if (created.status !== 201) {
      const raced = created.status === 409 ? await existingBrand(env, fields.domain) : null;
      return raced ? conflict(raced.brand_id) : created;
    }
    const body = await created.json() as { brand: { brand_id: string }; revision: { revision_id: string } };
    brandId = body.brand.brand_id;
    revisionId = body.revision.revision_id;
  }

  // The seal read the deny list before this brand row existed, so two submits at once could each name the other's domain.
  // Both rows are stored by now: the same lint again sees every brand, and a ZIP that fails it is withdrawn uninstalled.
  const recheck = await fastSeal(env, ctx, label, { ...input, brand_id: brandId, confirm: true });
  if (recheck instanceof Response || recheck.template_version_id !== versionId) {
    await withdraw(env, ctx, brandId, revisionId, fields, existing?.replace ?? null);
    if (recheck instanceof Response) return recheck;
    if (recheck.status === "rejected") return json(422, { error: "template_rejected", issues: recheck.issues, warnings: recheck.warnings });
    return json(502, { error: "fast_seal_unavailable", message: "The sealed version changed before the install" });
  }

  const started = await startInstall(new Request(requestUrl, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision_id: revisionId }),
  }), env, ctx, brandId);
  const body = await started.json().catch(() => null) as Record<string, unknown> | null;
  if (started.status !== 201) return json(started.status, { ...body, brand_id: brandId });
  return json(201, FastInstallResponse.parse({ brand_id: brandId, install_id: body?.install_id }));
}

export async function handleFastInstallRoute(request: Request, env: Env, path: string, ctx: AdminRequestContext, email: string): Promise<Response | undefined> {
  if (path !== ROUTE || request.method !== "POST") return undefined;
  if (!sessionWriteAllowed(request, env)) return json(403, { error: "cross_origin" });
  if (!authorizePanel("fastInstall", ctx.actor_role).ok) return json(403, { error: "forbidden_role", required_role: "owner" });
  return fastInstall(request, env, ctx, email);
}
