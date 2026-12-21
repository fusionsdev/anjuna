# Per-brand Microsoft Ads conversion routing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each brand's msclkid conversions upload to that brand's own Microsoft Ads account, set in the panel.

**Architecture:** Three nullable `brand_runtime` columns hold the Microsoft route. Core adds a `microsoft` object to each entry of `GET /api/conversions/routing`. A forked `scripts/drain/drain.mjs` routes msclkid rows per brand with env fallback; `refresh-routing.mjs` and `spend-sync.mjs` accept the new entry shape. The panel money section edits the three fields through the existing brand PATCH.

**Tech Stack:** TypeScript strict, zod, Cloudflare Workers + D1, Vitest (`@cloudflare/vitest-pool-workers` for core), plain Node 20 `.mjs` for drain scripts, React for the panel.

**Spec:** `docs/superpowers/specs/2026-12-21-microsoft-per-brand-routing-design.md`

## Global Constraints

- `packages/contracts/test/v1/drain.mjs` stays byte-identical; its hash test in `packages/contracts/test/drain.test.ts` must still pass unchanged.
- The pending and ack contract (`packages/contracts/src/drain.ts`) does not change.
- `microsoft_ads_account`: 6 to 12 digits, regex `/^\d{6,12}$/` (reuse `MicrosoftAdsAccount` from `brand-draft.ts`).
- `microsoft_conversion_name`: 1 to 100 characters, no control characters, no leading or trailing space.
- `microsoft_adkit_project`: same rule as `AdkitProject`, `/^[A-Za-z0-9_-]{1,64}$/`.
- Routing entry keys: `account`, `conversionAction`, `project` (Google, unchanged) and `microsoft: { account, conversionName, project? }`.
- No deploy, no VPS change, no real AdKit, Google or Microsoft call. Tests use a fake `adkit` on PATH.
- Panel labels: Thai first, English in parentheses, the style of `ROUTE_FIELDS` in `ConfigPanel.tsx`.
- One branch, one PR, named after the task's Linear issue (AGENTS.md). Do not merge.

## Review Focus

1. A brand with only Microsoft set: its gclid rows must be `deferred` when the map has another Google entry, never uploaded with `account: undefined`. Test in Task 4.
2. A Microsoft-only map on a host that still uses `GOOGLE_ADS_ACCOUNT` legacy mode: gclid rows must upload to the env account. Test in Task 4.
3. A half-set Microsoft route (account without goal name, or the reverse) must leave `microsoft` out of the entry. Test in Task 3.
4. A conversion name with a trailing space or a newline typed in the panel must be blocked before save, and refused by core and by the D1 CHECK. Tests in Tasks 1, 2 and 6.
5. `spend-sync.mjs` given a Microsoft-only entry must exit 0 and send no AdKit call for that brand. Test in Task 5.

---

### Task 1: Contracts

**Files:**
- Modify: `packages/contracts/src/common.ts`
- Modify: `packages/contracts/src/admin-api.ts`
- Test: `packages/contracts/test/admin-api.test.ts`

**Interfaces:**
- Produces:
  - `MicrosoftConversionName` in `common.ts`: `z.string().min(1).max(100)` plus refines "equals its own trim" and "no character in U+0000 to U+001F or U+007F", message `"Invalid microsoft_conversion_name"`.
  - `MicrosoftAdsAccount` re-exported from `common.ts` (move it there from `brand-draft.ts`; `brand-draft.ts` imports it back).
  - `BrandConfig` gains `microsoft_ads_account`, `microsoft_conversion_name`, `microsoft_adkit_project`, each `.nullable().optional()`. Core always sends them; optional keeps an older core and existing fixtures parsing.
  - `BrandPatchRequest` gains the same three keys as `.nullable().optional()`.
  - `BRAND_PATCH_FIELDS` and `BRAND_PATCH_FIELD_GROUPS.money_routing.fields` gain the three names.
  - `DrainRoutingEntry` and `DrainRoutingMap = z.record(BrandId, DrainRoutingEntry)` in `admin-api.ts`. Entry: strict object with optional `account: GoogleAdsAccount`, `conversionAction: GoogleConversionAction`, `project: AdkitProject`, `microsoft: z.strictObject({ account: MicrosoftAdsAccount, conversionName: MicrosoftConversionName, project: AdkitProject.optional() })`. Refine: `account` and `conversionAction` both present or both absent; at least one of the Google pair or `microsoft` present.

- [ ] **Step 1: Write the failing tests** in `admin-api.test.ts`, `describe("Microsoft routing contract")`:
  - `MicrosoftConversionName` accepts `"Sold lead"`, `"a"`, a 100-char string; rejects `""`, `" lead"`, `"lead "`, `"a\nb"`, a 101-char string.
  - `BrandPatchRequest.parse({ microsoft_ads_account: "151234567", microsoft_conversion_name: "Sold lead", microsoft_adkit_project: "scratchpaypaw" })` succeeds; `{ microsoft_ads_account: "F1234ABC" }` fails.
  - `DrainRoutingEntry` accepts Google only, Microsoft only, both; rejects `{}`, `{ account: "1234567890" }` (no action), `{ microsoft: { account: "151234567" } }` (no name).
  - `BRAND_PATCH_FIELD_GROUPS.money_routing.fields` contains all three names.
- [ ] **Step 2: Run** `cd packages/contracts && bunx vitest run test/admin-api.test.ts`. Expected: FAIL on missing exports.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run** the same command, then `bun run typecheck` at the root. Expected: PASS, no type errors.
- [ ] **Step 5: Commit** `feat(contracts): per-brand Microsoft route fields and routing entry schema`.

### Task 2: D1 migration and core brand GET/PATCH

**Files:**
- Create: `packages/leads-db/migrations/0031_brand_microsoft_route.sql`
- Modify: `workers/core/src/admin/index.ts` (`BrandRow`, `brandColumns`, the row-to-`BrandConfig` mapper, the PATCH `candidates` list)
- Test: `workers/core/test/admin.test.ts`, `packages/leads-db/test/leads-db.test.ts`

**Interfaces:**
- Consumes: Task 1 `BrandPatchRequest`, `BrandConfig`.
- Produces: `brand_runtime.microsoft_ads_account`, `microsoft_conversion_name`, `microsoft_adkit_project` (TEXT, NULL default). `GET /admin/brands/:id` returns the three keys, null when unset. PATCH writes them with one audit row per changed field, as for `google_ads_account`.

- [ ] **Step 1: Write the failing tests.**
  - `leads-db.test.ts`: after migrations, `UPDATE brand_runtime SET microsoft_ads_account = '12345'` throws (CHECK); `'151234567'` succeeds; `microsoft_conversion_name = ' x'`, `'x '`, `char(10)` inside, and a 101-char value throw; `'Sold lead'` succeeds.
  - `admin.test.ts`, next to the Google route PATCH test at line ~586: PATCH `{ microsoft_ads_account: "151234567", microsoft_conversion_name: "Sold lead", microsoft_adkit_project: "scratchpaypaw" }` as owner returns `changed` with the three names; GET returns them; audit `before_json` is all null. PATCH `{ microsoft_conversion_name: "lead " }` returns 400. PATCH as a non-owner role returns 403. PATCH `{ microsoft_ads_account: null }` clears it.
- [ ] **Step 2: Run** `cd workers/core && bunx vitest run test/admin.test.ts` and `cd packages/leads-db && bunx vitest run`. Expected: FAIL.
- [ ] **Step 3: Write the migration** in the style of `0012_brand_drain_route.sql`. CHECKs: account `length BETWEEN 6 AND 12 AND NOT GLOB '*[^0-9]*'`; name `length BETWEEN 1 AND 100 AND name = trim(name) AND name NOT GLOB '*[' || char(1) || '-' || char(31) || char(127) || ']*'`; project same as `adkit_project`.
- [ ] **Step 4: Extend** `BrandRow`, `brandColumns`, the mapper and `candidates` with the three columns (same column and field names).
- [ ] **Step 5: Run** the Step 2 commands. Expected: PASS.
- [ ] **Step 6: Commit** `feat(core): store and edit per-brand Microsoft route (migration 0031)`.

### Task 3: Core routing endpoint

**Files:**
- Modify: `workers/core/src/conversions.ts` (`handleConversionsRouting`)
- Test: `workers/core/test/drain.test.ts` (`describe("GET /api/conversions/routing ...")`, line ~109)

**Interfaces:**
- Consumes: Task 2 columns; Task 1 `DrainRoutingMap`.
- Produces: response body that parses with `DrainRoutingMap`. Selection: Google pair set OR (`microsoft_ads_account` AND `microsoft_conversion_name` set), ordered by `brand_id`.

- [ ] **Step 1: Write the failing tests:** five brands, (a) Google only, (b) Microsoft only with project, (c) both, (d) neither, (e) Microsoft account without name. Expected body:
  `{ a: { account, conversionAction }, b: { microsoft: { account, conversionName, project } }, c: { account, conversionAction, project?, microsoft: { account, conversionName } } }`. Keys `d` and `e` absent. Body parses with `DrainRoutingMap`. Keep the existing test that runs the V1 drain against a Google-only map passing.
- [ ] **Step 2: Run** `cd workers/core && bunx vitest run test/drain.test.ts`. Expected: FAIL on (b) and (c).
- [ ] **Step 3: Implement** the selection and entry building in `handleConversionsRouting`. Keep the doc comment accurate.
- [ ] **Step 4: Run** the Step 2 command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): serve Microsoft route in drain routing map`.

### Task 4: Forked drain

**Files:**
- Create: `scripts/drain/drain.mjs` (copy of `packages/contracts/test/v1/drain.mjs`, then the changes below)
- Create: `scripts/test/drain-microsoft-routing.test.ts`
- Create: `scripts/test/helpers/run-drain.ts` (local core stand-in plus fake `adkit`)
- Create: `docs/runbooks/microsoft-routing.md`

**Interfaces:**
- Consumes: routing entry shape from Task 1 (read as plain JSON; the `.mjs` has no dependencies).
- Produces:
  - `resolveMicrosoftRoute(row) -> { account, conversionName, project } | null` in `drain.mjs`: map lookup by `brand` then `hostname` with `normalizeKey`; hit needs `hit.microsoft`; miss falls back to `MICROSOFT_ACCOUNT` + `MICROSOFT_CONVERSION_NAME` (+ `MICROSOFT_PROJECT`) when both env values are set; else null.
  - `uploadMicrosoft(row, route)` uses `route.account`, `route.conversionName`, `route.project || MICROSOFT_PROJECT` (then `ADKIT_PROJECT` through `adkitArgs`). Null route returns `{ status: "skipped", error: "no Microsoft route for brand=<b> hostname=<h>" }`.
  - `resolveRoute(row)` (Google): a map hit counts only when it has both `account` and `conversionAction`. When the map holds zero entries with the Google pair, use the legacy env pair exactly as V1 does with no map.
  - `runDrain({ routing, pending, env, adkitStdout }) -> { acks, adkitCalls: string[][], stdout, code }` in `run-drain.ts`. It serves `/api/conversions/pending` and `/api/conversions/ack`, writes a `/bin/sh` `adkit` script into a temp PATH dir that appends its argv (one JSON line) to a log file and prints `adkitStdout`, and passes `BRAND_ROUTING_JSON` from `routing`.

- [ ] **Step 1: Write the failing tests** in `drain-microsoft-routing.test.ts`. Fake output for Microsoft success: `{"results":[{"raw":{"PartialErrors":[]}}]}`; for Google success: `{"upload":{"uploadedCount":1,"results":[{}]}}`.
  1. msclkid row, brand `b` mapped with `microsoft: { account: "151234567", conversionName: "Sold lead", project: "scratchpaypaw" }`: one adkit call with `--account 151234567`, `--project scratchpaypaw`, payload `ConversionName` `"Sold lead"` and `AccountId` `151234567`; ack status `uploaded`.
  2. msclkid row, brand unmapped for Microsoft, env `MICROSOFT_ACCOUNT=999888777`, `MICROSOFT_CONVERSION_NAME=Env goal`: call uses `999888777` and `Env goal`.
  3. msclkid row, no route, no env: zero adkit calls; ack status `deferred`; stdout contains `no Microsoft route for brand=`.
  4. gclid row of a Microsoft-only brand while another brand has a Google pair: zero adkit calls; ack `deferred`.
  5. gclid row with a Microsoft-only map and env `GOOGLE_ADS_ACCOUNT=1234567890`, `GOOGLE_CONVERSION_ACTION=555`: one call with `--account 1234567890`; ack `uploaded`.
  6. Row with both gclid and msclkid, brand mapped for both: one Microsoft call, zero Google calls.
  7. Microsoft upload returning `PartialErrors: [{ ErrorCode: "InvalidConversionName", Message: "bad" }]`: ack `failed`.
- [ ] **Step 2: Run** `cd scripts && bunx vitest run test/drain-microsoft-routing.test.ts`. Expected: FAIL (file missing).
- [ ] **Step 3: Copy** the vendored V1 file to `scripts/drain/drain.mjs` and add a header comment listing its differences from V1 @ `8404ec2`.
- [ ] **Step 4: Implement** the Produces changes in `scripts/drain/drain.mjs`. Update the header env doc for per-brand Microsoft.
- [ ] **Step 5: Run** the Step 2 command and `cd packages/contracts && bunx vitest run test/drain.test.ts`. Expected: both PASS; the V1 hash test is untouched.
- [ ] **Step 6: Write** `docs/runbooks/microsoft-routing.md` with the spec's four install steps and the check: after step 2, the drain log prints `[routing] per-brand routing active` and a Microsoft brand's row logs `uploaded`.
- [ ] **Step 7: Commit** `feat(drain): route msclkid conversions per brand`.

### Task 5: refresh-routing and spend-sync

**Files:**
- Modify: `scripts/drain/refresh-routing.mjs` (`invalidReason`)
- Modify: `scripts/drain/spend-sync.mjs` (the loop over `routing` near line 259)
- Modify: `scripts/drain/README.md`
- Test: `scripts/test/drain-refresh-routing.test.ts`, `scripts/test/drain-spend-sync.test.ts`

**Interfaces:**
- Consumes: routing entry shape (Task 1), validated by hand in plain JS with the Global Constraints regexes.
- Produces: `invalidReason(map)` returns null for the four valid shapes in Task 1; returns `"<key>: microsoft.account is not 6 to 12 digits"`, `"<key>: microsoft.conversionName is invalid"`, `"<key>: no Google pair and no microsoft route"`, `"<key>: account and conversionAction must be set together"`. spend-sync filters `Object.entries(routing)` to entries with both `account` and `conversionAction` before both loops.

- [ ] **Step 1: Write the failing tests.**
  - refresh-routing: core returns `{ b: { microsoft: { account: "151234567", conversionName: "Sold lead" } } }`: file written, stdout `routing refreshed: 1 brand(s)`. Core returns `{ b: { microsoft: { account: "12", conversionName: "x" } } }`: exit 1, old file kept, stderr names `microsoft.account`.
  - spend-sync: routing `{ a: { account: "1234567890", conversionAction: "5" }, b: { microsoft: { account: "151234567", conversionName: "Sold lead" } } }`: fake runner sees no `--account undefined` and no call for `b`; exit 0.
- [ ] **Step 2: Run** `cd scripts && bunx vitest run test/drain-refresh-routing.test.ts test/drain-spend-sync.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces changes.
- [ ] **Step 4: Run** the Step 2 command. Expected: PASS.
- [ ] **Step 5: Update** `scripts/drain/README.md`: the shipped drain is `scripts/drain/drain.mjs`; the vendored copy is the V1 reference; copy `drain.mjs`, `refresh-routing.mjs` and `spend-sync.mjs` together; link `docs/runbooks/microsoft-routing.md`.
- [ ] **Step 6: Commit** `feat(drain): accept Microsoft routes in refresh-routing and spend-sync`.

### Task 6: Panel money section

**Files:**
- Modify: `apps/web/src/client/screens/ConfigPanel.tsx` (`MoneySection`)
- Modify: `apps/web/src/server/mock-core.ts` (store and return the three fields)
- Create: `apps/web/test/config-panel-microsoft.ui.test.tsx`

**Interfaces:**
- Consumes: Task 1 `BrandConfig` fields, `MicrosoftAdsAccount`, `MicrosoftConversionName`, `AdkitProject`; existing `onSave(m: BrandPatchRequest)`.
- Produces: a `MS_ROUTE_FIELDS` list next to `ROUTE_FIELDS` with labels `บัญชี Microsoft Ads (Microsoft Ads Account ID)`, `ชื่อ conversion goal (Conversion goal name)`, `โปรเจกต์ AdKit ฝั่ง Microsoft (Microsoft AdKit project)`, and one save button `บันทึกเส้นทาง Microsoft (Save Microsoft route)`. The old profile-backed field and its button are removed from this section; `onSaveMicrosoft` and the `microsoft` prop stay only to show the hint `ค่าเดิมในโปรไฟล์: <value> (Old profile value)` when the core field is empty and the profile has a value. Status line: `ส่ง conversion เข้าบัญชีของแบรนด์นี้ (Routed to this brand's account)` when account and name are set, else `ใช้บัญชีกลางบน VPS ถ้าตั้งไว้ (Uses the VPS env account, if set)`.

- [ ] **Step 1: Write the failing tests:**
  1. Typing `151234567`, `Sold lead`, `scratchpaypaw` and clicking save calls `onSave` with exactly those three keys.
  2. Typing `lead ` (trailing space) disables save and shows an error; `F1234ABC` in the account does the same.
  3. Clearing a saved account sends `microsoft_ads_account: null`.
  4. Brand with empty core fields and profile value `654321`: the account input is empty and the hint text contains `654321`.
  5. Status line switches from the env text to the routed text once account and name are both filled and saved.
- [ ] **Step 2: Run** `cd apps/web && bunx vitest run test/config-panel-microsoft.ui.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces changes and the mock-core storage.
- [ ] **Step 4: Run** the Step 2 command plus `test/brand-edit.ui.test.tsx test/config-panel-conversion.ui.test.tsx`. Expected: PASS. Update any assertion there that names the removed button.
- [ ] **Step 5: Run** `bun run typecheck` and `bun run test` at the root. Expected: all green.
- [ ] **Step 6: Commit** `feat(web): per-brand Microsoft route in the money section`.
