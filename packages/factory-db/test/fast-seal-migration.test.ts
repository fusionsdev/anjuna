import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

it("existing sealed versions become reviewed, and seal_mode is constrained and immutable", async () => {
  await applyD1Migrations(env.DB, env.MIGRATIONS.filter((m) => m.name < "0016"));
  await env.DB.prepare("INSERT INTO templates (template_id,name,framework,created_by,created_at) VALUES ('t-fs','FS','astro','u','now')").run();
  const insert = (id: string, version: number, extra = "", value = "") => env.DB.prepare(`INSERT INTO template_versions (template_version_id,template_id,version,sha256,r2_key,status,sealed_by,sealed_at,created_by,created_at${extra}) VALUES ('${id}','t-fs',${version},'sha-${id}','k','sealed','u','now','u','now'${value})`).run();
  await insert("fs-1", 1);
  await applyD1Migrations(env.DB, env.MIGRATIONS);
  expect(await env.DB.prepare("SELECT seal_mode FROM template_versions WHERE template_version_id='fs-1'").first("seal_mode")).toBe("reviewed");
  await insert("fs-2", 2, ",seal_mode", ",'fast'");
  await expect(insert("fs-3", 3, ",seal_mode", ",'other'")).rejects.toThrow();
  await expect(env.DB.prepare("UPDATE template_versions SET seal_mode='reviewed' WHERE template_version_id='fs-2'").run()).rejects.toThrow(/immutable/);
});
