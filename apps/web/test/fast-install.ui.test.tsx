import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FastInstall } from "../src/client/screens/FastInstall";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let answers: Response[];
let sent: FormData[];
let props: { onClose: ReturnType<typeof vi.fn>; onStarted: ReturnType<typeof vi.fn>; onOpenBrand: ReturnType<typeof vi.fn> };

beforeEach(() => {
  answers = [];
  sent = [];
  props = { onClose: vi.fn(), onStarted: vi.fn(), onOpenBrand: vi.fn() };
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => { sent.push(init.body as FormData); return answers.shift()!; }));
  render(<FastInstall {...(props as unknown as Parameters<typeof FastInstall>[0])} />);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const choose = (name = "dist.zip") => fireEvent.change(screen.getByLabelText("ไฟล์ ZIP"), { target: { files: [new File(["zip"], name)] } });
const fill = () => { type("โดเมน", "fast.example"); type("ชื่อแบรนด์", "Fast Brand"); type("คีย์เวิร์ด", "Loan Options"); choose(); };
const submit = () => fireEvent.click(screen.getByRole("button", { name: "ติดตั้ง" }));
const pii = { rule: "pii", file: "index.html", message: "Email input found", fix: "Remove the input" };

describe("FastInstall", () => {
  it("needs the three fields and a ZIP, and no contact", async () => {
    const button = () => (screen.getByRole("button", { name: "ติดตั้ง" }) as HTMLButtonElement).disabled;
    expect(button()).toBe(true);
    fill();
    expect(button()).toBe(false);
    answers = [json({ brand_id: "brand_1", install_id: "ins_1" }, 201)];
    submit();
    await waitFor(() => expect(props.onStarted).toHaveBeenCalledWith("brand_1", "ins_1"));
    expect(Object.fromEntries(["domain", "name", "keyword_default", "confirm_warnings"].map((key) => [key, sent[0]!.get(key)])))
      .toEqual({ domain: "fast.example", name: "Fast Brand", keyword_default: "Loan Options", confirm_warnings: "" });
  });

  it("lists each rejected rule with its file, message and fix", async () => {
    fill();
    answers = [json({ error: "template_rejected", issues: [{ rule: "cta", file: "index.html", message: "No CTA form", fix: "Add form[data-cta]" }], warnings: [] }, 422)];
    submit();
    const list = await screen.findByRole("list", { name: "รายการที่ต้องแก้" });
    for (const text of ["cta", "index.html", "No CTA form", "Add form[data-cta]"]) expect(list.textContent).toContain(text);
  });

  it("asks for confirmation of warnings and sends the same file again", async () => {
    fill();
    answers = [json({ error: "confirm_warnings", warnings: [pii] }, 409), json({ brand_id: "brand_1", install_id: "ins_1" }, 201)];
    submit();
    fireEvent.click(await screen.findByRole("button", { name: "ติดตั้งทั้งที่มีคำเตือน" }));
    await waitFor(() => expect(props.onStarted).toHaveBeenCalled());
    expect(sent.map((form) => form.get("confirm_warnings"))).toEqual(["", "1"]);
  });

  it("drops a pending confirmation when the file changes", async () => {
    fill();
    answers = [json({ error: "confirm_warnings", warnings: [pii] }, 409)];
    submit();
    await screen.findByRole("button", { name: "ติดตั้งทั้งที่มีคำเตือน" });
    choose("other.zip");
    expect(screen.queryByRole("button", { name: "ติดตั้งทั้งที่มีคำเตือน" })).toBeNull();
  });

  it("offers to open the brand that holds the domain", async () => {
    fill();
    answers = [json({ error: "conflict", brand_id: "brand_9" }, 409)];
    submit();
    fireEvent.click(await screen.findByRole("button", { name: "เปิดแบรนด์" }));
    expect(props.onOpenBrand).toHaveBeenCalledWith("brand_9");
  });

  it("shows the records that block the domain", async () => {
    fill();
    answers = [json({ error: "zone_not_ready", zone: { zone_active: true, zone_name: "fast.example", nameservers: [], conflicting_records: [{ type: "A", name: "fast.example" }] } }, 422)];
    submit();
    expect(await screen.findByText("A fast.example")).toBeTruthy();
  });
});
