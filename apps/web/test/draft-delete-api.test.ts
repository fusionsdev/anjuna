import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { call, resetState, sessions, setupDatabases } from "./helpers";

const NOW = "2026-12-03T00:00:00.000Z";
let owner: string;
let employee: string;
let seq = 0;

beforeAll(setupDatabases, 60_000);
beforeEach(async () => {
  resetState();
  owner = await sessions.owner();
  employee = await sessions.employee();
  await env.FACTORY.batch([
    env.FACTORY.prepare("INSERT OR IGNORE INTO templates (template_id,name,framework,created_by,created_at) VALUES ('tpl-del','Del','astro','owner',?1)").bind(NOW),
    env.FACTORY.prepare("INSERT OR IGNORE INTO template_versions (template_version_id,template_id,version,sha256,r2_key,status,sealed_by,sealed_at,created_by,created_at) VALUES ('tv-del','tpl-del',1,'sha-del','k','sealed','owner',?1,'owner',?1)").bind(NOW),
    env.FACTORY.prepare("INSERT OR IGNORE INTO form_artifacts (form_artifact_id,git_sha,r2_key,manifest_sha256,payload_version,bundle_form_version,created_at) VALUES ('fa-del','abcdef2','forms/fa-del','m','2026-01','form@abcdef2',?1)").bind(NOW),
  ]);
});

async function draft(domain = `del-${++seq}.example`): Promise<string> {
  const response = await call("/api/brands/drafts", { cookie: owner, method: "POST", body: { domain, name: "Del Brand", keyword_default: "Quick Loan", template_version_id: "tv-del" } });
  expect(response.status).toBe(201);
  return (await response.json() as { brand: { brand_id: string } }).brand.brand_id;
}
const remove = (brandId: string, cookie = owner) => call(`/api/brands/${brandId}/draft`, { cookie, method: "DELETE" });
const rows = async (table: string, brandId: string) => (await env.FACTORY.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE brand_id = ?1`).bind(brandId).first<{ n: number }>())!.n;

describe("DELETE /api/brands/:id/draft", () => {
  it("removes the draft with its rows, audits it and frees the domain", async () => {
    const domain = `del-free-${++seq}.example`;
    const brandId = await draft(domain);
    const other = await draft();
    await env.FACTORY.batch([
      env.FACTORY.prepare("INSERT INTO brand_assets (brand_id,kind,content_type,byte_length,sha256,body_base64,updated_by,updated_at) VALUES (?1,'logo','image/png',1,?2,'AA==','owner',?3)").bind(brandId, "a".repeat(64), NOW),
      env.FACTORY.prepare("INSERT INTO brand_checklist (brand_id,item,evidence_json,confirmed_by,confirmed_role,confirmed_at) VALUES (?1,'final_url','{}','owner','owner',?2)").bind(brandId, NOW),
    ]);
    await env.FACTORY.prepare("INSERT INTO ads_account_events (event_id,brand_id,type,occurred_at,created_by,created_role,created_at) VALUES (?1,?1,'other',?2,'owner','owner',?2)").bind(brandId, NOW).run();
    const response = await remove(brandId);
    expect([response.status, await response.json()]).toEqual([200, { ok: true, brand_id: brandId }]);
    for (const table of ["brands", "brand_revisions", "brand_assets", "brand_checklist", "ads_account_events"]) expect(await rows(table, brandId)).toBe(0);
    expect([await rows("brands", other), await rows("brand_revisions", other)]).toEqual([1, 1]);
    const audit = (await env.FACTORY.prepare("SELECT actor_role, before_json FROM audit_log WHERE action = 'brand.draft_delete' AND entity_id = ?1").bind(brandId).first<{ actor_role: string; before_json: string }>())!;
    expect(audit.actor_role).toBe("owner");
    expect(JSON.parse(audit.before_json)).toEqual({ name: "Del Brand", domain, keyword_default: "Quick Loan", status: "draft", template_version_id: "tv-del" });
    await draft(domain);
    expect((await remove(brandId)).status).toBe(404);
  });

  it("refuses an employee", async () => {
    const brandId = await draft();
    expect((await remove(brandId, employee)).status).toBe(403);
    expect(await rows("brands", brandId)).toBe(1);
  });

  it.each(["live", "failed", "paused", "retired", "installing"])("refuses a %s brand and keeps every row", async (status) => {
    const brandId = await draft();
    await env.FACTORY.prepare("UPDATE brands SET status = ?2 WHERE brand_id = ?1").bind(brandId, status).run();
    const response = await remove(brandId);
    expect([response.status, (await response.json() as { error: string }).error]).toEqual([409, "draft_not_deletable"]);
    expect([await rows("brands", brandId), await rows("brand_revisions", brandId)]).toEqual([1, 1]);
    expect(await env.FACTORY.prepare("SELECT 1 AS n FROM audit_log WHERE action = 'brand.draft_delete' AND entity_id = ?1").bind(brandId).first()).toBeNull();
  });

  it.each(["queued", "running", "failed", "ready"])("refuses a draft with a %s install", async (status) => {
    const brandId = await draft();
    await env.FACTORY.prepare("INSERT INTO installs (install_id,brand_id,kind,status,to_revision_id,started_by,started_role,started_at) VALUES (?1,?2,'install',?3,?4,'owner','owner',?5)").bind(`ins-${brandId}`, brandId, status, `${brandId}_rev_1`, NOW).run();
    expect((await remove(brandId)).status).toBe(409);
    expect([await rows("brands", brandId), await rows("brand_revisions", brandId)]).toEqual([1, 1]);
  });

  it("the brand list says whether any install exists, also one it cannot read", async () => {
    const clean = await draft();
    const broken = await draft();
    await env.FACTORY.prepare("INSERT INTO installs (install_id,brand_id,kind,status,to_revision_id,started_by,started_role,started_at) VALUES (?1,?2,'install','failed',?3,'owner','owner','bad-date')").bind(`ins-${broken}`, broken, `${broken}_rev_1`).run();
    const { brands } = await (await call("/api/lifecycle/brands", { cookie: owner })).json() as { brands: Array<{ brand_id: string; latest_install: unknown; has_installs: boolean }> };
    const of = (id: string) => { const row = brands.find((b) => b.brand_id === id)!; return [row.latest_install, row.has_installs]; };
    expect(of(clean)).toEqual([null, false]);
    expect(of(broken)).toEqual([null, true]);
  });
});
