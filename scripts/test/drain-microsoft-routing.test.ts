import { describe, expect, it } from "vitest";
import { argAfter, runDrain } from "./helpers/run-drain";

// The fork at scripts/drain/drain.mjs runs as a child process against a local core stand-in.
// adkit is a fake on PATH that records argv; nothing reaches AdKit, Google or Microsoft.
const MS_OK = '{"results":[{"raw":{"PartialErrors":[]}}]}';
const GOOGLE_OK = '{"upload":{"uploadedCount":1,"results":[{}]}}';

function row(over: Record<string, unknown>): Record<string, unknown> {
  return {
    lead_id: "lead-1",
    gclid: null,
    gbraid: null,
    wbraid: null,
    msclkid: null,
    value: 42,
    currency: "USD",
    occurred_at: "2026-12-20T10:00:00.000Z",
    google_order_id: null,
    attempts: 0,
    brand: "b",
    hostname: "b.example.com",
    ...over,
  };
}

interface MsPayload { AccountId: number; OfflineConversions: { ConversionName: string; MicrosoftClickId: string }[] }
const msPayload = (argv: string[]) => JSON.parse(argAfter(argv, "--payload") ?? "null") as MsPayload;
const isMicrosoft = (argv: string[]) => argAfter(argv, "--platform") === "microsoft";
const isGoogle = (argv: string[]) => argv.slice(0, 4).join(" ") === "manage google conversions upload";

describe("scripts/drain/drain.mjs per-brand Microsoft routing", () => {
  it("uploads an msclkid row to the brand's own Microsoft account, goal name and project", async () => {
    const r = await runDrain({
      routing: { b: { microsoft: { account: "151234567", conversionName: "Sold lead", project: "scratchpaypaw" } } },
      pending: [row({ msclkid: "ms-1" })],
      env: { MICROSOFT_ACCOUNT: "999888777", MICROSOFT_CONVERSION_NAME: "Env goal", MICROSOFT_PROJECT: "envproj" },
      adkitStdout: MS_OK,
    });
    expect(r.code).toBe(0);
    expect(r.adkitCalls).toHaveLength(1);
    const call = r.adkitCalls[0]!;
    expect(isMicrosoft(call)).toBe(true);
    expect(argAfter(call, "--account")).toBe("151234567");
    expect(argAfter(call, "--project")).toBe("scratchpaypaw");
    expect(msPayload(call).AccountId).toBe(151234567);
    expect(msPayload(call).OfflineConversions[0]!.ConversionName).toBe("Sold lead");
    expect(msPayload(call).OfflineConversions[0]!.MicrosoftClickId).toBe("ms-1");
    expect(r.acks).toEqual([{ lead_id: "lead-1", status: "uploaded" }]);
  });

  it("falls back to MICROSOFT_PROJECT, then ADKIT_PROJECT, when the route has no project", async () => {
    const routing = { b: { microsoft: { account: "151234567", conversionName: "Sold lead" } } };
    const withMsProject = await runDrain({
      routing, pending: [row({ msclkid: "ms-1" })],
      env: { MICROSOFT_PROJECT: "msproj", ADKIT_PROJECT: "global" }, adkitStdout: MS_OK,
    });
    expect(argAfter(withMsProject.adkitCalls[0]!, "--project")).toBe("msproj");
    const globalOnly = await runDrain({
      routing, pending: [row({ msclkid: "ms-1" })], env: { ADKIT_PROJECT: "global" }, adkitStdout: MS_OK,
    });
    expect(argAfter(globalOnly.adkitCalls[0]!, "--project")).toBe("global");
  });

  it("uses the env Microsoft pair for a brand the map does not route for Microsoft", async () => {
    const r = await runDrain({
      routing: { other: { microsoft: { account: "151234567", conversionName: "Sold lead" } } },
      pending: [row({ msclkid: "ms-1" })],
      env: { MICROSOFT_ACCOUNT: "999888777", MICROSOFT_CONVERSION_NAME: "Env goal" },
      adkitStdout: MS_OK,
    });
    expect(r.adkitCalls).toHaveLength(1);
    const call = r.adkitCalls[0]!;
    expect(argAfter(call, "--account")).toBe("999888777");
    expect(msPayload(call).AccountId).toBe(999888777);
    expect(msPayload(call).OfflineConversions[0]!.ConversionName).toBe("Env goal");
    expect(r.acks).toEqual([{ lead_id: "lead-1", status: "uploaded" }]);
  });

  it("defers an msclkid row with no Microsoft route and no env pair, with a loud log line", async () => {
    const r = await runDrain({
      routing: { b: { account: "1234567890", conversionAction: "555" } },
      pending: [row({ msclkid: "ms-1" })],
      adkitStdout: MS_OK,
    });
    expect(r.code).toBe(0);
    expect(r.adkitCalls).toEqual([]);
    expect(r.acks).toHaveLength(1);
    expect(r.acks[0]!.status).toBe("deferred");
    expect(r.stdout).toContain("no Microsoft route for brand=b hostname=b.example.com");
  });

  it("defers a gclid row of a Microsoft-only brand when another brand has a Google pair", async () => {
    const r = await runDrain({
      routing: {
        b: { microsoft: { account: "151234567", conversionName: "Sold lead" } },
        other: { account: "4811219623", conversionAction: "7754587837" },
      },
      pending: [row({ gclid: "g-1" })],
      env: { GOOGLE_ADS_ACCOUNT: "1234567890", GOOGLE_CONVERSION_ACTION: "555" },
      adkitStdout: GOOGLE_OK,
    });
    expect(r.adkitCalls).toEqual([]);
    expect(r.acks).toHaveLength(1);
    expect(r.acks[0]!.status).toBe("deferred");
    expect(r.stdout).toContain("no route for brand=b");
  });

  it("uploads a gclid row to the legacy env Google account when the map holds only Microsoft entries", async () => {
    const r = await runDrain({
      routing: { b: { microsoft: { account: "151234567", conversionName: "Sold lead" } } },
      pending: [row({ gclid: "g-1" })],
      env: { GOOGLE_ADS_ACCOUNT: "1234567890", GOOGLE_CONVERSION_ACTION: "555", GOOGLE_PROJECT: "gproj" },
      adkitStdout: GOOGLE_OK,
    });
    expect(r.adkitCalls).toHaveLength(1);
    const call = r.adkitCalls[0]!;
    expect(isGoogle(call)).toBe(true);
    expect(argAfter(call, "--account")).toBe("1234567890");
    expect(argAfter(call, "--project")).toBe("gproj");
    const data = JSON.parse(argAfter(call, "--data")!) as { conversions: { conversionId: string; gclid: string }[] };
    expect(data.conversions[0]).toMatchObject({ conversionId: "555", gclid: "g-1" });
    expect(r.acks).toEqual([{ lead_id: "lead-1", status: "uploaded" }]);
  });

  it("sends a row with both click ids to Microsoft only", async () => {
    const r = await runDrain({
      routing: {
        b: {
          account: "4811219623", conversionAction: "7754587837",
          microsoft: { account: "151234567", conversionName: "Sold lead" },
        },
      },
      pending: [row({ gclid: "g-1", msclkid: "ms-1" })],
      adkitStdout: MS_OK,
    });
    expect(r.adkitCalls).toHaveLength(1);
    expect(isMicrosoft(r.adkitCalls[0]!)).toBe(true);
    expect(r.adkitCalls.filter(isGoogle)).toEqual([]);
    expect(argAfter(r.adkitCalls[0]!, "--account")).toBe("151234567");
    expect(r.acks).toEqual([{ lead_id: "lead-1", status: "uploaded" }]);
  });

  it("acks a Microsoft PartialErrors answer as failed", async () => {
    const r = await runDrain({
      routing: { b: { microsoft: { account: "151234567", conversionName: "Sold lead" } } },
      pending: [row({ msclkid: "ms-1" })],
      adkitStdout: '{"results":[{"raw":{"PartialErrors":[{"ErrorCode":"InvalidConversionName","Message":"bad"}]}}]}',
    });
    expect(r.adkitCalls).toHaveLength(1);
    expect(r.acks).toHaveLength(1);
    expect(r.acks[0]!.status).toBe("failed");
    expect(r.acks[0]!.error).toContain("InvalidConversionName");
  });

  it("acks a Microsoft duplicate PartialErrors answer as uploaded", async () => {
    const r = await runDrain({
      routing: { b: { microsoft: { account: "151234567", conversionName: "Sold lead" } } },
      pending: [row({ msclkid: "ms-1" })],
      adkitStdout: '{"results":[{"raw":{"PartialErrors":[{"ErrorCode":"X","Message":"Duplicate conversion"}]}}]}',
    });
    expect(r.acks).toEqual([{ lead_id: "lead-1", status: "uploaded" }]);
  });

  it("logs a no-Google-route line for a Microsoft-only map and not when a Google pair exists", async () => {
    const line = "[routing] no Google route in map: gclid rows use legacy GOOGLE_ADS_ACCOUNT";
    const msOnly = await runDrain({
      routing: { b: { microsoft: { account: "151234567", conversionName: "Sold lead" } } },
      pending: [],
    });
    expect(msOnly.stdout).toContain(line);
    const withGoogle = await runDrain({
      routing: { b: { account: "4811219623", conversionAction: "7754587837" } },
      pending: [],
    });
    expect(withGoogle.stdout).not.toContain(line);
  });
});
