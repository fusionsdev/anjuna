import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import brandFixture from "@anjuna/contracts/fixtures/admin/brand.get.response.json";
import { ConfigPanel } from "../src/client/screens/ConfigPanel";

const owner = { id: "owner", email: "owner@example.test", role: "owner" as const };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ACCOUNT = "บัญชี Microsoft Ads (Microsoft Ads Account ID)";
const GOAL = "ชื่อ conversion goal (Conversion goal name)";
const PROJECT = "โปรเจกต์ AdKit ฝั่ง Microsoft (Microsoft AdKit project)";
const SAVE = "บันทึกเส้นทาง Microsoft (Save Microsoft route)";
const ROUTED = "ส่ง conversion เข้าบัญชีของแบรนด์นี้ (Routed to this brand's account)";
const ENV = "ใช้บัญชีกลางบน VPS ถ้าตั้งไว้ (Uses the VPS env account, if set)";

let brand: Record<string, unknown>;
let profile: string | null;
let patches: unknown[];

beforeEach(() => {
  brand = { ...brandFixture.brand, microsoft_ads_account: null, microsoft_conversion_name: null, microsoft_adkit_project: null };
  profile = null;
  patches = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET" && input === "/api/brands/brand-a") return json({ brand });
    if (method === "GET" && input === "/api/brands/brand-a/site-text") return json({ error: "not_found" }, 404);
    if (method === "GET" && input === "/api/brands/brand-a/conversion-setup") return json({ error: "not_found" }, 404);
    if (method === "GET" && input === "/api/brands/brand-a/edit") return json({ brand_id: "brand-a", status: "live", template_version_id: "tv-1", microsoft_ads_account: profile });
    if (method === "GET" && input === "/api/templates/sealed") return json({ templates: [{ template_version_id: "tv-1", name: "Harbor", version: 1, status: "sealed" }] });
    if (method === "GET" && input === "/api/brands/brand-a/assets") return json({ brand_id: "brand-a", assets: [] });
    if (method === "PATCH" && input === "/api/brands/brand-a") {
      const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
      patches.push(body);
      const { expected_updated_at: _e, ...rest } = body;
      brand = { ...brand, ...rest, updated_at: "2026-12-21T00:00:00.000Z" };
      return json({ brand, changed: Object.keys(rest) });
    }
    throw new Error(`Unexpected test HTTP request: ${method} ${input}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = async () => {
  render(<ConfigPanel me={owner} brandId="brand-a" onClose={() => {}} onChanged={() => {}} />);
  const money = within((await screen.findByRole("heading", { level: 3, name: /เส้นทางเงิน/ })).closest("section")!);
  return money;
};
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const route = (patch: Record<string, unknown>) => {
  const { expected_updated_at: _e, ...rest } = patch;
  return rest;
};

describe("Microsoft route in the money section", () => {
  it("saves exactly the three Microsoft keys through the brand PATCH", async () => {
    const money = await open();
    type(money.getByLabelText(ACCOUNT), "151234567");
    type(money.getByLabelText(GOAL), "Sold lead");
    type(money.getByLabelText(PROJECT), "scratchpaypaw");
    fireEvent.click(money.getByRole("button", { name: SAVE }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(route(patches[0] as Record<string, unknown>)).toEqual({
      microsoft_ads_account: "151234567",
      microsoft_conversion_name: "Sold lead",
      microsoft_adkit_project: "scratchpaypaw",
    });
  });

  it("blocks save for a trailing space or a non-digit account", async () => {
    const money = await open();
    const save = money.getByRole("button", { name: SAVE }) as HTMLButtonElement;
    type(money.getByLabelText(GOAL), "lead ");
    expect(save.disabled).toBe(true);
    expect(money.getAllByText(/ชื่อ goal|goal name/i, { selector: ".error" }).length).toBeGreaterThan(0);
    type(money.getByLabelText(GOAL), "lead");
    expect(save.disabled).toBe(false);
    type(money.getByLabelText(ACCOUNT), "F1234ABC");
    expect(save.disabled).toBe(true);
    expect(money.getAllByText(/6 to 12 digits/, { selector: ".error" }).length).toBeGreaterThan(0);
  });

  it("clearing a saved account sends null", async () => {
    brand = { ...brand, microsoft_ads_account: "151234567", microsoft_conversion_name: "Sold lead" };
    const money = await open();
    await waitFor(() => expect((money.getByLabelText(ACCOUNT) as HTMLInputElement).value).toBe("151234567"));
    type(money.getByLabelText(ACCOUNT), "");
    fireEvent.click(money.getByRole("button", { name: SAVE }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(route(patches[0] as Record<string, unknown>)).toEqual({ microsoft_ads_account: null });
  });

  it("leaves the account empty and shows the profile value as a hint", async () => {
    profile = "654321";
    await open();
    // The section remounts when the profile value arrives, so query the screen, not the first section element.
    await waitFor(() => expect(screen.getByText(/ค่าเดิมในโปรไฟล์: 654321 \(Old profile value\)/)).toBeTruthy());
    expect((screen.getByLabelText(ACCOUNT) as HTMLInputElement).value).toBe("");
  });

  it("treats a brand without the new fields as not set", async () => {
    brand = { ...brandFixture.brand };
    const money = await open();
    expect((money.getByLabelText(ACCOUNT) as HTMLInputElement).value).toBe("");
    expect(money.getByText(ENV)).toBeTruthy();
  });

  it("switches the status line from the env text to the routed text after saving account and name", async () => {
    const money = await open();
    expect(money.getByText(ENV)).toBeTruthy();
    type(money.getByLabelText(ACCOUNT), "151234567");
    type(money.getByLabelText(GOAL), "Sold lead");
    fireEvent.click(money.getByRole("button", { name: SAVE }));
    await waitFor(async () => {
      const again = within((await screen.findByRole("heading", { level: 3, name: /เส้นทางเงิน/ })).closest("section")!);
      expect(again.getByText(ROUTED)).toBeTruthy();
    });
    expect(screen.queryByText(ENV)).toBeNull();
  });

  it("is not shown to an Employee", async () => {
    render(<ConfigPanel me={{ ...owner, id: "employee", role: "employee" }} brandId="brand-a" onClose={() => {}} onChanged={() => {}} />);
    await screen.findByRole("heading", { level: 3, name: "ข้อความหน้าเว็บ (Site text)" });
    expect(screen.queryByLabelText(ACCOUNT)).toBeNull();
  });
});
