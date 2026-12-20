import { env } from "cloudflare:workers";
import { strToU8, zipSync } from "fflate";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FastSealResult } from "@anjuna/contracts";
import { handleImportRequest } from "../src/import-service";
import { readZip } from "../src/archive";
import { goodSite, toZip, withFile, withIndex } from "./fixtures";
import { addBrand, NOW, resetDb, setupDb } from "./helpers";

vi.mock("../src/screenshots", () => ({ takeScreenshot: vi.fn() }));
import { takeScreenshot } from "../src/screenshots";

const post = (zip: Uint8Array, fields: Record<string, string> = {}) => {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(zip)]), "site.zip");
  for (const [key, value] of Object.entries({ domain: "fast.example", brand_id: "", confirm_warnings: "", sealed_by: "usr_owner", label: "owner@example.test", ...fields })) form.set(key, value);
  return handleImportRequest(new Request("https://template-mcp/fast-seal-zip", { method: "POST", body: form }), env);
};
// goodSite() may carry advisories, so "seal it" always confirms.
const seal = async (zip: Uint8Array, fields: Record<string, string> = {}) => {
  const response = await post(zip, { confirm_warnings: "1", ...fields });
  expect(response.status).toBe(200);
  return FastSealResult.parse(await response.json());
};
const count = async (table: string) => (await env.FACTORY.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
const r2Count = async () => (await env.ARTIFACTS.list({ prefix: "templates/fast/" })).objects.length;

beforeAll(setupDb);
beforeEach(async () => {
  await resetDb();
  for (const object of (await env.ARTIFACTS.list({ prefix: "templates/fast/" })).objects) await env.ARTIFACTS.delete(object.key);
  vi.mocked(takeScreenshot).mockReset();
});

describe("POST /fast-seal-zip", () => {
  it("seals a passing ZIP in an archived template without screenshots or a fingerprint", async () => {
    const result = await seal(toZip(goodSite()));
    expect(result).toMatchObject({ status: "sealed", issues: [] });
    const row = await env.FACTORY.prepare(`SELECT v.status, v.seal_mode, v.sealed_by, v.version, v.r2_key, v.submitted_by_label, v.text_defaults_json, t.archived_at
      FROM template_versions v JOIN templates t ON t.template_id = v.template_id WHERE v.template_version_id = ?1`).bind(result.template_version_id).first<Record<string, unknown>>();
    expect(row).toMatchObject({ status: "sealed", seal_mode: "fast", sealed_by: "usr_owner", version: 1, submitted_by_label: "owner@example.test" });
    expect(row!.archived_at).not.toBeNull();
    expect(row!.text_defaults_json).not.toBeNull();
    expect(await env.ARTIFACTS.head(String(row!.r2_key))).not.toBeNull();
    expect((await env.FACTORY.prepare("SELECT check_name, result FROM certifications").all()).results).toEqual([{ check_name: "lint", result: "pass" }]);
    expect(await count("template_fingerprints")).toBe(0);
    expect((await env.FACTORY.prepare("SELECT actor_id, actor_role FROM audit_log WHERE action = 'template.fast_seal' AND entity_id = ?1").bind(result.template_version_id).all()).results)
      .toEqual([{ actor_id: "usr_owner", actor_role: "owner" }]);
    expect(takeScreenshot).not.toHaveBeenCalled();
    await expect(env.FACTORY.prepare("UPDATE template_versions SET seal_mode = 'reviewed'").run()).rejects.toThrow(/immutable/);
  });

  it.each<[string, (html: string) => string]>([
    ["a missing keyword slot", (html) => html.replace("<span data-kw>", "<span>")],
    ["a missing CTA form", (html) => html.replaceAll("data-cta", "data-nope")],
    ["an external script", (html) => html.replace("</body>", '<script src="https://cdn.example.net/x.js"></script></body>')],
    ["another brand's domain", (html) => html.replace("</body>", "<p>otherbrand.example</p></body>")],
    ["a retired brand's domain", (html) => html.replace("</body>", "<p>retiredbrand.example</p></body>")],
  ])("rejects %s and stores nothing", async (_name, edit) => {
    await addBrand("brand_other", "Other Brand Co", "otherbrand.example");
    await addBrand("brand_retired", "Retired Brand Co", "retiredbrand.example");
    await env.FACTORY.prepare("UPDATE brands SET status = 'retired' WHERE brand_id = 'brand_retired'").run();
    const result = await seal(toZip(withIndex(goodSite(), edit)));
    expect(result.status).toBe("rejected");
    expect(result.issues.length).toBeGreaterThan(0);
    expect([await count("template_versions"), await count("templates"), await r2Count()]).toEqual([0, 0, 0]);
  });

  const buttonsOnly = (inner: string) => toZip(withIndex(goodSite(), (html) => html.replace(/<form class="cta"[\s\S]*?<\/form>/, `<form method="get" action="/go" data-cta>${inner}</form>`)));
  it("accepts a CTA form with buttons only, which the normal import rejects", async () => {
    const zip = buttonsOnly('<button type="submit">Start</button><button>Compare</button>');
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(zip)]), "site.zip");
    for (const [key, value] of Object.entries({ template_id: "harbor", template_name: "Harbor", submitted_by: JSON.stringify({ key_id: null, label: "o@example.test" }), created_by: "u" })) form.set(key, value);
    const normal = await (await handleImportRequest(new Request("https://template-mcp/submit-zip", { method: "POST", body: form }), env)).json();
    expect(normal).toMatchObject({ status: "rejected", issues: expect.arrayContaining([expect.objectContaining({ rule: "cta" })]) });
    expect((await seal(zip)).status).toBe("sealed");
  });
  it.each([
    ["no button", ""],
    ["a button that submits nothing", '<button type="button">Start</button>'],
    ["a disabled button", "<button disabled>Start</button>"],
    ["a button that opens another page", '<button formaction="/terms">Start</button>'],
    ["an empty button type", '<button type="">Start</button>'],
    ["only a ZIP", '<input name="zip" pattern="[0-9]{5}" maxlength="5"><button>Start</button>'],
    ["a hidden field", '<input type="hidden" name="x" value="1"><button>Start</button>'],
  ])("rejects a CTA form with %s", async (_name, inner) => {
    expect(await seal(buttonsOnly(inner))).toMatchObject({ status: "rejected", issues: expect.arrayContaining([expect.objectContaining({ rule: "cta" })]) });
  });

  it("asks for confirmation of warnings, stores nothing, and seals once confirmed", async () => {
    const zip = toZip(withIndex(goodSite(), (html) => html.replace("</body>", '<input name="email"></body>')));
    const first = FastSealResult.parse(await (await post(zip)).json());
    expect(first.status).toBe("needs_confirmation");
    expect(first.warnings.map((issue) => issue.rule)).toContain("pii");
    expect([await count("template_versions"), await r2Count()]).toEqual([0, 0]);
    expect((await seal(zip)).status).toBe("sealed");
  });

  it("reuses the same bytes, also when two requests race", async () => {
    const [a, b] = await Promise.all([seal(toZip(goodSite())), seal(toZip(goodSite()))]);
    expect(a!.template_version_id).toBe(b!.template_version_id);
    expect(await seal(toZip(goodSite()), { domain: "second.example" })).toMatchObject({ status: "reused", template_version_id: a!.template_version_id });
    expect(await count("template_versions")).toBe(1);
  });

  it("lints reused bytes again: a ZIP naming the first brand is rejected for a second one, and accepted as that brand's replacement", async () => {
    const zip = toZip(withIndex(goodSite(), (html) => html.replace("</body>", "<p>firstbrand.example</p></body>")));
    expect((await seal(zip, { domain: "firstbrand.example" })).status).toBe("sealed");
    await addBrand("brand_first", "First Brand Co", "firstbrand.example");
    expect((await seal(zip, { domain: "second.example" })).status).toBe("rejected");
    expect((await seal(zip, { domain: "firstbrand.example", brand_id: "brand_first" })).status).toBe("reused");
  });

  const queue = async (status: string) => {
    const { template_version_id } = await seal(toZip(goodSite()));
    const { sha256 } = (await env.FACTORY.prepare("SELECT sha256 FROM template_versions").first<{ sha256: string }>())!;
    await env.FACTORY.batch([
      env.FACTORY.prepare("DELETE FROM certifications"), env.FACTORY.prepare("DELETE FROM template_versions"), env.FACTORY.prepare("DELETE FROM templates"),
      env.FACTORY.prepare("INSERT INTO templates (template_id, name, framework, created_by, created_at) VALUES ('harbor', 'Harbor', 'astro', 'u', ?1)").bind(NOW),
      env.FACTORY.prepare("INSERT INTO template_versions (template_version_id, template_id, version, sha256, r2_key, status, created_by, created_at) VALUES ('tv_harbor_v2', 'harbor', 2, ?1, 'templates/harbor/v2.zip', ?2, 'u', ?3)").bind(sha256, status, NOW),
    ]);
    for (const object of (await env.ARTIFACTS.list({ prefix: "templates/fast/" })).objects) await env.ARTIFACTS.delete(object.key);
    expect(template_version_id).not.toBeNull();
  };

  it.each(["certified", "rejected"])("takes a %s version of the normal path out of the queue and seals it fast", async (status) => {
    await queue(status);
    await env.FACTORY.prepare("INSERT INTO template_versions (template_version_id, template_id, version, sha256, r2_key, status, created_by, created_at) VALUES ('tv_harbor_v1', 'harbor', 1, 'other', 'k', 'certified', 'u', ?1)").bind(NOW).run();
    const result = await seal(toZip(goodSite()));
    expect(result).toMatchObject({ status: "sealed", template_version_id: "tv_harbor_v2" });
    const row = await env.FACTORY.prepare(`SELECT v.template_id, v.version, v.status, v.seal_mode, v.r2_key, t.archived_at FROM template_versions v
      JOIN templates t ON t.template_id = v.template_id WHERE v.template_version_id = 'tv_harbor_v2'`).first<Record<string, unknown>>();
    expect(row).toMatchObject({ version: 1, status: "sealed", seal_mode: "fast", r2_key: "templates/harbor/v2.zip" });
    expect(String(row!.template_id)).toMatch(/^fast-/);
    expect(row!.archived_at).not.toBeNull();
    // The old template keeps its other version and stays in the library.
    expect(await env.FACTORY.prepare("SELECT archived_at FROM templates WHERE template_id = 'harbor'").first()).toEqual({ archived_at: null });
    expect(await r2Count()).toBe(0);
    expect((await env.FACTORY.prepare("SELECT before_json FROM audit_log WHERE action = 'template.fast_seal' AND entity_id = 'tv_harbor_v2' ORDER BY id DESC").first<{ before_json: string }>())!.before_json)
      .toBe(JSON.stringify({ template_id: "harbor", status }));
    expect(await seal(toZip(goodSite()))).toMatchObject({ status: "reused", template_version_id: "tv_harbor_v2" });
  });

  it("archives the old template when its only version moves", async () => {
    await queue("certified");
    expect((await seal(toZip(goodSite()))).status).toBe("sealed");
    expect((await env.FACTORY.prepare("SELECT archived_at FROM templates WHERE template_id = 'harbor'").first<{ archived_at: string | null }>())!.archived_at).not.toBeNull();
  });

  it("waits for a version still in its checks and leaves a reviewed seal alone", async () => {
    for (const status of ["draft", "certifying"]) {
      await queue(status);
      expect((await seal(toZip(goodSite()))).status).toBe("awaiting_approval");
      expect(await env.FACTORY.prepare("SELECT status, template_id FROM template_versions").first()).toEqual({ status, template_id: "harbor" });
      await resetDb();
    }
    await queue("certified");
    await env.FACTORY.prepare("UPDATE template_versions SET status = 'sealed', sealed_by = 'u', sealed_at = ?1").bind(NOW).run();
    expect(await seal(toZip(goodSite()))).toMatchObject({ status: "already_reviewed", template_version_id: null });
  });

  it("stores only the linted dist folder of a wrapped ZIP", async () => {
    const wrapped = withFile(new Map([...goodSite()].map(([path, bytes]) => [`dist/${path}`, bytes])), "outside.html", "<p>otherbrand.example</p>");
    const result = await seal(toZip(wrapped));
    expect(result.status).toBe("sealed");
    const { r2_key } = (await env.FACTORY.prepare("SELECT r2_key FROM template_versions").first<{ r2_key: string }>())!;
    const stored = readZip(new Uint8Array(await (await env.ARTIFACTS.get(r2_key))!.arrayBuffer()));
    expect([...stored.keys()].sort()).toEqual([...goodSite().keys()].sort());
  });

  it("answers 422 for bad input", async () => {
    expect((await post(strToU8("not a zip"))).status).toBe(422);
    expect((await post(toZip(goodSite()), { sealed_by: "" })).status).toBe(422);
    const source = await post(zipSync({ "package.json": strToU8("{}"), "src/main.tsx": strToU8("x") }));
    expect([source.status, await source.json()]).toEqual([422, { error: "needs_build", message: "Upload the built dist folder" }]);
  });
});
