import { env } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { VERIFIED_MCP_BUILDER_HEADER } from "@anjuna/contracts";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WizardDraft } from "../src/shared/wizard";
import { handleMcpFastInstallRequest } from "../src/server/mcp-fast-install";
import { call, makeEnv, ORIGIN, resetState, sessions, setupDatabases } from "./helpers";

const NOW = "2026-12-03T00:00:00.000Z";
const FAST = "tv-fast-1";
const FAST2 = "tv-fast-2";
let owner: string;
let employee: string;
let seq = 0;
let sealCalls: FormData[];
let dispatched: Array<Record<string, unknown>>;
let zone: Record<string, unknown>;
let sealAnswer: () => Response;
let installAnswer: () => Response;

const sealed = (status: string, extra: Record<string, unknown> = {}) => () =>
  Response.json({ status, template_version_id: null, issues: [], warnings: [], ...extra });
const testEnv = () => makeEnv({
  FACTORY_WORKER: { fetch: async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/zone-check") return Response.json(zone);
    dispatched.push(await request.json());
    return installAnswer();
  } } as unknown as Fetcher,
  TEMPLATE_MCP: { fetch: async (request: Request) => {
    expect(new URL(request.url).pathname).toBe("/fast-seal-zip");
    sealCalls.push(await request.formData());
    return sealAnswer();
  } } as unknown as Fetcher,
});
const domain = () => `fastapi-${++seq}.example`;
const submit = (fields: Record<string, string>, opts: { cookie?: string; headers?: Record<string, string> } = {}) => {
  const body = new FormData();
  for (const [key, value] of Object.entries({ name: "Fast Brand", keyword_default: "Loan Options", ...fields })) body.set(key, value);
  body.set("file", new Blob(["zip bytes"]), "dist.zip");
  return call("/api/brands/fast-install", { cookie: opts.cookie ?? owner, method: "POST", body, env: testEnv(), headers: opts.headers });
};
const brandOf = (name: string) => env.FACTORY.prepare("SELECT brand_id, name, status FROM brands WHERE domain = ?1").bind(name).first<{ brand_id: string; name: string; status: string }>();
const started = async (fields: Record<string, string>) => {
  const response = await submit(fields);
  expect(response.status).toBe(201);
  return await response.json() as { brand_id: string; install_id: string };
};
/** The brand state after the install Workflow ended. */
const finish = async (brandId: string, installId: string, status: "failed" | "live") => {
  await env.FACTORY.batch([
    env.FACTORY.prepare("UPDATE installs SET status = ?2, finished_at = ?3 WHERE install_id = ?1").bind(installId, status === "live" ? "ready" : "failed", NOW),
    env.FACTORY.prepare("UPDATE brands SET status = ?2, current_revision_id = CASE WHEN ?2 = 'live' THEN ?1 || '_rev_1' END WHERE brand_id = ?1").bind(brandId, status),
  ]);
};

beforeAll(setupDatabases, 60_000);
beforeEach(async () => {
  resetState();
  owner = await sessions.owner();
  employee = await sessions.employee();
  sealCalls = [];
  dispatched = [];
  zone = { zone_active: true, zone_name: "example", nameservers: [], conflicting_records: [] };
  sealAnswer = sealed("sealed", { template_version_id: FAST });
  installAnswer = () => Response.json({ ok: true });
  const version = (id: string, template: string, mode: string) => env.FACTORY.prepare("INSERT OR IGNORE INTO template_versions (template_version_id,template_id,version,sha256,r2_key,status,sealed_by,sealed_at,seal_mode,created_by,created_at,text_defaults_json) VALUES (?1,?2,1,?1,'k','sealed','owner',?3,?4,'owner',?3,?5)")
    .bind(id, template, NOW, mode, JSON.stringify({ brand_name: `Brand ${id}`, title: `Title ${id}`, description: `About ${id}` }));
  await env.FACTORY.batch([
    ...["f1", "f2"].map((id) => env.FACTORY.prepare("INSERT OR IGNORE INTO templates (template_id,name,framework,created_by,created_at,archived_at) VALUES (?1,?1,'astro','owner',?2,?2)").bind(`tpl-${id}`, NOW)),
    // Not archived: the seal_mode filter alone must keep a fast version out of the pickers.
    env.FACTORY.prepare("INSERT OR IGNORE INTO templates (template_id,name,framework,created_by,created_at) VALUES ('tpl-open','Open','astro','owner',?1)").bind(NOW),
    env.FACTORY.prepare("INSERT OR IGNORE INTO templates (template_id,name,framework,created_by,created_at) VALUES ('tpl-rev','Reviewed','astro','owner',?1)").bind(NOW),
    version(FAST, "tpl-f1", "fast"), version(FAST2, "tpl-f2", "fast"), version("tv-fast-open", "tpl-open", "fast"), version("tv-rev", "tpl-rev", "reviewed"),
    env.FACTORY.prepare("INSERT OR IGNORE INTO form_artifacts (form_artifact_id,git_sha,r2_key,manifest_sha256,payload_version,bundle_form_version,created_at) VALUES ('fa-fast','abcdef9','forms/fa-fast','manifest','2026-01','form@abcdef9',?1)").bind(NOW),
  ]);
});

describe("POST /api/brands/fast-install", () => {
  it("refuses an employee and a cross-site request before any binding is called", async () => {
    const name = domain();
    expect((await submit({ domain: name }, { cookie: employee })).status).toBe(403);
    const sibling = await submit({ domain: name }, { headers: { "sec-fetch-site": "same-site" } });
    expect([sibling.status, await sibling.json()]).toEqual([403, { error: "cross_origin" }]);
    expect((await submit({ domain: name }, { headers: { origin: "https://evil.test" } })).status).toBe(403);
    expect([sealCalls.length, dispatched.length, await brandOf(name)]).toEqual([0, 0, null]);
    expect(ORIGIN).toBe("https://app.test");
  });

  it("seals, creates the draft without contact and starts the install", async () => {
    const name = domain();
    const { brand_id, install_id } = await started({ domain: name });
    expect(sealCalls).toHaveLength(2);
    expect([sealCalls[1]!.get("brand_id"), sealCalls[1]!.get("confirm_warnings")]).toEqual([brand_id, "1"]);
    expect(Object.fromEntries(["domain", "brand_id", "confirm_warnings", "label"].map((key) => [key, sealCalls[0]!.get(key)])))
      .toEqual({ domain: name, brand_id: "", confirm_warnings: "", label: "owner@example.test" });
    expect(await (sealCalls[0]!.get("file") as Blob).text()).toBe("zip bytes");
    expect(dispatched).toEqual([expect.objectContaining({ install_id, brand_id, revision_id: `${brand_id}_rev_1` })]);
    const revision = (await env.FACTORY.prepare("SELECT template_version_id, config_json FROM brand_revisions WHERE brand_id = ?1").bind(brand_id).first<{ template_version_id: string; config_json: string }>())!;
    expect(revision.template_version_id).toBe(FAST);
    expect(JSON.parse(revision.config_json)).toMatchObject({ keyword_default: "Loan Options", direct_form: true, text_defaults: { title: `Title ${FAST}` } });
    expect(JSON.parse(revision.config_json).profile).toBeUndefined();
  });

  it("stores contact when given and forwards the confirmation", async () => {
    const { brand_id } = await started({ domain: domain(), phone: "+1 555 0100", confirm_warnings: "1" });
    expect(sealCalls[0]!.get("confirm_warnings")).toBe("1");
    const { config_json } = (await env.FACTORY.prepare("SELECT config_json FROM brand_revisions WHERE brand_id = ?1").bind(brand_id).first<{ config_json: string }>())!;
    expect(JSON.parse(config_json).profile).toEqual({ contact: { phone: "+1 555 0100" } });
  });

  it("stops at an unready zone before the seal", async () => {
    for (const bad of [{ zone_active: false }, { conflicting_records: [{ type: "A", name: "x.example" }] }]) {
      zone = { zone_active: true, zone_name: "example", nameservers: [], conflicting_records: [], ...bad };
      const response = await submit({ domain: domain() });
      expect([response.status, (await response.json() as { error: string }).error]).toEqual([422, "zone_not_ready"]);
    }
    expect(sealCalls).toHaveLength(0);
  });

  it.each<[string, () => Response, number, string]>([
    ["rejected", sealed("rejected", { issues: [{ rule: "cta", message: "m", fix: "f" }] }), 422, "template_rejected"],
    ["needs confirmation", sealed("needs_confirmation", { warnings: [{ rule: "pii", message: "m", fix: "f" }] }), 409, "confirm_warnings"],
    ["already reviewed", sealed("already_reviewed"), 409, "template_already_reviewed"],
    ["awaiting approval", sealed("awaiting_approval"), 409, "template_awaiting_approval"],
    ["an older template MCP", () => Response.json({ error: "not_found" }, { status: 404 }), 502, "fast_seal_unavailable"],
    ["a bad ZIP", () => Response.json({ error: "needs_build" }, { status: 422 }), 422, "needs_build"],
  ])("creates no brand when the seal answers %s", async (_name, answer, status, error) => {
    sealAnswer = answer;
    const name = domain();
    const response = await submit({ domain: name });
    expect([response.status, (await response.json() as { error: string }).error]).toEqual([status, error]);
    expect([await brandOf(name), dispatched.length]).toEqual([null, 0]);
  });

  it("answers 422 for bad fields and calls nothing", async () => {
    const bad: Array<Record<string, string>> = [{ domain: "www.bad.example" }, { domain: domain(), keyword_default: "" }, { domain: domain(), name: "" }, { domain: domain(), email: "not an email" }];
    for (const fields of bad) {
      expect((await submit(fields)).status).toBe(422);
    }
    expect([sealCalls.length, dispatched.length]).toEqual([0, 0]);
  });

  it("answers 409 with the brand id while the install runs and once the brand is live", async () => {
    const name = domain();
    const { brand_id, install_id } = await started({ domain: name });
    expect(await (await submit({ domain: name })).json()).toMatchObject({ error: "conflict", brand_id });
    await finish(brand_id, install_id, "live");
    const response = await submit({ domain: name });
    expect([response.status, await response.json()]).toEqual([409, expect.objectContaining({ brand_id })]);
    expect(sealCalls).toHaveLength(2);
  });

  it("returns the brand id when the install dispatch fails", async () => {
    installAnswer = () => Response.json({ message: "down" }, { status: 503 });
    const name = domain();
    const response = await submit({ domain: name });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: "factory_dispatch_failed", brand_id: (await brandOf(name))!.brand_id });
  });

  it("replaces the ZIP of a failed first install in a new revision, and the old install cannot be retried", async () => {
    const name = domain();
    const first = await started({ domain: name, phone: "+1 555 0100" });
    await finish(first.brand_id, first.install_id, "failed");
    sealAnswer = sealed("sealed", { template_version_id: FAST2 });
    const second = await started({ domain: name, name: "Renamed Brand" });
    expect(second.brand_id).toBe(first.brand_id);
    expect(sealCalls[2]!.get("brand_id")).toBe(first.brand_id);
    expect(dispatched[1]).toMatchObject({ revision_id: `${first.brand_id}_rev_2` });
    const { results } = await env.FACTORY.prepare("SELECT revision, template_version_id, config_json FROM brand_revisions WHERE brand_id = ?1 ORDER BY revision").bind(first.brand_id).all<{ revision: number; template_version_id: string; config_json: string }>();
    expect(results.map((r) => r.template_version_id)).toEqual([FAST, FAST2]);
    expect(JSON.parse(results[1]!.config_json)).toMatchObject({ direct_form: true, text_defaults: { title: `Title ${FAST2}` } });
    expect(JSON.parse(results[1]!.config_json).profile).toBeUndefined();
    expect((await brandOf(name))!.name).toBe("Renamed Brand");
    await finish(first.brand_id, second.install_id, "failed");
    expect((await call(`/api/installs/${first.install_id}/retry`, { cookie: owner, method: "POST", body: {}, env: testEnv() })).status).toBe(409);
    expect((await call(`/api/installs/${second.install_id}/retry`, { cookie: owner, method: "POST", body: {}, env: testEnv() })).status).toBe(201);
  });
});

describe("MCP Fast Mode installation", () => {
  const post = (keyId: string, body: unknown, path = "/install") => handleMcpFastInstallRequest(new Request(`https://panel-install${path}`, {
    method: "POST", headers: { [VERIFIED_MCP_BUILDER_HEADER]: keyId, "content-type": "application/json" }, body: JSON.stringify(body),
  }), testEnv());
  const recordImport = async () => {
    const host = domain();
    const versionId = `tv_imported_${seq}`;
    const importId = `fi_${seq}`;
    const keyId = `bk_${seq}`;
    const creator = (await env.AUTH.prepare(`SELECT "id" FROM "user" WHERE "email" = 'owner@example.test'`).first<{ id: string }>())!.id;
    const r2Key = `templates/fast/${seq}.zip`;
    const content = `frozen build version ${seq}`;
    await env.ARTIFACTS.put(r2Key, content);
    await env.FACTORY.batch([
      env.FACTORY.prepare("INSERT INTO builder_keys (key_id,label,key_hash,created_by,created_at,fast_install) VALUES (?1,'Fast Bolt',?2,?3,?4,1)").bind(keyId, createHash("sha256").update(keyId).digest("hex"), creator, NOW),
      env.FACTORY.prepare("INSERT INTO template_versions (template_version_id,template_id,version,sha256,r2_key,status,sealed_by,sealed_at,seal_mode,created_by,created_at) VALUES (?1,'tpl-f1',?2,?3,?4,'sealed',?5,?6,'fast',?5,?6)")
        .bind(versionId, seq + 10, createHash("sha256").update(content).digest("hex"), r2Key, keyId, NOW),
      env.FACTORY.prepare("INSERT INTO fast_template_imports (import_id,builder_key_id,template_version_id,domain,brand_name,created_at) VALUES (?1,?2,?3,?4,'Fast Brand',?5)").bind(importId, keyId, versionId, host, NOW),
    ]);
    sealAnswer = sealed("reused", { template_version_id: versionId });
    return { host, versionId, keyId, r2Key, content, input: { import_id: importId, keyword_default: "Funding Options" } };
  };

  it("installs only the pinned bytes and checks them again with the imported brand name", async () => {
    const data = await recordImport();
    const response = await post(data.keyId, data.input);
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(dispatched).toEqual([expect.objectContaining(result)]);
    expect(sealCalls.map((form) => form.get("expected_brand_name"))).toEqual(["Fast Brand", "Fast Brand"]);
    expect(sealCalls[0]!.get("check_external_links")).toBe("1");
    expect(await (sealCalls[0]!.get("file") as Blob).text()).toBe(data.content);
    expect(await brandOf(data.host)).toMatchObject({ name: "Fast Brand" });
    expect((await post(data.keyId, data.input)).status).toBe(409);
    expect(dispatched).toHaveLength(1);
  });

  it("refuses a different key's receipt, changed bytes and a revoked key before dispatching", async () => {
    const receipt = await recordImport();
    const other = await recordImport();
    expect((await post(other.keyId, receipt.input)).status).toBe(404);
    await env.ARTIFACTS.put(receipt.r2Key, "mutated build");
    const changed = await post(receipt.keyId, receipt.input);
    expect([changed.status, await changed.json()]).toEqual([409, { error: "fast_import_artifact_changed" }]);
    await env.FACTORY.prepare("UPDATE builder_keys SET revoked_at = ?1 WHERE key_id = ?2").bind(NOW, receipt.keyId).run();
    expect((await post(receipt.keyId, receipt.input)).status).toBe(403);
    expect((await call("/api/brands/fast-install", { method: "POST", body: other.input, headers: { [VERIFIED_MCP_BUILDER_HEADER]: other.keyId }, env: testEnv() })).status).toBe(401);
    expect([sealCalls.length, dispatched.length, await brandOf(receipt.host)]).toEqual([0, 0, null]);
  });
});

describe("replacement races", () => {
  const secondLint = (answer: () => Response) => {
    const first = sealAnswer;
    let calls = 0;
    sealAnswer = () => (++calls === 1 ? first() : answer());
  };

  it.each<[string, () => Response, number, string]>([
    ["names a brand stored since the seal", sealed("rejected", { issues: [{ rule: "brand", message: "other.example", fix: "f" }] }), 422, "template_rejected"],
    ["cannot be linted again", () => new Response("down", { status: 503 }), 502, "fast_seal_unavailable"],
  ])("withdraws the draft and frees the domain when the ZIP %s", async (_name, answer, status, error) => {
    const name = domain();
    secondLint(answer);
    const response = await submit({ domain: name });
    expect([response.status, (await response.json() as { error: string }).error]).toEqual([status, error]);
    expect([await brandOf(name), dispatched.length]).toEqual([null, 0]);
    sealAnswer = sealed("sealed", { template_version_id: FAST });
    await started({ domain: name });
  });

  it("withdraws only the new revision of a replacement", async () => {
    const { name, brand_id } = await failedBrand();
    sealAnswer = sealed("sealed", { template_version_id: FAST2 });
    secondLint(sealed("rejected", { issues: [{ rule: "brand", message: "m", fix: "f" }] }));
    expect((await submit({ domain: name, name: "New Name", keyword_default: "New Keyword" })).status).toBe(422);
    expect(await env.FACTORY.prepare("SELECT name, keyword_default FROM brands WHERE brand_id = ?1").bind(brand_id).first()).toEqual({ name: "Fast Brand", keyword_default: "Loan Options" });
    expect((await env.FACTORY.prepare("SELECT template_version_id FROM brand_revisions WHERE brand_id = ?1").bind(brand_id).all()).results).toEqual([{ template_version_id: FAST }]);
    expect(dispatched).toHaveLength(1);
  });

  const failedBrand = async () => {
    const name = domain();
    const first = await started({ domain: name });
    await finish(first.brand_id, first.install_id, "failed");
    return { name, ...first };
  };

  it("does not replace the ZIP of a brand that was live before a rollback", async () => {
    const name = domain();
    const first = await started({ domain: name });
    await finish(first.brand_id, first.install_id, "live");
    await env.FACTORY.prepare("UPDATE brands SET status = 'failed', current_revision_id = NULL WHERE brand_id = ?1").bind(first.brand_id).run();
    expect((await submit({ domain: name })).status).toBe(409);
    expect(sealCalls).toHaveLength(2);
  });

  it("accepts a new ZIP after the automatic rollback of a failed smoke test", async () => {
    const { name, brand_id, install_id } = await failedBrand();
    await env.FACTORY.prepare("UPDATE installs SET status = 'rolled_back' WHERE install_id = ?1").bind(install_id).run();
    sealAnswer = sealed("sealed", { template_version_id: FAST2 });
    expect((await started({ domain: name })).brand_id).toBe(brand_id);
  });

  it("keeps a name edited during the seal", async () => {
    const { name, brand_id } = await failedBrand();
    sealAnswer = sealed("sealed", { template_version_id: FAST2 });
    const racing = testEnv();
    racing.TEMPLATE_MCP = { fetch: async () => {
      await env.FACTORY.prepare("UPDATE brands SET name = 'Edited Name' WHERE brand_id = ?1").bind(brand_id).run();
      return sealAnswer();
    } } as unknown as Fetcher;
    const body = new FormData();
    for (const [key, value] of Object.entries({ domain: name, name: "Late Name", keyword_default: "Loan Options" })) body.set(key, value);
    body.set("file", new Blob(["zip"]), "dist.zip");
    expect((await call("/api/brands/fast-install", { cookie: owner, method: "POST", body, env: racing })).status).toBe(409);
    expect((await brandOf(name))!.name).toBe("Edited Name");
  });

  it("refuses to install a superseded revision by id", async () => {
    const { name, brand_id } = await failedBrand();
    sealAnswer = sealed("sealed", { template_version_id: FAST2 });
    const second = await started({ domain: name });
    await finish(brand_id, second.install_id, "failed");
    const install = (revision_id?: string) => call(`/api/brands/${brand_id}/install`, { cookie: owner, method: "POST", body: revision_id ? { revision_id } : {}, env: testEnv() });
    expect((await install(`${brand_id}_rev_1`)).status).toBe(409);
    expect((await install()).status).toBe(201);
    expect(dispatched.at(-1)).toMatchObject({ revision_id: `${brand_id}_rev_2` });
  });

  it("leaves a draft alone that moved to a reviewed template during the seal", async () => {
    const { name, brand_id } = await failedBrand();
    const answer = sealed("sealed", { template_version_id: FAST2 });
    const body = new FormData();
    for (const [key, value] of Object.entries({ domain: name, name: "Late Name", keyword_default: "Loan Options" })) body.set(key, value);
    body.set("file", new Blob(["zip"]), "dist.zip");
    const racing = testEnv();
    racing.TEMPLATE_MCP = { fetch: async () => {
      await env.FACTORY.prepare("UPDATE brand_revisions SET template_version_id = 'tv-rev' WHERE brand_id = ?1").bind(brand_id).run();
      return answer();
    } } as unknown as Fetcher;
    expect((await call("/api/brands/fast-install", { cookie: owner, method: "POST", body, env: racing })).status).toBe(409);
    expect((await brandOf(name))!.name).toBe("Fast Brand");
    expect((await env.FACTORY.prepare("SELECT COUNT(*) AS n FROM brand_revisions WHERE brand_id = ?1").bind(brand_id).first<{ n: number }>())!.n).toBe(1);
  });
});

describe("fast versions stay inside Fast Mode", () => {
  const refused = async (response: Response) => expect([response.status, (await response.json() as { error: string }).error]).toEqual([422, "template_fast_only"]);
  const send = (path: string, body: unknown, method = "POST") => call(path, { cookie: owner, method, body, env: testEnv() });
  const reviewedDraft = async () => (await (await send("/api/brands/drafts", { domain: domain(), keyword_default: "Quick Loan", template_version_id: "tv-rev" })).json() as { brand: { brand_id: string } }).brand.brand_id;

  it("is refused by create, edit, duplicate, redeploy and wizard redeploy", async () => {
    await refused(await send("/api/brands/drafts", { domain: domain(), keyword_default: "Quick Loan", template_version_id: FAST }));
    await refused(await send(`/api/brands/${await reviewedDraft()}/draft`, { template_version_id: FAST }, "PATCH"));
    const { brand_id, install_id } = await started({ domain: domain() });
    await refused(await send(`/api/brands/${brand_id}/duplicate`, { domain: domain() }));
    await finish(brand_id, install_id, "live");
    await refused(await send(`/api/brands/${brand_id}/redeploy`, { template_version_id: FAST2 }));
    await refused(await send(`/api/brands/${brand_id}/wizard-redeploy`, { base_revision_id: `${brand_id}_rev_1`, template_version_id: FAST2 }));
  });

  it("is in neither picker", async () => {
    for (const path of ["/api/templates", "/api/templates/sealed"]) {
      const { templates } = await (await call(path, { cookie: owner })).json() as { templates: Array<{ template_version_id: string }> };
      const ids = templates.map((t) => t.template_version_id);
      expect(ids).toContain("tv-rev");
      expect(ids.filter((id) => id.startsWith("tv-fast"))).toEqual([]);
    }
    const all = await (await call("/api/templates?include_archived=1", { cookie: owner })).json() as { templates: Array<{ template_version_id: string; seal_mode: string }> };
    expect(all.templates.find((t) => t.template_version_id === FAST)!.seal_mode).toBe("fast");
  });

  it("lets a fast draft keep its version, open in the wizard and generate without contact", async () => {
    const { brand_id, install_id } = await started({ domain: domain() });
    await finish(brand_id, install_id, "failed");
    expect((await send(`/api/brands/${brand_id}/draft`, { template_version_id: FAST, name: "Kept" }, "PATCH")).status).toBe(200);
    const draft = WizardDraft.parse(await (await call(`/api/wizard/drafts/${brand_id}`, { cookie: owner })).json());
    expect(draft.seal_mode).toBe("fast");
    expect((await send(`/api/brands/${brand_id}/generate`, {})).status).toBe(201);
  });

  const latestConfig = async (brandId: string) => JSON.parse((await env.FACTORY.prepare("SELECT config_json FROM brand_revisions WHERE brand_id = ?1 ORDER BY revision DESC LIMIT 1").bind(brandId).first<{ config_json: string }>())!.config_json) as Record<string, unknown>;
  it("drops direct_form when a brand moves to a reviewed template, and keeps it otherwise", async () => {
    const draft = await started({ domain: domain() });
    await finish(draft.brand_id, draft.install_id, "failed");
    expect((await send(`/api/brands/${draft.brand_id}/draft`, { name: "Kept" }, "PATCH")).status).toBe(200);
    expect((await latestConfig(draft.brand_id)).direct_form).toBe(true);
    expect((await send(`/api/brands/${draft.brand_id}/draft`, { template_version_id: "tv-rev" }, "PATCH")).status).toBe(200);
    expect(await latestConfig(draft.brand_id)).not.toHaveProperty("direct_form");

    const live = await started({ domain: domain() });
    await finish(live.brand_id, live.install_id, "live");
    expect((await send(`/api/brands/${live.brand_id}/redeploy`, { template_version_id: "tv-rev" })).status).toBe(201);
    expect(await latestConfig(live.brand_id)).not.toHaveProperty("direct_form");

    const wizard = await started({ domain: domain() });
    await finish(wizard.brand_id, wizard.install_id, "live");
    const contact = { phone: "+1 555 0100", address: "1 Main St, Dallas TX", email: "help@fast.example" };
    expect((await send(`/api/brands/${wizard.brand_id}/wizard-redeploy`, { base_revision_id: `${wizard.brand_id}_rev_1`, template_version_id: "tv-rev", profile: { contact } })).status).toBe(201);
    expect(await latestConfig(wizard.brand_id)).not.toHaveProperty("direct_form");
  });

  it("takes direct_form from no request body", async () => {
    expect((await send("/api/brands/drafts", { domain: domain(), keyword_default: "Quick Loan", template_version_id: "tv-rev", direct_form: true })).status).toBe(422);
    expect((await send(`/api/brands/${await reviewedDraft()}/draft`, { direct_form: true }, "PATCH")).status).toBe(422);
  });

  it("keeps contact required for a reviewed template", async () => {
    expect((await send(`/api/brands/${await reviewedDraft()}/generate`, {})).status).toBe(422);
    const { brand_id, install_id } = await started({ domain: domain() });
    await finish(brand_id, install_id, "live");
    const base = { base_revision_id: `${brand_id}_rev_1`, profile: { copy: { brand_name: "New Name" } } };
    const moved = await send(`/api/brands/${brand_id}/wizard-redeploy`, { ...base, template_version_id: "tv-rev" });
    expect([moved.status, (await moved.json() as { error: string }).error]).toEqual([422, "draft_incomplete"]);
    expect((await send(`/api/brands/${brand_id}/wizard-redeploy`, base)).status).toBe(201);
  });
});
