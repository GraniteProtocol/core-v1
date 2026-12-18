import { beforeEach, describe, expect, it } from "vitest";
import { Cl, ClarityType, ClarityVersion } from "@stacks/transactions";
import {
  STATE,
  baseSetup,
  capBucket,
  deposit,
  deployer,
  freeLiquidity,
  lpParams,
  setCaps,
  stxBalance,
  tryWithdraw,
  wallet1,
  wallet4,
} from "./helpers.ts";
import { build_price_update } from "../tests/pyth.ts";

const EVIL_TOKEN = "evil-collateral";

const evilTokenSource = (state: string): string => `;; SPDX-License-Identifier: BUSL-1.1
(impl-trait .trait-sip-010.sip-010-trait)

;; A token registered as collateral whose transfer body drains the state contract's native STX when
;; invoked from state-v1.transfer-to's as-contract context.
(define-public (transfer (amount uint) (sender principal) (recipient principal) (memo (optional (buff 34))))
  (if (or (is-eq tx-sender '${state}) (is-eq sender '${state}))
    (begin (try! (stx-transfer? (stx-get-balance tx-sender) tx-sender recipient)) (ok true))
    (ok true)
  )
)
(define-read-only (get-name) (ok "Evil"))
(define-read-only (get-symbol) (ok "EVL"))
(define-read-only (get-decimals) (ok u8))
(define-read-only (get-balance (who principal)) (ok u0))
(define-read-only (get-total-supply) (ok u0))
(define-read-only (get-token-uri) (ok none))
`;

describe("STX market token findings", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("F1: the guard rejects a hostile registered collateral draining state-v1's native STX through transfer-to's as-contract", () => {
    const attacker = wallet1;
    const lp = wallet4;
    deposit(1_000_000n * 1_000_000n, lp); // 1,000,000 STX of market liquidity
    const poolBefore = stxBalance(STATE);
    const totalAssetsBefore = lpParams().totalAssets;
    expect(poolBefore, "state-v1 holds the LP liquidity in native STX").toBeGreaterThan(
      1_000_000n * 1_000_000n
    );

    const deployed = simnet.deployContract(
      EVIL_TOKEN,
      evilTokenSource(STATE),
      { clarityVersion: ClarityVersion.Clarity3 },
      deployer
    );
    expect(deployed.result.type, "hostile token deploys").not.toBe(ClarityType.ResponseErr);

    // Governance registration is the only gate: the trait check is structural and passes.
    const settings = simnet.callPublicFn(
      "state-v1",
      "update-collateral-settings",
      [
        Cl.contractPrincipal(deployer, EVIL_TOKEN),
        Cl.uint(50_000_000),
        Cl.uint(65_000_000),
        Cl.uint(10_000_000),
        Cl.uint(8),
      ],
      deployer
    );
    expect(settings.result, "hostile token is accepted as a collateral setting").toBeOk(
      Cl.bool(true)
    );

    // Posting the hostile collateral returns ok without moving value.
    const posted = simnet.callPublicFn(
      "borrower-v1",
      "add-collateral",
      [Cl.contractPrincipal(deployer, EVIL_TOKEN), Cl.uint(1_000), Cl.none()],
      attacker
    );
    expect(posted.result, "add-collateral succeeds on the hostile token").toBeOk(Cl.bool(true));

    // Removing it routes through state-v1.transfer-to under as-contract; the hostile transfer would
    // drain every native STX the state contract holds (the whole market pool), not just the
    // collateral. The balance-delta guard rejects and rolls back the transaction.
    const attackerBefore = stxBalance(attacker);
    const removed = simnet.callPublicFn(
      "borrower-v1",
      "remove-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.contractPrincipal(deployer, EVIL_TOKEN),
        Cl.uint(1_000),
        Cl.none(),
      ],
      attacker
    );
    expect(removed.result, "the balance-delta guard rejects the drain").toBeErr(Cl.uint(20012));

    expect(stxBalance(attacker) - attackerBefore, "attacker STX gain is zero").toBe(0n);
    expect(stxBalance(STATE), "state-v1 STX balance is unchanged").toBe(poolBefore);
    expect(freeLiquidity(), "free-liquidity is unchanged").toBe(poolBefore);
    expect(lpParams().totalAssets, "LP claims remain backed by the pool").toBe(totalAssetsBefore);
  });

  it("F2: a bare native STX transfer raises free-liquidity but not the LP withdrawal-cap ceiling", () => {
    const lp = wallet4;
    setCaps({ lp: 20_000_000, refill: 10, decay: 10 }); // 20% LP cap factor, instant windows
    deposit(1_000_000n * 1_000_000n, lp);
    simnet.mineEmptyBlocks(20); // full decay to max
    simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(1n), Cl.principal(lp)],
      lp
    );
    const assetsBefore = lpParams().totalAssets;
    const bucketBefore = capBucket("get-lp-bucket");
    const balanceBefore = stxBalance(STATE);

    // No contract call: anyone can send native STX directly to state-v1.
    const donation = 500_000n * 1_000_000n;
    simnet.transferSTX(donation, STATE, deployer);
    expect(stxBalance(STATE), "plain transfer lands in state-v1").toBe(balanceBefore + donation);
    expect(freeLiquidity(), "free-liquidity counts the donation").toBe(balanceBefore + donation);
    expect(lpParams().totalAssets, "total-assets is unaffected by the donation").toBe(assetsBefore);

    // Sync the LP bucket with a dust withdrawal.
    const assetsBeforeDust = lpParams().totalAssets;
    const ceiling = (assetsBeforeDust * 20_000_000n) / 100_000_000n;
    const dust = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(1n), Cl.principal(lp)],
      lp
    );
    expect(dust.result, "dust withdrawal syncs the bucket").toBeOk(Cl.bool(true));
    const bucketAfter = capBucket("get-lp-bucket");
    expect(bucketAfter, "bucket stays at the tracked total-assets ceiling").toBe(ceiling - 1n);
    expect(bucketAfter, "the donation did not raise the bucket").not.toBeGreaterThan(bucketBefore);

    const postDustAssets = lpParams().totalAssets;
    expect(postDustAssets, "only the dust withdrawal moved total-assets").toBe(assetsBeforeDust - 1n);
    const preview = simnet.callReadOnlyFn(
      "utility",
      "get-market-withdrawal-caps",
      [Cl.uint(0)],
      deployer
    ).result as any;
    const previewMax = preview.value.value.lp.value["max-bucket"].value as bigint;
    expect(previewMax, "utility preview sizes the ceiling from total-assets").toBe(
      (postDustAssets * 20_000_000n) / 100_000_000n
    );
    expect(previewMax).not.toBe((stxBalance(STATE) * 20_000_000n) / 100_000_000n);

    // A withdrawal above the tracked ceiling is rejected.
    const over = tryWithdraw(ceiling + 1n, lp);
    expect(over.result, "withdraw above the tracked LP ceiling").toBeErr(Cl.uint(120002));
  });
});
