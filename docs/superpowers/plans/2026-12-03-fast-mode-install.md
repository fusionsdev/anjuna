# Fast Mode Install Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An owner uploads a landing ZIP with a domain, name and keyword; one request seals it, creates the brand and starts the install.

**Architecture:** Template MCP gains `/fast-seal-zip` on the private service binding. It lints and writes an already sealed, archived version with `seal_mode = 'fast'`. The panel Worker gains `POST /api/brands/fast-install`, which runs the zone check, calls the binding, then reuses `createDraft` or `updateDraft` and `startInstall`. Server guards keep fast versions inside Fast Mode brands.

**Tech Stack:** TypeScript strict, zod 4, Cloudflare Workers, D1, R2, Vitest 4 (`@cloudflare/vitest-pool-workers`, jsdom), React 19.

**Spec:** `docs/superpowers/specs/2026-12-03-fast-mode-install-design.md`

**Execution:** native, in one session. Codex CLI reviews this plan and the finished branch (owner's instruction).

## Global Constraints

- AGENTS.md hard rules: no cloaking, clean brand bytes, no deploys, no real external calls, no secrets.
- `install.ts`, `receipt.ts`, `smoke.ts`, Core, brand-runtime and lead-form are not edited.
- Owner only: panel action `fastInstall: "owner"`; an employee gets 403.
- Archive limits: 30 MB, 2000 files, 10 MB per file (existing `readZip`).
- Screenshots and `similarity_check` are skipped, and no fingerprint row is written.
- Labels are Thai, as the Brands screen. No existing screen is restyled.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. The replacement ZIP for a failed brand names that brand's own domain: accepted, because the deny list excludes the brand's own id. Task 2.
2. Two requests seal the same bytes at once: both end with one version. Task 2.
3. An employee copies a fast version into another brand with the drafts API: 422 `template_fast_only`. Task 3.
4. Template MCP is older than the panel and answers 404: 502 `fast_seal_unavailable`, no brand row. Task 4.
5. A Fast Mode draft opens in the wizard: the contact and template steps do not block it. Task 3.

### Task 1: Migration and contracts

**Files:**
- Create: `packages/factory-db/migrations/0016_fast_seal.sql`, `packages/contracts/src/fast-install.ts`
- Modify: `packages/factory-db/src/index.ts`, `packages/contracts/src/index.ts`, `packages/contracts/src/template-review.ts`, `docs/PRODUCT-BRIEF.md` (TP-3)
- Test: `packages/factory-db/test/factory-db.test.ts`, `packages/contracts/test/fast-install.test.ts`

**Interfaces (produces):**
- `TEMPLATE_SEAL_MODES = ["reviewed","fast"]`, `TemplateSealMode` (factory-db)
- `FastInstallFields` (strict): `domain`, `name: BrandName`, `keyword_default: BrandDraftKeyword`, `contact?` (`BrandProfile.shape.contact`). `domain` is a plain string here; the panel parses it with `DraftDomain`.
- `FastSealResult` (strict): `status: "sealed" | "reused" | "needs_confirmation" | "rejected" | "already_reviewed" | "awaiting_approval"`, `template_version_id: string | null`, `issues`, `warnings` (both `TemplateSubmitIssue[]`)
- `FastInstallResponse` (strict): `brand_id`, `install_id`
- `fastTemplateId(domain): string` = `fast-` + domain, dots to dashes, cut to 63, trailing dashes removed
- `TemplateVersionSummary.seal_mode: z.enum(["reviewed","fast"]).default("reviewed")`

- [ ] Tests: an existing sealed row reads `reviewed` after 0016; `seal_mode = 'other'` is refused; updating `seal_mode` of a sealed row raises "sealed template versions are immutable"; `fastTemplateId("a.example.com") === "fast-a-example-com"`, its result parses as `TemplateId` for a 253 character domain; `FastInstallFields` accepts no contact and refuses an extra key.
- [ ] Run both suites: new tests fail.
- [ ] Implement. Column: `seal_mode TEXT NOT NULL DEFAULT 'reviewed' CHECK (seal_mode IN ('reviewed','fast'))`. TP-3 gains: "Fast Mode (owner only) seals a ZIP that passes the blocking lint without screenshots or a separate approval; it is marked `seal_mode = fast` and serves Fast Mode brands only."
- [ ] Run: pass. Commit.

### Task 2: `/fast-seal-zip` in template MCP

**Files:**
- Create: `workers/template-mcp/src/fast-seal.ts`
- Modify: `workers/template-mcp/src/import-service.ts`
- Test: `workers/template-mcp/test/fast-seal.test.ts`

**Interfaces:**
- Consumes: Task 1; `readZip`, `assembleZip`, `detectFramework`, `limitRejection`, `checkTemplate`, `otherBrands`, `extractTextDefaults`, `extractThemeVars`.
- Produces: `fastSealZip(env: Pick<Env,"FACTORY"|"ARTIFACTS">, input: { zip: Uint8Array; domain: string; brand_id: string | null; confirm_warnings: boolean; sealed_by: string; label: string }): Promise<FastSealResult>`
- HTTP: multipart `file`, `domain`, `brand_id` (empty = none), `confirm_warnings` (`"1"`), `sealed_by`, `label`. 200 with `FastSealResult`; 422 for bad input (as `/submit-zip`).

Order: archive checks, lint with `otherBrands(env, brand_id)`, block on errors, look up SHA-256, confirm warnings, R2 put, one D1 batch. A lookup result of `already_reviewed` or `awaiting_approval` is returned before asking for confirmation. Batch: `INSERT OR IGNORE` template with `archived_at`; the version (next number by subquery, `sealed`, `fast`); a `lint` certification; audit `template.fast_seal` (role `owner`). A UNIQUE failure rereads by SHA-256 once and otherwise retries the batch once.

- [ ] Tests: seals with the expected row (`status`, `seal_mode`, `sealed_by`, `archived_at` set, `text_defaults_json` set), one audit row, one lint row, no fingerprint row, object in R2; `takeScreenshot` is never called; each of a missing `data-kw`, a missing CTA form, an external script and another brand's domain returns `rejected` and stores nothing; a PII input returns `needs_confirmation`, stores nothing, and seals with `confirm_warnings`; same bytes return `reused`; same bytes are `rejected` for a second domain when they name the first brand; own `brand_id` domain in the ZIP is accepted; same bytes of a reviewed version give `already_reviewed` and of a certified one `awaiting_approval`; `Promise.all` of two equal calls gives one row; second ZIP for one domain is version 2; bad ZIP is 422.
- [ ] Run: fail. Implement. Run: pass. Commit.

### Task 3: Guards and contact rule in the panel Worker

**Files:**
- Modify: `apps/web/src/server/lifecycle.ts` (`createDraft`, `updateDraft`, `redeploy`, `wizardRedeploy`), `generate.ts` (`draftIssues`), `templates.ts` (summary `seal_mode`), `wizard.ts`, `apps/web/src/shared/wizard.ts` (`WizardDraft.seal_mode`), `apps/web/src/client/wizard/steps.ts`, `BrandWizard.tsx`, `workers/factory/src/workflows/upgrade-all.ts`
- Test: `apps/web/test/fast-install-api.test.ts`, `wizard-steps.test.ts`, `workers/factory/test/workflows.test.ts`

**Interfaces:**
- `createDraft(request, env, ctx, opts?: { fast?: boolean })`, `updateDraft(request, env, ctx, brandId, opts?: { fast?: boolean })`
- `draftIssues({..., seal_mode?: string | null })`: contact skipped when `fast`
- `ValidateContext.fast?: boolean` and `firstIncompleteStep(profile, { canEditTracking, fast? })`: contact not required when `fast`
- `WizardDraft.seal_mode?: "reviewed" | "fast"`
- `validateUpgradeSelection` target gains optional `seal_mode`; `fast` throws "Upgrade target is a Fast Mode template"
- Refusal body: 422 `{ error: "template_fast_only" }`

`redeploy` and `wizardRedeploy` refuse a fast version when the request changes the template. Duplicate is refused through `createDraft`. The wizard passes the draft's own template as `currentTemplateId` when `seal_mode` is `fast`, and contact becomes required when another template is selected.

- [ ] Tests: each of the five routes answers 422 `template_fast_only` for a foreign fast version; `updateDraft` keeping its own fast version works; generate of a fast draft without contact is 201; generate of a reviewed draft without contact is still 422; `wizardRedeploy` of a live fast brand without contact is accepted, and moving it to a reviewed template without contact is 422; step functions with `fast`; upgrade target refusal.
- [ ] Run: fail. Implement. Run: pass. Commit.

### Task 4: `POST /api/brands/fast-install`

**Files:**
- Create: `apps/web/src/server/fast-install.ts`
- Modify: `apps/web/src/server/panel-roles.ts`, `lifecycle.ts` (export `startInstall`), `wizard.ts` (export the zone read), `index.ts`
- Test: `apps/web/test/fast-install-api.test.ts`

**Interfaces:**
- `handleFastInstallRoute(request, env, path, ctx, email): Promise<Response | undefined>`
- `readZone(env, input): Promise<{ ok: true; zone: ZoneCheckResponse } | { ok: false; response: Response }>`
- Multipart request: `domain`, `name`, `keyword_default`, `phone`, `address`, `email`, `file`, `confirm_warnings`.

| Answer | Body |
|---|---|
| 201 | `FastInstallResponse` |
| 403 | `forbidden_role` |
| 409 | `{ error: "conflict", brand_id }` existing brand |
| 409 | `{ error: "confirm_warnings", warnings }` |
| 409 | `{ error: "template_already_reviewed" }` or `{ error: "template_awaiting_approval" }` |
| 422 | `{ error: "zone_not_ready", zone }`, `{ error: "template_rejected", issues, warnings }`, `{ error: "invalid", issues }` |
| 502 | `fast_seal_unavailable`, or the dispatch error plus `brand_id` |

Replacement: an existing brand in `draft` or `failed` with NULL `current_revision_id`, no active operation and a latest revision on a fast version goes through `updateDraft` with `{ fast: true }`.

- [ ] Tests: employee 403 without calling a binding; zone inactive or conflicting records call no template MCP; happy path 201 with one draft, one install row and dispatched revision; contact omitted gives no profile; used domain 409 with `brand_id`; each `FastSealResult` status maps as in the table and creates no brand; 404 from template MCP gives 502; a failed fast brand takes a new version and starts a second install; a live fast brand gives 409; dispatch failure returns `brand_id`.
- [ ] Run: fail. Implement. Run: pass. Commit.

### Task 5: Fast Mode screen

**Files:**
- Create: `apps/web/src/client/screens/FastInstall.tsx`
- Modify: `apps/web/src/client/api.ts`, `screens/BrandLifecycle.tsx`, `screens/TemplateTable.tsx`
- Test: `apps/web/test/fast-install.ui.test.tsx`

**Interfaces:** `FastInstall({ onClose(): void; onStarted(brandId: string, installId: string): void; onOpenBrand(brandId: string): void })`; `api.fastInstall(fields, file, confirmWarnings): Promise<FastInstallResponse>`.

The Brands screen shows "Fast Mode" beside the new-brand button for an owner. `onStarted` selects the brand, whose history recovery already polls `InstallProgress`. A note under contact says: "ถ้าเว้นว่าง เว็บจะใช้ข้อความติดต่อที่อยู่ใน ZIP". Templates and the brand detail show a "Fast" pill.

- [ ] Tests: owner sees the button and an employee does not; submit sends the fields; rejected issues list rule, file, message and fix; `confirm_warnings` shows the list and the second button resends with confirmation; changing the file clears a pending confirmation; conflict offers to open the brand; success calls `onStarted`.
- [ ] Run: fail. Implement. Run: pass. Commit.

### Codex plan review: amendments (they override the tasks above)

1. Task 4 applies `sessionWriteAllowed` before the body is read; a cross-site request gets 403 and calls no binding.
2. Task 2 lints, extracts, hashes and stores one file map: `normalizeRoot(templateZipRoot(readZip(zip)))`, after `detectTemplateZip`. Test: `dist/` wrapped ZIP with an outside file stores only `dist/` content.
3. Replacement inserts a new revision (number + 1) in one batch gated on the brand state and latest revision, instead of `updateDraft`. Retry refuses an install whose `to_revision_id` is not the latest revision while the brand was never live.
4. The Fast Mode deny list includes retired brands and excludes only the replacement brand.
5. `template_id` is `fast-` plus 20 hex characters of the ZIP SHA-256, name `Fast: <domain> <8 hex>`, always version 1. Both picker reads also filter `seal_mode = 'reviewed'`. `fastTemplateId(domain)` is dropped.
6. A replacement with blank contact removes the stored contact and keeps the other profile groups.
7. `LifecycleBrandSummary.seal_mode` (optional) feeds the brand detail pill.
8. Task 6 runs root `bun run typecheck` and `bun run test`; a factory test runs the install preflight on a fast-sealed row.

### Task 6: Verification and review

- [ ] `bun run typecheck` at root: exit 0. Suites of contracts, factory-db, factory, template-mcp and web pass, or a failure is shown to exist on `7d91e4b`.
- [ ] Codex reviews the branch diff read-only. Confirmed findings are fixed with a test.
