# Per-brand Microsoft Ads routing: install order (owner, Wave 4)

Each brand's msclkid conversions upload to that brand's own Microsoft Ads account. The shipped drain is `scripts/drain/drain.mjs`; `packages/contracts/test/v1/drain.mjs` stays the V1 reference.

1. Apply the migration, deploy core, deploy the panel. The old `refresh-routing.mjs` accepts entries with an extra `microsoft` key, and the old `drain.mjs` ignores it. An entry with only `microsoft` fails the old validator, so the old helper keeps the last good `routing.json`.
2. Copy the new `drain.mjs`, `refresh-routing.mjs` and `spend-sync.mjs` to the VPS. A Microsoft-only brand must not be saved before this step, because the old `spend-sync.mjs` fails on it.
3. Fill each brand's Microsoft fields in the panel.
4. Unset the VPS Microsoft env only once every Microsoft brand is routed.

Check after step 2: the drain log prints `[routing] per-brand routing active` and a Microsoft brand's row logs `uploaded`.
