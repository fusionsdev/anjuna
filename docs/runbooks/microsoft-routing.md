# Per-brand Microsoft Ads routing: install order (owner, Wave 4)

Each brand's msclkid conversions upload to that brand's own Microsoft Ads account. The shipped drain is `scripts/drain/drain.mjs`; `packages/contracts/test/v1/drain.mjs` stays the V1 reference.

1. Apply the migration, deploy core, deploy the panel. The old `refresh-routing.mjs` accepts entries with an extra `microsoft` key, and the old `drain.mjs` ignores it. An entry with only `microsoft` fails the old validator, so the old helper keeps the last good `routing.json`.
2. Copy the new `drain.mjs`, `refresh-routing.mjs` and `spend-sync.mjs` to the VPS. A Microsoft-only brand must not be saved before this step, because the old `spend-sync.mjs` fails on it.
3. Fill each brand's Microsoft fields in the panel.
4. Unset the VPS Microsoft env only once every Microsoft brand is routed.

Checks in the drain log (`scripts/drain/drain.mjs` prints these strings):

- After step 2: a run prints `[routing] per-brand routing active for N brand key(s)`.
- After step 3: a run that drains a routed Microsoft brand's row prints the summary `uploaded=N failed=N skipped=N acked=N` with `uploaded=` at 1 or more and `failed=0`. It prints no `SKIP: <lead_id> no Microsoft route for brand=<brand> hostname=<hostname>` line.
