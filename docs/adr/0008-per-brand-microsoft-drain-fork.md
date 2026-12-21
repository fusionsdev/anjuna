# ADR-0008: The shipped drain is a fork with per-brand Microsoft routing

- **Status:** Accepted
- **Date:** 2026-12-21
- **Brief refs:** CO-4, AGENTS.md hard rules 5 and 7
- **Spec:** `docs/superpowers/specs/2026-12-21-microsoft-per-brand-routing-design.md`
- **Supersedes:** ADR-0002 decision 4 and the "Drain routing served by core" note (drain unchanged), and ADR-0005 decision 7 (drain frozen), for the shipped drain only.

## Context

Each brand uses its own Microsoft Ads account. The V1 `drain.mjs` reads one Microsoft account and one goal name from the VPS env, so every msclkid conversion would upload to the same account.

The owner chose approach A on 2026-12-21: fork the drain and keep the V1 file as the reference.

## Decision

1. **The VPS runs `scripts/drain/drain.mjs`.** It is a fork of V1 (`fusion_formv_v1` @ `8404ec2`).
2. **`packages/contracts/test/v1/drain.mjs` stays byte-identical.** A hash test in `packages/contracts/test/drain.test.ts` guards it. It is the V1 reference, not the shipped file.
3. **The fork changes 4 behaviors.** They are listed in the fork's header comment:
   - An msclkid row resolves a per-brand Microsoft route from the routing map, by brand then hostname, else the env pair.
   - An msclkid row with neither route is deferred, where V1 failed it.
   - A gclid row uses a map entry only when it has both `account` and `conversionAction`.
   - A map with no Google pair leaves gclid rows on the legacy env Google pair, as V1 does with no map.
4. **Core serves the Microsoft route** in `GET /api/conversions/routing` as a `microsoft` key per brand. Nothing else in the drain contract changes.

## Consequences

- The V1 reference and the shipped drain differ by design. The 4 changes above are the whole difference.
- The VPS install copies the fork, `refresh-routing.mjs` and `spend-sync.mjs` together. Steps and rollback are in `docs/runbooks/microsoft-routing.md`.
- A change to the V1 behavior outside those 4 points needs a new ADR.
