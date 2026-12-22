// Reproductions for the state-v1 candidate defects (row b639dc59 / GRNT-3981).
// Each describe reproduces one candidate against the immutable state-v1 source and records
// the observed behaviour for the defect-vs-design verdict.
import { beforeEach, describe, expect, it } from "vitest";
import { Cl, ClarityType, ClarityVersion } from "@stacks/transactions";
import {
  EIGHT_DECIMALS,
  ETH,
  SBTC,
  SIX_DECIMALS,
  addCollateral,
  advance,
  baseSetup,
  borrow,
  deployer,
  deposit,
  healthValue,
  liquidate,
  liquidationData,
  lpParams,
  mintSbtc,
  positionOf,
  removeCollateral,
  repay,
  setCollateralSettings,
  tryAddCollateral,
  tryLiquidate,
  tryRemoveCollateral,
  userCollateralOf,
  wallet1,
  wallet2,
  wallet4,
  wallet5,
  wallet8,
} from "./helpers.ts";
import { set_price_without_scaling } from "../tests/pyth.ts";
import { initialize_governance, mint_token, state_set_governance_contract } from "../tests/utils.ts";

const ONE_STX = SIX_DECIMALS;
const ONE_BTC = EIGHT_DECIMALS;
const MAX_U128 = (1n << 128n) - 1n;

const setPrice = (token: string, fixed8: bigint): void => {
  void set_price_without_scaling(token, fixed8, deployer);
};

const collateralList = (user: string): string[] =>
  (positionOf(user)?.collaterals?.value ?? []).map((c: any) => c.value);

/**
 * Zeroes the interest-rate curve so arithmetic is exact across the mandatory 6-block gap.
 * Any governance-only setup must run before this call (governance moves to the temporary
 * governor).
 */
const zeroIr = (governor: string = wallet8): void => {
  const gov = simnet.callPublicFn(
    "state-v1",
    "update-governance",
    [Cl.principal(governor)],
    deployer
  );
  expect(gov.result, "hand governance to the temporary IR governor").toBeOk(Cl.bool(true));
  const ir = simnet.callPublicFn(
    "linear-kinked-ir-v1",
    "update-ir-params",
    [Cl.uint(0), Cl.uint(0), Cl.uint(700_000_000_000), Cl.uint(0)],
    governor
  );
  expect(ir.result, "zero all interest-rate parameters").toBeOk(Cl.bool(true));
};

const fakeTokenSource = (name: string): string => `(impl-trait .trait-sip-010.sip-010-trait)
(define-fungible-token ${name})
(define-public (mint (amount uint) (recipient principal)) (ft-mint? ${name} amount recipient))
(define-public (transfer (amount uint) (sender principal) (recipient principal) (memo (optional (buff 34))))
  (if (is-eq tx-sender sender)
    (begin (try! (ft-transfer? ${name} amount sender recipient)) (ok true))
    (err u4)))
(define-read-only (get-name) (ok "${name}"))
(define-read-only (get-symbol) (ok "${name}"))
(define-read-only (get-decimals) (ok u8))
(define-read-only (get-balance (account principal)) (ok (ft-get-balance ${name} account)))
(define-read-only (get-total-supply) (ok (ft-get-supply ${name})))
(define-read-only (get-token-uri) (ok none))
`;

/** Deploys a minimal SIP-010 collateral token mapped to Lazer feed 2 (priced through mock-eth). */
const deployFakeCollateral = (name: string, price: bigint): void => {
  const dep = simnet.deployContract(
    name,
    fakeTokenSource(name),
    { clarityVersion: ClarityVersion.Clarity3 },
    deployer
  );
  expect(dep.result.type, `${name} deploys`).not.toBe(ClarityType.ResponseErr);
  setCollateralSettings(name, 50_000_000, 65_000_000, 10_000_000, 8);
  const feed = simnet.callPublicFn(
    "pyth-adapter-v1",
    "update-price-feed-id",
    [Cl.contractPrincipal(deployer, name), Cl.uint(2), Cl.uint(500)],
    deployer
  );
  expect(feed.result, `${name} feed 2 registered`).toBeOk(Cl.bool(true));
  setPrice("mock-eth", price);
};

const registerEth = (price: bigint): void => {
  setCollateralSettings(ETH, 70_000_000, 80_000_000, 10_000_000, 8);
  const feed = simnet.callPublicFn(
    "pyth-adapter-v1",
    "update-price-feed-id",
    [Cl.contractPrincipal(deployer, ETH), Cl.uint(2), Cl.uint(500)],
    deployer
  );
  expect(feed.result, "ETH feed 2 registered").toBeOk(Cl.bool(true));
  setPrice("mock-eth", price);
};

describe("candidate 1: LEV-M-01 phantom collateral after a full seizure", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("the phantom entry exhausts the 10-collateral slot and cannot be cleared", () => {
    const fakes = [
      "fake-collateral-1",
      "fake-collateral-2",
      "fake-collateral-3",
      "fake-collateral-4",
      "fake-collateral-5",
      "fake-collateral-6",
      "fake-collateral-7",
      "fake-collateral-8",
    ];
    // Register one extra token that is never posted: it exercises the 11th-slot attempt.
    deployFakeCollateral("fake-collateral-9", 2_000n * EIGHT_DECIMALS);
    for (const name of fakes) deployFakeCollateral(name, 2_000n * EIGHT_DECIMALS);
    registerEth(2_000n * EIGHT_DECIMALS);
    zeroIr();

    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(1_000_000n, wallet1); // 0.01 BTC
    mint_token(ETH, 100_000_000, wallet1); // 1 ETH
    addCollateral(SBTC, 1_000_000n, wallet1);
    addCollateral(ETH, 100_000_000n, wallet1);
    for (const name of fakes) {
      mint_token(name, 1, wallet1);
      addCollateral(name, 1n, wallet1);
    }
    expect(collateralList(wallet1).length, "10 collaterals posted").toBe(10);

    borrow(4_800n * ONE_STX, wallet1); // $1,200 at $0.25

    // Deeply underwater: SBTC $35,000, ETH $1,000 (the fakes share feed 2 and are 1 raw unit).
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    setPrice("mock-eth", 1_000n * EIGHT_DECIMALS);
    advance(5);

    // Full seizure of the sBTC leg (repay-allowed clamps to the leg's value / 1.1).
    liquidate(SBTC, wallet1, 100_000_000_000n, 1_000_000n, wallet5);
    expect(userCollateralOf(wallet1, SBTC), "seized leg balance is zero").toBe(0n);
    expect(collateralList(wallet1).length, "LEV-M-01 keeps the phantom entry; list stays at 10").toBe(
      10
    );
    expect(collateralList(wallet1), "phantom token still listed").toContain(`${deployer}.mock-btc`);

    // An 11th collateral cannot be added while the vanished token holds the slot.
    mint_token("fake-collateral-9", 1, wallet1);
    const add = tryAddCollateral("fake-collateral-9", 1n, wallet1);
    expect(add.result, "phantom entry blocks a replacement collateral").toBeErr(Cl.uint(20005));

    // The phantom entry cannot be cleared by the borrower: remove(0) still prices the
    // position and the surviving debt breaches max LTV (u20002); remove(1) fails on the
    // zero recorded balance (u20006). (On a debt-cleared bad-debt position remove(0)
    // instead reaches state-v1.transfer-to's amount > u0 assert, u101.)
    const zero = tryRemoveCollateral(SBTC, 0n, wallet1);
    expect(zero.result, "remove-collateral(0) reverts on the max-LTV check with debt surviving").toBeErr(
      Cl.uint(20002)
    );
    const one = tryRemoveCollateral(SBTC, 1n, wallet1);
    expect(one.result, "remove-collateral(1) exceeds the zero phantom balance").toBeErr(
      Cl.uint(20006)
    );
  });

  it("a later feed re-point on the phantom token breaks position operations (u80008)", () => {
    registerEth(2_000n * EIGHT_DECIMALS);
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(1_000_000n, wallet1); // 0.01 BTC
    mint_token(ETH, 100_000_000, wallet1); // 1 ETH
    addCollateral(SBTC, 1_000_000n, wallet1);
    addCollateral(ETH, 100_000_000n, wallet1);
    borrow(4_800n * ONE_STX, wallet1);
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    setPrice("mock-eth", 1_000n * EIGHT_DECIMALS);
    advance(5);
    liquidate(SBTC, wallet1, 100_000_000_000n, 1_000_000n, wallet5);
    expect(collateralList(wallet1), "phantom sBTC entry remains").toContain(`${deployer}.mock-btc`);

    // Governance (now wallet8 after zeroIr) re-points the token's adapter feed id to an id
    // nobody publishes (a feed rotation). The position holds zero of the phantom token, yet
    // its list still names it.
    const feed = simnet.callPublicFn(
      "pyth-adapter-v1",
      "update-price-feed-id",
      [Cl.contractPrincipal(deployer, SBTC), Cl.uint(9), Cl.uint(500)],
      wallet8
    );
    expect(feed.result, "feed id re-pointed").toBeOk(Cl.bool(true));

    // Any op that prices the position's collateral list now fails on the phantom token.
    const removeEth = tryRemoveCollateral(ETH, 1n, wallet1);
    expect(removeEth.result, "position op prices the phantom token and fails u80008").toBeErr(
      Cl.uint(80008)
    );
    const liqEth = tryLiquidate(ETH, wallet1, 1_000_000_000n, 0n, wallet5);
    expect(liqEth.result, "liquidation of the remaining leg fails u80008").toBeErr(Cl.uint(80008));
  });

  it("on a debt-cleared bad-debt position remove(0) reverts on the null transfer (u101)", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    const reserve = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(4_000_000_000n)],
      deployer
    );
    expect(reserve.result, "reserve funded").toBeOk(Cl.bool(true));
    zeroIr();
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(120_000n * ONE_STX, wallet1); // $30,000 at $0.25
    setPrice(SBTC, 20_000n * EIGHT_DECIMALS); // CV $20,000 < debt + reward -> bad debt
    advance(5);

    liquidate(SBTC, wallet1, 100_000_000_000n, ONE_BTC, wallet5);
    expect(positionOf(wallet1)["debt-shares"].value, "socialization cleared the debt").toBe(0n);
    expect(userCollateralOf(wallet1, SBTC)).toBe(0n);
    expect(collateralList(wallet1), "phantom entry remains after socialization").toContain(
      `${deployer}.mock-btc`
    );

    const zero = tryRemoveCollateral(SBTC, 0n, wallet1);
    expect(zero.result, "remove-collateral(0) reaches transfer-to's amount > u0 assert").toBeErr(
      Cl.uint(101)
    );
    const one = tryRemoveCollateral(SBTC, 1n, wallet1);
    expect(one.result, "remove-collateral(1) exceeds the zero phantom balance").toBeErr(
      Cl.uint(20006)
    );

    // Re-depositing the same token still reuses the phantom entry.
    mintSbtc(100_000n, wallet1);
    addCollateral(SBTC, 100_000n, wallet1);
    expect(collateralList(wallet1)).toEqual([`${deployer}.mock-btc`]);
  });
});

describe("candidate 2: solvent liquidation and surviving debt", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("after a full per-leg seizure in a multi-collateral position the remaining leg is still liquidatable", () => {
    registerEth(2_000n * EIGHT_DECIMALS);
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(1_000_000n, wallet1);
    mint_token(ETH, 100_000_000, wallet1);
    addCollateral(SBTC, 1_000_000n, wallet1);
    addCollateral(ETH, 100_000_000n, wallet1);
    borrow(4_800n * ONE_STX, wallet1); // $1,200 at $0.25

    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    setPrice("mock-eth", 1_000n * EIGHT_DECIMALS);
    advance(5);

    // First liquidation: request clamps to the sBTC-only cap and seizes the whole sBTC leg.
    const data1 = liquidationData(wallet1, SBTC, 100_000_000_000n);
    expect(data1.type).toBe("ok");
    const q1 = data1.value.value;
    expect(q1["repay-amount"].value).toBe(318_181_819n);
    expect(q1["collateral-to-give"].value).toBe(1_000_000n);
    liquidate(SBTC, wallet1, 100_000_000_000n, 1_000_000n, wallet5);
    const afterFirst = positionOf(wallet1);
    expect(afterFirst["debt-shares"].value).toBeGreaterThan(0n);
    expect(userCollateralOf(wallet1, SBTC)).toBe(0n);
    expect(userCollateralOf(wallet1, ETH)).toBe(100_000_000n);
    const healthAfterFirst = healthValue(wallet1);
    expect(healthAfterFirst, "still unhealthy after the first leg").toBeLessThan(100_000_000n);

    // Second liquidation on the remaining ETH leg succeeds and restores health to the buffer.
    const data2 = liquidationData(wallet1, ETH, 100_000_000_000n);
    expect(data2.type, "second quote ok").toBe("ok");
    const q2 = data2.value.value;
    const seize2 = q2["collateral-to-give"].value as bigint;
    expect(seize2, "second leg seizure leaves residual ETH").toBeLessThan(100_000_000n);
    expect(seize2).toBeGreaterThan(0n);
    const second = liquidate(ETH, wallet1, 100_000_000_000n, 0n, wallet5);
    expect(second.result).toBeOk(Cl.bool(true));
    expect(userCollateralOf(wallet1, ETH)).toBe(100_000_000n - seize2);
    expect(positionOf(wallet1)["debt-shares"].value).toBeGreaterThan(0n);
    const healthAfterSecond = healthValue(wallet1);
    expect(healthAfterSecond, "health lands in (1.0, 1.02]").toBeGreaterThan(100_000_000n);
    expect(healthAfterSecond).toBeLessThanOrEqual(102_000_000n);
    // With residual collateral and health above 1.0 the position is no longer liquidatable.
    const third = tryLiquidate(ETH, wallet1, 1_000_000_000n, 0n, wallet5);
    expect(third.result, "healthy after the buffer restore").toBeErr(Cl.uint(30003));
  });

  it("after a max-repay single-collateral liquidation the position is healthy, not stuck", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(72_000n * ONE_STX, wallet1); // $18,000 at $0.25
    setPrice(SBTC, 20_000n * EIGHT_DECIMALS); // CV $20,000 -> bad-debt false
    advance(5);

    const request = 100_000_000_000n;
    const data = liquidationData(wallet1, SBTC, request);
    expect(data.type).toBe("ok");
    const q = data.value.value;
    expect(q["repay-amount"].value).toBe(17_543_859_649n);
    expect(q["collateral-to-give"].value).toBe(96_491_200n);
    liquidate(SBTC, wallet1, request, 96_491_200n, wallet5);

    expect(userCollateralOf(wallet1, SBTC), "residual collateral remains").toBe(3_508_800n);
    expect(positionOf(wallet1)["debt-shares"].value, "debt remains").toBe(1_824_561_404n);
    expect(healthValue(wallet1), "post-liquidation health just above 1.0").toBe(100_000_799n);
    const again = tryLiquidate(SBTC, wallet1, 1_000_000n, 0n, wallet5);
    expect(again.result, "healthy after the buffer restore").toBeErr(Cl.uint(30003));

    // The borrower still has an exit: repay the surviving debt and reclaim the residual sBTC.
    repay(MAX_U128, wallet1);
    expect(positionOf(wallet1)["debt-shares"].value, "full repay clears the debt").toBe(0n);
    removeCollateral(SBTC, 3_508_800n, wallet1);
    expect(userCollateralOf(wallet1, SBTC), "residual collateral withdrawn").toBeNull();
  });
});

describe("candidate 3: direct state-v1.pause-market drops pending interest", () => {
  beforeEach(() => {
    baseSetup();
  });

  const marketState = (): any => {
    const res = simnet.callReadOnlyFn("utility", "get-market-state", [], deployer).result as any;
    expect(res.type, "market state ok").toBe(ClarityType.ResponseOk);
    return res.value.value;
  };

  const storedLpOpenInterest = (): bigint => {
    const res = simnet.callReadOnlyFn("state-v1", "get-open-interest", [], deployer).result as any;
    expect(res.type, "open interest tuple").toBe(ClarityType.Tuple);
    return res.value["lp-open-interest"].value as bigint;
  };

  const clock = (): bigint => {
    const res = simnet.callReadOnlyFn("state-v1", "get-accrue-interest-params", [], deployer)
      .result as any;
    expect(res.type, "accrue params ok").toBe(ClarityType.ResponseOk);
    return res.value.value["last-accrued-block-time"].value as bigint;
  };

  it("a direct pause-market leaves pending interest unsettled and moves the accrual clock", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1); // $25,000 at $0.25
    advance(10); // time passes since the borrow accrual

    const pending = marketState();
    const pendingLpInterest = pending["lp-open-interest"].value as bigint;
    const pendingTotalAssets = pending["total-assets"].value as bigint;
    const storedLpBefore = storedLpOpenInterest();
    expect(pendingLpInterest, "pending interest accrued over the elapsed blocks").toBeGreaterThan(
      storedLpBefore
    );
    const clockBefore = clock();

    expect(simnet.callPublicFn("state-v1", "pause-market", [], deployer).result).toBeOk(
      Cl.bool(true)
    );

    // The stored open interest is still the pre-accrual value, yet the clock moved to now.
    expect(storedLpOpenInterest(), "stored interest is unchanged").toBe(storedLpBefore);
    expect(lpParams().totalAssets, "stored total-assets unchanged").toBeLessThan(
      pendingTotalAssets
    );
    const clockAfter = clock();
    expect(clockAfter, "accrual clock moved past the pending window").toBeGreaterThan(clockBefore);
    expect(
      pendingLpInterest - storedLpBefore,
      "pending interest dropped (raw 6-dec units)"
    ).toBeGreaterThan(0n);
  });

  it("the governance-v1 guardian-pause wrapper settles the pending interest first", () => {
    initialize_governance(wallet1, wallet2, deployer); // member: wallet1; guardian: wallet2
    state_set_governance_contract(deployer);
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1);
    advance(10);

    const pending = marketState();
    const pendingLpInterest = pending["lp-open-interest"].value as bigint;
    const pendingTotalAssets = pending["total-assets"].value as bigint;
    const storedLpBefore = storedLpOpenInterest();
    expect(pendingLpInterest).toBeGreaterThan(storedLpBefore);

    const pause = simnet.callPublicFn("governance-v1", "guardian-pause-market", [], wallet2);
    expect(pause.result, "guarded pause succeeds").toBeOk(Cl.bool(true));

    // The pause transaction mines one more block, so the settled value includes the
    // pending window plus that block; it must not drop back to the pre-accrual value.
    const storedAfter = storedLpOpenInterest();
    expect(storedAfter, "the pending window was settled before the pause").toBeGreaterThanOrEqual(
      pendingLpInterest
    );
    expect(storedAfter, "settled interest grew past the pre-accrual value").toBeGreaterThan(
      storedLpBefore
    );
    expect(lpParams().totalAssets).toBeGreaterThanOrEqual(pendingTotalAssets);
  });
});
