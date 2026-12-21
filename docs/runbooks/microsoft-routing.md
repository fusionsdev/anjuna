# Per-brand Microsoft Ads routing: install order (owner, Wave 4)

Each brand's msclkid conversions upload to that brand's own Microsoft Ads account. The shipped drain is `scripts/drain/drain.mjs`; `packages/contracts/test/v1/drain.mjs` stays the V1 reference.

1. Apply the migration, deploy core, deploy the panel. The old `refresh-routing.mjs` accepts entries with an extra `microsoft` key, and the old `drain.mjs` ignores it. An entry with only `microsoft` fails the old validator, so the old helper keeps the last good `routing.json`.
2. Replace the drain files on the VPS.
   1. Run `diff` of the VPS `drain.mjs` against `packages/contracts/test/v1/drain.mjs`. If it differs, stop and report to the owner.
   2. Keep copies: `drain.mjs.v1`, `refresh-routing.mjs.v1` and `spend-sync.mjs.v1`.
   3. Copy the new `drain.mjs`, `refresh-routing.mjs` and `spend-sync.mjs` from `scripts/drain/`.
   4. Rollback: restore the three `.v1` copies over the new files.

   A Microsoft-only brand must not be saved before this step, because the old `spend-sync.mjs` fails on it.
3. Fill each brand's Microsoft fields in the panel.
4. Unset the VPS Microsoft env only once every Microsoft brand is routed.

Checks in the drain log (`scripts/drain/drain.mjs` prints these strings):

- After step 2: a run prints `[routing] per-brand routing active for N brand key(s)`. While the map holds no Google pair it also prints `[routing] no Google route in map: gclid rows use legacy GOOGLE_ADS_ACCOUNT`.
- After step 3: a run that drains a routed Microsoft brand's row prints the summary `uploaded=N failed=N skipped=N acked=N` with `uploaded=` at 1 or more and `failed=0`. It prints no `SKIP: <lead_id> no Microsoft route for brand=<brand> hostname=<hostname>` line.

Warnings:

- Mode flip. While the map is Microsoft-only, gclid rows upload with the env Google pair. Saving the first Google pair in the panel switches gclid rows of every brand without a Google pair from that env upload to deferred. Give every brand a Google pair first, or expect those rows to wait.
- `DRAIN_VALIDATE_ONLY=true` still sends real Microsoft uploads. `uploadMicrosoft` passes `--publish` and ignores the flag, as in V1. Do not use it as a dry run for msclkid rows.
