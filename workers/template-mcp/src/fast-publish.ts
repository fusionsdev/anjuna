import { FastInstallResponse, VERIFIED_MCP_BUILDER_HEADER, type McpFastInstallRequest } from "@anjuna/contracts";
import { InputError } from "./archive";
import type { BuilderIdentity } from "./auth";
import { normalizeRoot } from "./checker";
import type { Env } from "./env";
import { fastSealZip } from "./fast-seal";
import { assembleZip, limitRejection, readPublishedTemplate } from "./submit";
import { uniqueIssues } from "./warnings";

export async function callFastInstallPanel(env: Env, path: "/authorize" | "/install", builder: BuilderIdentity, body?: unknown): Promise<Response> {
  if (env.PANEL_INSTALL) {
    try {
      return await env.PANEL_INSTALL.fetch(new Request(`https://panel-install${path}`, {
        method: "POST", headers: { [VERIFIED_MCP_BUILDER_HEADER]: builder.keyId, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
    } catch { /* The panel may be unavailable during a rollout. */ }
  }
  return Response.json({ error: "fast_install_unavailable", message: "Anjuna's Fast Mode install service is unavailable." }, { status: 503 });
}

export async function importPublishedFast(env: Env, builder: BuilderIdentity, input: { url: string; domain: string; brand_name: string }) {
  const published = await readPublishedTemplate(input.url);
  if (!published.ok) return published.rejection;
  const { files } = normalizeRoot(published.files);
  const hosts = [new URL(input.url).host];
  if (published.source.startsWith("url:site:")) hosts.push(published.source.slice("url:site:".length));
  let sealed;
  try {
    const existing = await env.FACTORY.prepare("SELECT brand_id FROM brands WHERE domain = ?1 AND current_revision_id IS NULL AND status IN ('draft', 'failed')")
      .bind(input.domain).first<{ brand_id: string }>();
    sealed = await fastSealZip(env, {
      zip: assembleZip(files), domain: input.domain, brand_id: existing?.brand_id ?? null,
      confirm_warnings: true, sealed_by: builder.keyId, label: builder.label,
      expected_brand_name: input.brand_name, published_hosts: hosts,
    });
  } catch (error) {
    const rejected = limitRejection(error, published.warnings);
    if (rejected) return rejected;
    if (!(error instanceof InputError) || error.code !== "needs_build") throw error;
    return { status: "rejected", issues: [{ rule: "static-html", message: error.message, fix: "Publish the built static site, then submit it again." }], warnings: published.warnings };
  }
  const warnings = uniqueIssues([...published.warnings, ...sealed.warnings]);
  if (!sealed.template_version_id) {
    return { ...sealed, warnings, next_step: sealed.status === "already_reviewed" ? "This build is already sealed for the reviewed flow. Use it in the wizard." :
      sealed.status === "awaiting_approval" ? "The reviewed pipeline is still checking this build. Retry the Fast Mode import after it finishes." : "Fix the reported issues, publish again, then retry Fast Mode import." };
  }

  const versionId = sealed.template_version_id;
  // Never point an existing receipt at a new build. Publishing changed bytes creates a different receipt.
  await env.FACTORY.prepare(`INSERT INTO fast_template_imports (import_id, builder_key_id, template_version_id, domain, brand_name, created_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (builder_key_id, template_version_id, domain, brand_name) DO NOTHING`)
    .bind(`fi_${crypto.randomUUID().replaceAll("-", "")}`, builder.keyId, versionId, input.domain, input.brand_name, new Date().toISOString()).run();
  const receipt = await env.FACTORY.prepare(`SELECT import_id FROM fast_template_imports
    WHERE builder_key_id = ?1 AND template_version_id = ?2 AND domain = ?3 AND brand_name = ?4`)
    .bind(builder.keyId, versionId, input.domain, input.brand_name).first<{ import_id: string }>();
  if (!receipt) throw new Error("Fast Mode import receipt missing");
  return {
    status: "ready_to_install", ...receipt, template_version_id: versionId, domain: input.domain, brand_name: input.brand_name,
    issues: [], warnings,
    next_step: "When the user asks to install, call install_fast_template with this import_id and the brand keyword. Review any warnings with the user before confirming them.",
  };
}

export async function installPublishedFast(env: Env, builder: BuilderIdentity, input: McpFastInstallRequest) {
  const res = await callFastInstallPanel(env, "/install", builder, input);
  const body = await res.json().catch(() => null);
  const parsed = FastInstallResponse.safeParse(body);
  if (res.ok && parsed.success) {
    return { ok: true, body: { status: "install_started", ...parsed.data, dashboard_url: env.DASHBOARD_URL ? `${env.DASHBOARD_URL.replace(/\/+$/, "")}/brands/${encodeURIComponent(parsed.data.brand_id)}` : null } };
  }
  return { ok: false, body: body ?? { error: "fast_install_unavailable" } };
}
