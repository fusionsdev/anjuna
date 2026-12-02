import type { LifecycleBrandSummary } from "@anjuna/contracts";
import { describe, expect, it } from "vitest";
import { taskChecklists, taskRows, type TaskChecklist, type TaskInputs, type TaskTemplate } from "../src/client/task-rows";

// FUS-394: งานรอทำ lists a template version only while a brand waits on it, one row per version.

const brand = (brand_id: string, status = "live"): LifecycleBrandSummary => ({
  brand_id, name: brand_id, account: "acct", hostnames: [`${brand_id}.test`], status, current_revision_id: "rev-1",
  runtime_sync_status: "ready", bundle_form_version: "form@abcdef1", payload_version: "2026-01", latest_install: null,
} as unknown as LifecycleBrandSummary);
// Both steps done, so the checklist adds no brand rows of its own.
const done = (waiting: string | null = null): TaskChecklist => ({
  checklist: [{ item: "test_sold" }, { item: "drain_route" }], template_approved: waiting === null, template_waiting_id: waiting,
});
const template = (id: string, extra: Partial<TaskTemplate> = {}): TaskTemplate => ({
  template_version_id: id, name: `Name ${id}`, version: 2, status: "awaiting_approval", archived: false, similarity_fail_count: 0, ...extra,
});

const inputs = (extra: Partial<TaskInputs>): TaskInputs => ({
  owner: true, alerts: null, brands: [], checklists: {}, templates: [], dead: null, clicks: null, domains: new Map(), ...extra,
});
const templateRows = (input: TaskInputs) => taskRows(input).filter((row) => row.category === "template");

describe("template rows of งานรอทำ", () => {
  it("one รอทำ row for a brand waiting on a version: the brand domain, the template name and a button to that version", () => {
    const rows = templateRows(inputs({
      brands: [brand("a")],
      checklists: { a: done("tv-1") },
      templates: [template("tv-1")],
      domains: new Map([["a", "alpha.example"]]),
    }));
    expect(rows).toEqual([{
      id: "template:tv-1", level: "todo", category: "template",
      where: "alpha.example",
      title: "รอเทมเพลตอนุมัติ: Name tv-1",
      cause: "แบรนด์นี้ติดตั้งไม่ได้จนกว่าเทมเพลตจะได้รับอนุมัติ",
      action: { label: "ไปอนุมัติ", path: "/templates/tv-1" },
    }]);
  });

  it("brands waiting on one version share a row; another version gets its own", () => {
    const rows = templateRows(inputs({
      brands: [brand("a"), brand("b"), brand("c"), brand("d")],
      checklists: { a: done("tv-1"), b: done("tv-1"), c: done("tv-1"), d: done("tv-2") },
      templates: [template("tv-1"), template("tv-2")],
    }));
    expect(rows.map((row) => [row.where, row.title])).toEqual([
      ["a.test และอีก 2 แบรนด์", "รอเทมเพลตอนุมัติ: Name tv-1"],
      ["d.test", "รอเทมเพลตอนุมัติ: Name tv-2"],
    ]);
  });

  it("a version with similarity FAILs shows the disabled button and the link to its failed checks", () => {
    const [row] = templateRows(inputs({ brands: [brand("a")], checklists: { a: done("tv-1") }, templates: [template("tv-1", { similarity_fail_count: 3 })] }));
    expect(row).toMatchObject({
      cause: "เช็กความซ้ำไม่ผ่าน 3 ข้อ ต้องแก้ก่อน",
      action: { label: "ดูข้อที่ไม่ผ่าน", path: "/templates/tv-1" },
      blocked: { label: "ยังอนุมัติไม่ได้" },
    });
  });

  it("adds no row when versions await approval but no brand waits on one", () => {
    expect(templateRows(inputs({ brands: [brand("a")], checklists: { a: done() }, templates: [template("tv-1"), template("tv-2")] }))).toEqual([]);
  });

  it("adds no row for a version that is approved, archived or not in the list, or for a brand neither draft nor live", () => {
    const rows = templateRows(inputs({
      brands: [brand("a"), brand("b"), brand("c"), brand("d", "retired")],
      checklists: { a: done("tv-approved"), b: done("tv-archived"), c: done("tv-missing"), d: done("tv-1") },
      templates: [template("tv-approved", { status: "approved" }), template("tv-archived", { archived: true }), template("tv-1")],
    }));
    expect(rows).toEqual([]);
  });

  it("counts a draft brand whose entry names a waiting version", () => {
    expect(templateRows(inputs({ brands: [brand("a", "draft")], checklists: { a: done("tv-1") }, templates: [template("tv-1")] }))).toHaveLength(1);
  });

  it("taskChecklists adds each waiting draft from the batch's drafts field; a live entry keeps its own", () => {
    const checklists = taskChecklists({
      brands: { live: done() },
      drafts: { d: { template_approved: false, template_waiting_id: "tv-1" }, live: { template_approved: false, template_waiting_id: "tv-1" } },
    });
    expect(checklists).toEqual({ live: done(), d: { checklist: [], template_approved: false, template_waiting_id: "tv-1" } });
    expect(templateRows(inputs({ brands: [brand("d", "draft"), brand("live")], checklists, templates: [template("tv-1")] })).map((row) => row.where)).toEqual(["d.test"]);
    expect(taskChecklists({ brands: { live: done() } })).toEqual({ live: done() });
  });

  it("gives an employee no template row, and none without the template list", () => {
    const base = { brands: [brand("a")], checklists: { a: done("tv-1") }, templates: [template("tv-1")] };
    expect(templateRows(inputs({ ...base, owner: false }))).toEqual([]);
    expect(templateRows(inputs({ ...base, templates: null }))).toEqual([]);
  });

  it("the server's template rows without a similarity count give the same row count", () => {
    const base = { brands: [brand("a"), brand("b")], checklists: { a: done("tv-1"), b: done("tv-2") } };
    const client = taskRows(inputs({ ...base, templates: [template("tv-1", { similarity_fail_count: 4 }), template("tv-2")] }));
    const server = taskRows(inputs({ ...base, templates: [template("tv-1"), template("tv-2")].map(({ similarity_fail_count: _, ...t }) => t) }));
    expect(server).toHaveLength(client.length);
  });
});
