# Fast Mode install: design

Date: 2026-12-03. Status: approved by the owner on 2026-12-03 ("ทำเลย"), with Codex as reviewer. Base: origin/main `7d91e4b`.

## Intent

The owner uploads a finished landing ZIP, enters a domain, a brand name and a keyword, and presses one button. The system installs the lead form on that site and registers the site in Core. It skips template approval and the parts of the wizard that edit the landing page.

Why (assumed, the owner has not stated it): the approval queue and the five wizard steps delay a site whose landing page is already finished. Open PR fusionsdev/anjuna#223 reports 43 template approvals in a queue of 48 rows.

## What the owner decided

| Decision | Source |
|---|---|
| Fast Mode installs the form and registers the site, nothing else. | Request |
| Approval before seal is removed for Fast Mode. | "ปลด" |
| Phone, address and email are not required in Fast Mode. | "ปลด" |
| Smoke keeps its current checks (`data-kw`, `form[data-cta]`). | "ทำงานปกติ" |
| The landing page comes from a ZIP uploaded in Fast Mode. | Choice A |
| The system seals the ZIP automatically (approach 1). | Choice 1 |

Everything else here is a proposal. Calls that change behavior are collected under "Proposals to check".

## Goals

- One screen and one submit take a built ZIP to a running install.
- `install.ts`, `validateInstallInputs`, rollback and redeploy run unchanged on a Fast Mode brand.
- A served template stays immutable and is identified by SHA-256 (TP-3).

## Non-goals

- Domains that already have A, AAAA or CNAME records. Validate still refuses them.
- Form-only sites, sites hosted elsewhere, an embed script, or a form without a landing page.
- Replacing the ZIP of a live Fast Mode brand from the Fast Mode screen. The existing path works: import, approve, wizard redeploy.
- An API v1 or MCP route, URL import, or several sites in one submit.
- Any change to the flow gate, `/go`, the lead form, Core RPC or LeadsGate handoff.

## Anti-goals

- A Fast Mode ZIP never appears in the wizard's template list for another brand.
- Skipping approval never skips the blocking lint rules, the 30 MB archive limits or the brand-bytes check.
- Normal brands keep the contact requirement and the approval requirement.

## Approaches

| Approach | Trade-off |
|---|---|
| 1. Seal automatically (picked) | Every `status = 'sealed'` reader works unchanged. Needs a mark for the new seal type and must hide the template from pickers. |
| 2. Accept unsealed versions | No new seal type. Changes 6 server checks and leaves served templates editable. |
| 3. Store the ZIP on the brand | Template library stays clean. Changes the revision schema, rollback and upgrade. Most work. |

The owner picked 1: the install, rollback and redeploy code does not change.

## Constraints

- AGENTS.md hard rules apply: no cloaking, clean brand bytes, D1 for data, R2 only for sealed artifacts, no deploys.
- TP-3 in `docs/PRODUCT-BRIEF.md` requires screenshots and an owner seal. This change amends TP-3 with one sentence that describes the fast seal.
- The sealed-row trigger (`0001_factory.sql`) blocks every later UPDATE, so all columns are written before or with the seal.

## Flow

```text
Fast Mode
Domain       [ example.com      ]  zone check
Brand name   [ Example          ]
Keyword      [ Loan Options     ]
ZIP          [ dist.zip         ]
Contact      (optional) phone, address, email
[ Install ]
```

1. `POST /api/brands/fast-install` (multipart) checks the role, the fields with the contracts `createDraft` uses, and that no brand holds the domain, except a never-live Fast Mode brand (see Replacing a ZIP).
2. It runs the existing zone check. A missing zone or a blocking DNS record stops here, before anything is written.
3. It sends the ZIP to the template MCP binding, new path `/fast-seal-zip` on `TemplateImportService`. The submitter id comes from the session.
4. Template MCP runs, on every submit and before any lookup of earlier bytes, archive limits and `checkTemplate`. A blocking rule returns `rejected` with rule, file, message and fix. Nothing is stored.
5. Warnings without `confirm_warnings` return `needs_confirmation` with the list. Nothing is stored. The screen shows the list and a second button that sends the same file with `confirm_warnings`.
6. Otherwise it stores the ZIP in R2, then one D1 batch writes the template, the version (`sealed`, `seal_mode = 'fast'`), the lint certification and the audit row `template.fast_seal`. The template is written with `archived_at` set.
7. The web Worker calls `createDraft` with the new version, then starts the install through the same `startInstall` that Generate uses.
8. The response is the brand id and install id. The screen shows the existing `InstallProgress` component.

Skipped: screenshots, `similarity_check` and its fingerprint row. Without the row, later normal templates are not compared with Fast Mode sites either. The reason: a stored fingerprint would block approval when the owner later imports a lightly edited copy of the same site. Detection of text defaults and theme colors still runs, because install uses both.

## Data

- Factory migration `0016_fast_seal.sql`: `template_versions.seal_mode TEXT NOT NULL DEFAULT 'reviewed' CHECK (seal_mode IN ('reviewed','fast'))`. The number changes if another branch takes 0016 first.
- `template_id` is `fast-` plus a random UUID, so it cannot collide with a template staff named. Each ZIP is version 1 of its own template. Name: `Fast: <domain> <8 hex>`.
- No Core schema change. Registration is the existing `provision_runtime` step.

`archived_at` hides the template from the picker today (`GET /api/templates` filters it). No unarchive route exists on `7d91e4b`; one added later must refuse a template with a fast version. The server guard below covers routes that ignore `archived_at`.

## Contact

`draftIssues` gets the template's `seal_mode`. With `fast` the three contact checks are skipped. Both callers pass it: `generateBrand` and `wizardRedeploy`. Wizard client validation (`REQUIRED_CONTACT`, `firstIncompleteStep`) follows the same rule, so a Fast Mode brand opens in the wizard without contact fields. Moving the brand to a reviewed template makes contact required again.

An empty contact keeps the text inside the ZIP. The screen says so next to the contact fields, because a sample phone number in the ZIP goes live.

## Brand and version guard

A fast version belongs to brands installed through Fast Mode. One shared server check refuses a `fast` version (422 `template_fast_only`) in `createDraft`, `updateDraft`, `redeploy`, `wizardRedeploy` and Duplicate, unless the brand's own current or latest revision already uses that version. `upgrade-all` refuses a fast version as its target. The fast-install route passes an internal argument that no request body can set. Rollback is untouched.

## Replacing a ZIP

A bad ZIP on a first install would otherwise lock the domain, because retry reuses the same bytes. A Fast Mode submit is accepted for a domain whose brand is `draft` or `failed`, has `current_revision_id` NULL, has no active operation, and whose latest revision uses a fast version. It adds a new revision with the new version, name, keyword and contact, then starts a new install. A blank contact removes the stored one. The old install can no longer be retried, because its receipts belong to the old ZIP. Every other existing brand answers 409.

## Errors and repeats

| Case | Result |
|---|---|
| Domain already has a brand | 409 with the brand id; the screen links to it. Exception: Replacing a ZIP. A transient failure uses the existing retry. |
| Same ZIP bytes, sealed `fast` | Blocking lint and the warning confirmation run again for the new domain, then the version is reused. A ZIP that names another brand is blocked by the `brand` rule. |
| Same ZIP bytes, sealed `reviewed` | 409: the template is already approved, use the wizard. Reviewed templates keep the contact requirement. |
| Same ZIP bytes, not sealed | 409: the ZIP is already in the Templates screen. The fast path does not seal another submit's version. |
| Crash after seal, before the draft | Sending the form again reuses the sealed version by SHA-256. |
| `createDraft` ok, install dispatch fails | The draft stays; the response carries the brand id and the dispatch error. |
| Smoke fails | Existing automatic rollback. Brand status `failed`. |
| Two submits for two domains at once, each ZIP naming the other | After the brand row is stored, the same lint runs again. A ZIP that fails it is not installed, and the new revision (and new brand) is removed. |
| Two submits for one domain | The UNIQUE domain constraint admits one; the other gets 409. |

## Screens

- Brands screen: a "Fast Mode" button beside the new-brand button, owner only.
- Brand detail and the Templates screen (archived filter): a "Fast" pill on versions with `seal_mode = 'fast'`.
- Labels follow the existing Thai pattern. No existing screen is restyled.

## Tests

- Template MCP: each blocking rule stores nothing; warnings need confirmation; the fast seal row is sealed, archived, audited and immutable; no fingerprint row; duplicate bytes for fast, reviewed and unsealed versions; a reused ZIP is linted again for the second domain.
- Web: employee gets 403; a zone failure calls neither template MCP nor D1; happy path returns an install id; 409 for a used domain; contact skipped only for `fast`; the guard refuses a fast version on each of the five routes; a failed never-live Fast Mode brand takes a new ZIP, a live one answers 409.
- Factory: `install.ts` accepts a fast-sealed version with no code change; its migration test covers existing rows as `reviewed`.
- UI (jsdom): submit, rejected list, warning confirmation, progress.

## Proposals to check

1. Owner only (`fastInstall: "owner"`), the same as Generate.
2. Warnings (for example PII inputs) need one extra confirmation click.
3. Screenshots and similarity are skipped. Two brands can therefore look alike without a warning, and later templates are not compared with Fast Mode sites.
4. Reusing the same ZIP on a second domain is allowed.
5. Fast templates stay archived, and the five server routes refuse them for other brands.
6. A failed first install accepts a new ZIP on the same domain. A live brand does not.
7. A ZIP that is already an approved template is refused and goes through the wizard.

## Left to the builder

Component and file names, response field names, test layout, and whether the fast path shares a helper with `submitTemplate`.
