import { describe, expect, it, vi } from "vitest";
import { createBrandWorker, type BrandWorkerConfig } from "../src/index.js";
import { MockCoreClient } from "../src/testing.js";
import { HANDOFF } from "./helpers.js";

const INDEX = `<!doctype html><html><head><title>See estimated payments for installment loans</title><meta name="description" content="Estimate payments on $500 to $5,000 and check referral availability in your ZIP code."></head><body><h1><span data-kw>installment loans</span></h1><form data-cta method="get" action="/go"><button type="submit">Get Offer Now</button></form></body></html>`;
const PRIVACY = `<!doctype html><html><head><title>Privacy Policy</title><meta name="description" content="How this loan referral website handles your browsing selections and privacy choices."></head><body><h1>Privacy</h1></body></html>`;
const CONTACT = `<!doctype html><html><head><title>Contact</title><meta name="description" content="Contact the referral website."></head><body><h1>Contact</h1></body></html>`;
const FORM = `<!doctype html><html><head><title>Request</title></head><body><script type="application/json" id="cfg">{}</script></body></html>`;

const PAGES: Record<string, string> = {
  "/index.html": INDEX,
  "/privacy/index.html": PRIVACY,
  "/terms/index.html": "<!doctype html><html><head><title>Terms &amp; Conditions</title><meta name=\"description\" content=\"Terms.\"></head><body></body></html>",
  "/lending-policy/index.html": "<!doctype html><html><head><title>Lending Policy</title><meta name=\"description\" content=\"Lending.\"></head><body></body></html>",
  "/disclosures/index.html": "<!doctype html><html><head><title>Disclosures</title><meta name=\"description\" content=\"Disclosures.\"></head><body></body></html>",
  "/fraud/index.html": "<!doctype html><html><head><title>Fraud</title><meta name=\"description\" content=\"Fraud.\"></head><body></body></html>",
  "/ccpa/index.html": "<!doctype html><html><head><title>CCPA Notice</title><meta name=\"description\" content=\"CCPA.\"></head><body></body></html>",
  "/do-not-sell/index.html": "<!doctype html><html><head><title>Do Not Sell</title><meta name=\"description\" content=\"Do not sell.\"></head><body></body></html>",
  "/e-consent/index.html": "<!doctype html><html><head><title>E-Consent</title><meta name=\"description\" content=\"E-consent.\"></head><body></body></html>",
  "/contact/index.html": CONTACT,
  "/_f/index.html": FORM,
};

function brand(overrides: Partial<BrandWorkerConfig> = {}) {
  const core = new MockCoreClient();
  const assets = { fetch: vi.fn(async (request: Request) => {
    const body = PAGES[new URL(request.url).pathname];
    return body ? new Response(body, { headers: { "content-type": "text/html" } }) : new Response("missing", { status: 404 });
  }) };
  const worker = createBrandWorker({
    brand_id: "brand-a", hostname: "bearlendnow.com", brand: "BearLendNow", formRoute: "/request",
    amount_buckets: [500, 750, 1000, 1750, 5000], core, assets, ...overrides,
  });
  return { get: (path: string, init?: RequestInit) => worker.fetch(new Request(`https://bearlendnow.com${path}`, init)), assets };
}

describe("canonical and Open Graph", () => {
  it.each([
    ["/", "https://bearlendnow.com/", "See estimated payments for installment loans", "Estimate payments on $500 to $5,000 and check referral availability in your ZIP code."],
    ["/privacy/", "https://bearlendnow.com/privacy/", "Privacy Policy", "How this loan referral website handles your browsing selections and privacy choices."],
    ["/privacy", "https://bearlendnow.com/privacy/", "Privacy Policy", "How this loan referral website handles your browsing selections and privacy choices."],
    ["/contact/", "https://bearlendnow.com/contact/", "Contact", "Contact the referral website."],
  ] as const)("injects canonical and og tags on %s", async (path, canonical, title, description) => {
    const html = await (await brand().get(path)).text();
    expect(html).toContain(`<link rel="canonical" href="${canonical}">`);
    expect(html).toContain('<meta property="og:type" content="website">');
    expect(html).toContain(`<meta property="og:url" content="${canonical}">`);
    expect(html).toContain(`<meta property="og:title" content="${title}">`);
    expect(html).toContain(`<meta property="og:description" content="${description}">`);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html.match(/property="og:type"/g)).toHaveLength(1);
  });

  it("strips click IDs and keywords from the canonical URL", async () => {
    const html = await (await brand().get("/?gclid=abc&msclkid=ms&utm_source=ads&utm_campaign=c&keyword=loan")).text();
    expect(html).toContain('<link rel="canonical" href="https://bearlendnow.com/">');
    expect(html).toContain('<meta property="og:url" content="https://bearlendnow.com/">');
    expect(html).not.toContain("gclid=abc");
    expect(html).toContain('<input type="hidden" name="gclid" value="abc">');
    expect(html).toContain('<input type="hidden" name="msclkid" value="ms">');
    expect(html).toContain('<input type="hidden" name="utm_source" value="ads">');
    expect(html).toContain('<input type="hidden" name="keyword" value="loan">');
    expect(html).toContain(">Get Offer Now</button>");
  });

  it("does not duplicate Open Graph tags the template already has", async () => {
    const index = `<!doctype html><html><head><title>Harbor | Funding Options</title><meta name="description" content="Harbor helps you compare."><meta property="og:type" content="website"><meta property="og:url" content="https://old.example/"><meta property="og:title" content="Harbor | Funding Options"><meta property="og:description" content="Harbor helps you compare."><link rel="canonical" href="https://old.example/?utm=1"></head><body><span data-kw>Funding Options</span></body></html>`;
    const html = await (await brand({
      brand: "Brand A",
      text_defaults: { brand_name: "Harbor", title: "Harbor | Funding Options", description: "Harbor helps you compare." },
      assets: { fetch: async (request: Request) => new URL(request.url).pathname === "/index.html" ? new Response(index) : new Response("missing", { status: 404 }) },
    }).get("/?gclid=1")).text();
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html).toContain('<link rel="canonical" href="https://bearlendnow.com/">');
    expect(html).toContain('<meta property="og:url" content="https://bearlendnow.com/">');
    expect(html.match(/property="og:title"/g)).toHaveLength(1);
    expect(html).toContain('<meta property="og:title" content="Brand A | Funding Options">');
  });

  it("keeps labelled index og tags aligned with site-text, not the keyword title", async () => {
    const html = await (await brand({ keyword_default: "Bear Loan" }).get("/?keyword=scratchpay")).text();
    expect(html).toContain("<title>Bear Loan | BearLendNow</title>");
    expect(html).toContain('<meta property="og:title" content="See estimated payments for installment loans">');
    expect(html).toContain('<meta property="og:description" content="Estimate payments on $500 to $5,000 and check referral availability in your ZIP code.">');
  });

  it("leaves the form page without injected marketing tags", async () => {
    const html = await (await brand().get(`/request?${HANDOFF}`)).text();
    expect(html).toContain("<title>Request</title></head>");
    expect(html).not.toContain("canonical");
    expect(html).not.toContain("og:type");
  });
});

describe("sitemap.xml", () => {
  it("lists only the public pages the template ships", async () => {
    const response = await brand().get("/sitemap.xml");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    const xml = await response.text();
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    for (const path of ["/", "/privacy/", "/terms/", "/lending-policy/", "/disclosures/", "/fraud/", "/ccpa/", "/do-not-sell/", "/e-consent/", "/contact/"]) {
      expect(xml).toContain(`<loc>https://bearlendnow.com${path}</loc>`);
    }
    for (const path of ["/request", "/go", "/apply", "/thank-you.html", "/favicon.svg", "/index.html"]) {
      expect(xml).not.toContain(path);
    }
  });

  it("omits sitemap candidates the template does not ship", async () => {
    const xml = await (await brand({
      assets: { fetch: async (request: Request) => {
        const path = new URL(request.url).pathname;
        if (path === "/index.html" || path === "/privacy/index.html") return new Response("ok");
        return new Response("missing", { status: 404 });
      } },
    }).get("/sitemap.xml")).text();
    expect(xml).toContain("<loc>https://bearlendnow.com/</loc>");
    expect(xml).toContain("<loc>https://bearlendnow.com/privacy/</loc>");
    expect(xml).not.toContain("/contact/");
    expect(xml).not.toContain("/fraud/");
  });

  it("HEAD returns the sitemap headers and no body", async () => {
    const response = await brand().get("/sitemap.xml", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(await response.text()).toBe("");
  });
});
