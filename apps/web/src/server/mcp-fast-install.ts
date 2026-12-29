import { McpFastInstallRequest, TEMPLATE_ZIP_LIMITS, VERIFIED_MCP_BUILDER_HEADER } from "@anjuna/contracts";
import type { Env } from "./env.js";
import { installFastTemplate } from "./fast-install.js";

const json = (status: number, body: unknown): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** Private binding only. Reauthorize the delegated install credential on every call. */
export async function handleMcpFastInstallRequest(request: Request, env: Env): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method !== "POST" || (path !== "/authorize" && path !== "/install")) return json(404, { error: "not_found" });
  const keyId = request.headers.get(VERIFIED_MCP_BUILDER_HEADER);
  if (!keyId || keyId.length > 64) return json(403, { error: "fast_install_forbidden" });
  const key = await env.FACTORY.prepare("SELECT label, created_by FROM builder_keys WHERE key_id = ?1 AND fast_install = 1 AND revoked_at IS NULL")
    .bind(keyId).first<{ label: string; created_by: string }>();
  const owner = key ? await env.AUTH.prepare(`SELECT "role", "banned" FROM "user" WHERE "id" = ?1`)
    .bind(key.created_by).first<{ role: string; banned: number | null }>() : null;
  if (!key || owner?.role !== "owner" || owner.banned) return json(403, { error: "fast_install_forbidden" });
  if (path === "/authorize") return new Response(null, { status: 204 });

  const parsed = McpFastInstallRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json(422, { error: "invalid", issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) });
  const { import_id, keyword_default, contact, confirm_warnings } = parsed.data;
  const imported = await env.FACTORY.prepare(`SELECT i.domain, i.brand_name, v.template_version_id, v.r2_key, v.sha256
    FROM fast_template_imports i JOIN template_versions v ON v.template_version_id = i.template_version_id
    WHERE i.import_id = ?1 AND i.builder_key_id = ?2 AND v.status = 'sealed' AND v.seal_mode = 'fast'`)
    .bind(import_id, keyId).first<{ domain: string; brand_name: string; template_version_id: string; r2_key: string; sha256: string }>();
  if (!imported) return json(404, { error: "fast_import_not_found" });
  if (!env.ARTIFACTS) return json(503, { error: "fast_install_unavailable" });
  const zip = await env.ARTIFACTS.get(imported.r2_key);
  if (!zip || zip.size === 0 || zip.size > TEMPLATE_ZIP_LIMITS.maxArchiveBytes) return json(409, { error: "fast_import_artifact_missing" });
  const bytes = await zip.arrayBuffer();
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (digest !== imported.sha256) return json(409, { error: "fast_import_artifact_changed" });

  return installFastTemplate(request.url, env, { actor_id: keyId, actor_role: "owner", request_id: `req_${crypto.randomUUID()}` }, key.label,
    { domain: imported.domain, name: imported.brand_name, keyword_default, contact }, {
      file: new File([bytes], "dist.zip", { type: "application/zip" }),
      confirm: confirm_warnings === true, importedVersionId: imported.template_version_id,
    });
}
