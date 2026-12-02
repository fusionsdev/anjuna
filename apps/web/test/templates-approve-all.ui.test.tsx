import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TemplatesScreen } from "../src/client/screens/Templates";

// FUS-394: under รออนุมัติ the owner approves every listed version that passes the similarity check in one run.

const owner = { id: "owner", email: "owner@example.test", role: "owner" as const };
const employee = { ...owner, id: "employee", role: "employee" as const };
const STAMP = "2026-11-10T00:00:00.000Z";
const version = (id: string, similarity_fail_count = 0) => ({
  template_version_id: id, template_id: `tpl-${id}`, name: `Name ${id}`, version: 1, status: "awaiting_approval",
  submitted_by_label: null, created_at: STAMP, sealed_at: null, thumbnail_url: null, brands_using: 0, similarity_fail_count,
});
const sealed = (id: string) => ({ ok: true, template_version_id: id, sealed_by: "owner", sealed_at: STAMP, already_sealed: false });

type Handler = () => Response | Promise<Response>;
let routes: Map<string, Handler>;
let requests: Array<{ method: string; path: string }>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
// b fails the similarity check, so a, c and d pass.
const LIST = [version("a"), version("b", 2), version("c"), version("d")];

beforeEach(() => {
  requests = [];
  routes = new Map<string, Handler>([["GET /api/templates?include_archived=1", () => json({ templates: LIST })]]);
  for (const t of LIST) routes.set(`POST /api/templates/${t.template_version_id}/approve`, () => json(sealed(t.template_version_id)));
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push({ method, path: input });
    const handler = routes.get(`${method} ${input}`);
    if (!handler) throw new Error(`Unexpected test HTTP request: ${method} ${input}`);
    return handler();
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const approvals = () => requests.filter((r) => r.method === "POST").map((r) => r.path);
const listReads = () => requests.filter((r) => r.method === "GET" && r.path === "/api/templates?include_archived=1").length;
const renderAwaiting = (me: typeof owner | typeof employee = owner, onCountsChanged = vi.fn()) =>
  render(<TemplatesScreen me={me} status="awaiting_approval" onStatus={vi.fn()} onCountsChanged={onCountsChanged} />);
const bulkButton = () => screen.findByRole("button", { name: "อนุมัติที่ผ่านทั้งหมด 3" });

describe("อนุมัติที่ผ่านทั้งหมด", () => {
  it("counts the listed versions that pass and notes the ones skipped", async () => {
    renderAwaiting();
    expect(await bulkButton()).toBeTruthy();
    expect(screen.getByText("ข้ามที่เช็กความซ้ำไม่ผ่าน 1 รายการ")).toBeTruthy();
  });

  it("is hidden for an employee and outside the รออนุมัติ chip", async () => {
    const first = renderAwaiting(employee);
    await screen.findByText("Name a");
    expect(screen.queryByRole("button", { name: /อนุมัติที่ผ่านทั้งหมด/ })).toBeNull();
    first.unmount();
    const second = render(<TemplatesScreen me={owner} status="all" onStatus={vi.fn()} />);
    await screen.findByText("Name a");
    expect(screen.queryByRole("button", { name: /อนุมัติที่ผ่านทั้งหมด/ })).toBeNull();
    second.unmount();
  });

  it("shows the note alone, without the button, when no listed version passes", async () => {
    routes.set("GET /api/templates?include_archived=1", () => json({ templates: [version("b", 2), version("e", 1)] }));
    const view = renderAwaiting();
    await screen.findByText("Name b");
    expect(screen.getByText("ทุกรายการเช็กความซ้ำไม่ผ่าน (2 รายการ) ต้องแก้ก่อนอนุมัติ")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /อนุมัติที่ผ่านทั้งหมด/ })).toBeNull();
    expect(screen.queryByText(/ข้ามที่เช็กความซ้ำไม่ผ่าน/)).toBeNull();
    view.unmount();
    renderAwaiting(employee);
    await screen.findByText("Name b");
    expect(screen.queryByText(/ทุกรายการเช็กความซ้ำไม่ผ่าน/)).toBeNull();
  });

  it("asks first, then approves only the passing versions in list order, reloads the list and refreshes the counts", async () => {
    const counts = vi.fn();
    renderAwaiting(owner, counts);
    fireEvent.click(await bulkButton());
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("อนุมัติเทมเพลต 3 รายการ?")).toBeTruthy();
    expect(dialog.textContent).toContain("Name a v1, Name c v1, Name d v1");
    expect(approvals()).toEqual([]);
    const readsBefore = listReads();
    fireEvent.click(within(dialog).getByRole("button", { name: "อนุมัติ" }));
    expect(await screen.findByText("อนุมัติแล้ว 3 รายการ")).toBeTruthy();
    expect(approvals()).toEqual(["/api/templates/a/approve", "/api/templates/c/approve", "/api/templates/d/approve"]);
    expect(listReads()).toBe(readsBefore + 1);
    expect(counts).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the owner cancels", async () => {
    renderAwaiting();
    fireEvent.click(await bulkButton());
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /ยกเลิก/ }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(approvals()).toEqual([]);
  });

  it("shows the progress while it runs", async () => {
    let answer!: (response: Response) => void;
    routes.set("POST /api/templates/a/approve", () => new Promise<Response>((resolve) => { answer = resolve; }));
    renderAwaiting();
    fireEvent.click(await bulkButton());
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "อนุมัติ" }));
    const running = await screen.findByRole("button", { name: "กำลังอนุมัติ 1/3" });
    expect((running as HTMLButtonElement).disabled).toBe(true);
    answer(json(sealed("a")));
    expect(await screen.findByText("อนุมัติแล้ว 3 รายการ")).toBeTruthy();
  });

  it("stops at the first refusal, names that version with the server's reason, then reloads and refreshes the counts", async () => {
    routes.set("POST /api/templates/c/approve", () => json({ error: "similarity_failed", message: "เช็กความซ้ำไม่ผ่าน 1 ข้อ", failures: [] }, 409));
    const counts = vi.fn();
    renderAwaiting(owner, counts);
    fireEvent.click(await bulkButton());
    const readsBefore = listReads();
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "อนุมัติ" }));
    expect(await screen.findByText("อนุมัติแล้ว 1 รายการ หยุดที่ Name c v1: เช็กความซ้ำไม่ผ่าน 1 ข้อ")).toBeTruthy();
    // d is never sent.
    expect(approvals()).toEqual(["/api/templates/a/approve", "/api/templates/c/approve"]);
    await waitFor(() => expect(listReads()).toBe(readsBefore + 1));
    expect(counts).toHaveBeenCalledTimes(1);
  });

  it("lists up to 10 names in the confirm and counts the rest", async () => {
    const many = Array.from({ length: 12 }, (_, i) => version(`v${String(i + 1).padStart(2, "0")}`));
    routes.set("GET /api/templates?include_archived=1", () => json({ templates: many }));
    renderAwaiting();
    fireEvent.click(await screen.findByRole("button", { name: "อนุมัติที่ผ่านทั้งหมด 12" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Name v10 v1 และอีก 2");
    expect(dialog.textContent).not.toContain("Name v11");
  });
});
