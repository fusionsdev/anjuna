# Per-brand Microsoft Ads conversion routing

Date: 2026-12-21. Status: draft for owner review.

## Intent

The owner runs Google Ads and Microsoft Ads at the same time. Each brand uses its own Microsoft Ads account. Today the panel has one Microsoft field per brand (account number), and the drain never reads it. `drain.mjs` uploads every msclkid row to the single account in the VPS env (`MICROSOFT_ACCOUNT`, `MICROSOFT_CONVERSION_NAME`, `MICROSOFT_PROJECT`). So every brand's Microsoft conversions go to one account, or fail with `missing Microsoft env` when the env is unset.

After this change, the owner types each brand's Microsoft account, conversion goal name and AdKit project in the panel. The drain uploads each msclkid row to its own brand's account, the same way it already routes gclid rows per brand.

## Goals

1. Three new per-brand fields in the panel's money section: Microsoft account, Microsoft conversion goal name, Microsoft AdKit project.
2. Core serves them in `GET /api/conversions/routing` next to the Google route.
3. The drain uploads each msclkid row with its brand's Microsoft route.
4. Brands with no Microsoft route keep today's behavior when the VPS env is set (env fallback).

## Non-goals

- Creating the Microsoft conversion goal automatically (the Google side has `conversion-sync.mjs`; Microsoft gets nothing like it here).
- Microsoft spend sync, Microsoft campaigns in the panel, AdKit directory sync for Microsoft accounts.
- Microsoft fields in the brand wizard. The wizard's tracking step stays Google only.
- The global Microsoft account on the Settings screen. It stays as it is. Its removal goes under "Proposed (out of scope)".
- Any UET tag or Microsoft script on brand pages. Offline conversion upload by msclkid needs none, and brand bytes stay unchanged.

## Anti-goals

- A conversion uploaded to another brand's Microsoft account.
- A conversion uploaded twice. One uploader (`drain.mjs`) handles every row.
- Real conversions burned to `dead` while routing is wrong. A row with no usable route is skipped and stays pending, the rule V1 already applies to gclid rows.

## Constraints

- AGENTS.md hard rules hold: no deploy, no VPS change, no real AdKit or Microsoft call in this work. Install on the VPS is an owner action (Wave 4).
- The pending and ack contract (`packages/contracts/src/drain.ts`) stays byte-compatible. Only the routing response changes.
- `packages/contracts/test/v1/drain.mjs` stays byte-identical to V1 and keeps its hash test. It is the V1 reference.
- D1 only. Cloudflare only.

## Approaches

| | How | Trade-off |
|---|---|---|
| A (picked) | Per-brand Microsoft fields join the routing map. A forked `drain.mjs` reads them per brand, with env fallback. | One uploader, small change. Ends the "drain.mjs is byte-for-byte V1" rule for the shipped drain. |
| B | `drain.mjs` untouched. A second script uploads msclkid rows per brand. Core hides those rows from `/pending` and serves them on a new route. | Keeps the V1 rule. Two uploaders split one queue, so a split bug duplicates or loses conversions. |
| C | Run `drain.mjs` once per brand with that brand's env. | Rejected: `drain.mjs` claims every pending row and sends msclkid rows before any brand check, so each run uploads other brands' rows. |

The owner picked A on 2026-12-21.

## Design

### 1. Storage (leads D1)

New migration adds three nullable columns to `brand_runtime`, with CHECK constraints in the style of `0012_brand_drain_route.sql`:

| Column | Rule |
|---|---|
| `microsoft_ads_account` | 6 to 12 digits (same regex as `MicrosoftAdsAccount` in `brand-draft.ts`) |
| `microsoft_conversion_name` | 1 to 100 characters, no control characters, no leading or trailing space |
| `microsoft_adkit_project` | same rule as `AdkitProject` |

`brand_runtime` becomes the source of truth for the Microsoft route, as it is for the Google route.

### 2. Contracts

- `BrandConfig` and the brand PATCH request gain the three fields, nullable. Null clears a field.
- New `MicrosoftConversionName` schema in `common.ts`.
- New schema for the routing response. Each entry is:

```json
{
  "account": "1234567890",
  "conversionAction": "987654321",
  "project": "petvet",
  "microsoft": { "account": "151234567", "conversionName": "Sold lead", "project": "scratchpaypaw" }
}
```

  `account` and `conversionAction` appear only when both Google fields are set. `project` appears only when `adkit_project` is set. `microsoft` appears only when Microsoft account and conversion name are both set. `microsoft.project` appears only when `microsoft_adkit_project` is set.

### 3. Core

`handleConversionsRouting` (`workers/core/src/conversions.ts`) selects brands where the Google pair is set OR the Microsoft pair is set, and builds entries as above. A brand with neither stays out of the map.

### 4. Drain

- `scripts/drain/drain.mjs` is new: a copy of the vendored V1 file plus the changes below. It is the file the VPS runs from now on.
- An msclkid row resolves its Microsoft route by `brand`, then `hostname`, with the same `normalizeKey` lookup as `resolveRoute`.
  - Route found: upload with that entry's account, conversion name and project (project falls back to `MICROSOFT_PROJECT`, then `ADKIT_PROJECT`, as today).
  - No route, env pair set: upload with the env values, as V1 does today.
  - No route, no env pair: status `skipped` with a loud log line naming brand and hostname. V1 returns `failed` here; the change follows V1's own skip rule for unmapped gclid rows so the row returns to pending intact.
- A gclid row uses a map entry only when it has both `account` and `conversionAction`. An entry with only `microsoft` counts as no Google route, so the row is skipped as V1 does.
- `msclkid` still wins when a row carries both click ids (V1 rule).
- `refresh-routing.mjs` accepts the new entry shape: Google pair optional, `microsoft` object optional, at least one present, each validated. `routing-env.mjs` needs no change.

### 5. Panel

- The money section in `ConfigPanel.tsx` gets a Microsoft group with the three fields, validated with the contract schemas, saved with the same brand PATCH as the Google route fields (owner only).
- The existing per-brand Microsoft account field, which saves to the brand profile through `PATCH /api/brands/:id/microsoft-ads`, is replaced by the new group. When the core column is empty and the profile holds a value, the field is prefilled with the profile value; the owner still clicks save.
- Field labels follow the panel's Thai plus English style, for example `บัญชี Microsoft Ads (Microsoft Ads account)`.
- A short status line under the group says whether the brand is routed (both required fields set) or uses the env fallback.

### 6. Docs

- `scripts/drain/README.md`: the shipped drain is now `scripts/drain/drain.mjs`; the vendored copy is the V1 reference.
- An owner runbook for the install order below.

### Install order (owner, Wave 4)

1. Apply the migration, deploy core, deploy the panel. The old `refresh-routing.mjs` accepts entries with an extra `microsoft` key, and the old `drain.mjs` ignores it. An entry with only `microsoft` fails the old validator, so the old helper keeps the last good `routing.json`.
2. Copy the new `drain.mjs` and `refresh-routing.mjs` to the VPS.
3. Fill each brand's Microsoft fields in the panel.
4. Unset the VPS Microsoft env only once every Microsoft brand is routed.

## Tests (definition of done adds to `bun run typecheck` and `bun run test`)

- Migration: CHECK constraints accept and reject the edge values.
- Core: routing map for Google only, Microsoft only, both, neither, and a partial Microsoft pair.
- Drain, run against a local core stand-in like `packages/contracts/test/helpers.ts` does: msclkid row with a brand route, with env fallback, with neither (skipped, absent from the ack); gclid row of a Microsoft-only brand (skipped); row with both click ids. The fake AdKit records the `--account`, `--project` and `ConversionName` it receives.
- `refresh-routing.mjs`: accepts the four valid shapes, rejects a bad Microsoft account or an empty conversion name.
- Panel: the three fields save through PATCH; invalid input blocks save; prefill from the profile value.
- The V1 hash test still passes unchanged.

## Builder's calls

- Migration number, file names, test file layout.
- Exact Thai copy of labels and the status line.
- Whether the copy of `drain.mjs` gets a header comment listing its differences from V1.
- Linear issue and branch name, per AGENTS.md.

## Proposed (out of scope)

- Remove the global Microsoft account from Settings once per-brand routing is live.
- Auto-create the Microsoft conversion goal per brand.
- Microsoft fields in the wizard.
