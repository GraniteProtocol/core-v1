// Pins for the state-v2 fixes (row b639dc59 / GRNT-3981). Runs against the generated
// state-v2 project (`STX_MARKET_STATE_V2=1`, state-v2 source published as `.state-v1`).
import { beforeEach, describe, expect, it } from "vitest";
import { Cl, ClarityType, ClarityVersion } from "@stacks/transactions";
import {
  EIGHT_DECIMALS,
  ETH,
  MARKET,
  SBTC,
  SIX_DECIMALS,
  addCollateral,
  advance,
  allowFlashCallback,
  baseSetup,
  borrow,
  borrowableBalance,
  deployer,
  deposit,
  freeLiquidity,
  initStaking,
  liquidate,
  lpParams,
  mintSbtc,
  positionOf,
  repay,
  reserveBalance,
  stake,
  setCollateralSettings,
  tryAddCollateral,
  tryLiquidate,
  tryWithdraw,
  userCollateralOf,
  wallet1,
  wallet4,
  wallet5,
  wallet8,
} from "./helpers.ts";
import { build_price_update, set_price_without_scaling } from "../tests/pyth.ts";
import { mint_token } from "../tests/utils.ts";

const ONE_STX = SIX_DECIMALS;
const ONE_BTC = EIGHT_DECIMALS;

const setPrice = (token: string, fixed8: bigint): void => {
  void set_price_without_scaling(token, fixed8, deployer);
};

const collateralList = (user: string): string[] =>
  (positionOf(user)?.collaterals?.value ?? []).map((c: any) => c.value);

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

describe("state-v2 LEV-M-01: a fully seized collateral is dropped from the position", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("drops the zero-balance token from the list and frees the 10-collateral slot", () => {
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

    borrow(4_800n * ONE_STX, wallet1);
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    setPrice("mock-eth", 1_000n * EIGHT_DECIMALS);
    advance(5);

    liquidate(SBTC, wallet1, 100_000_000_000n, 1_000_000n, wallet5);
    expect(userCollateralOf(wallet1, SBTC), "seized leg balance is zero").toBe(0n);
    expect(collateralList(wallet1).length, "the seized token is removed from the list").toBe(9);
    expect(collateralList(wallet1), "phantom token dropped").not.toContain(`${deployer}.mock-btc`);

    // The freed slot accepts the 11th collateral now.
    mint_token("fake-collateral-9", 1, wallet1);
    const add = tryAddCollateral("fake-collateral-9", 1n, wallet1);
    expect(add.result, "11th collateral fits after the phantom was dropped").toBeOk(Cl.bool(true));
    expect(collateralList(wallet1).length).toBe(10);
    expect(collateralList(wallet1)).toContain(`${deployer}.fake-collateral-9`);
  });

  it("after the seized token is dropped, a feed re-point on it does not break the position", () => {
    registerEth(2_000n * EIGHT_DECIMALS);
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(1_000_000n, wallet1);
    mint_token(ETH, 100_000_000, wallet1);
    addCollateral(SBTC, 1_000_000n, wallet1);
    addCollateral(ETH, 100_000_000n, wallet1);
    borrow(4_800n * ONE_STX, wallet1);
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    setPrice("mock-eth", 1_000n * EIGHT_DECIMALS);
    advance(5);
    liquidate(SBTC, wallet1, 100_000_000_000n, 1_000_000n, wallet5);
    expect(collateralList(wallet1), "only ETH remains").toEqual([`${deployer}.mock-eth`]);

    // Re-point the seized (now unlisted) token to an unpublished feed id.
    const feed = simnet.callPublicFn(
      "pyth-adapter-v1",
      "update-price-feed-id",
      [Cl.contractPrincipal(deployer, SBTC), Cl.uint(9), Cl.uint(500)],
      wallet8
    );
    expect(feed.result, "feed id re-pointed").toBeOk(Cl.bool(true));

    // The remaining ETH leg is still liquidatable: the position list no longer prices sBTC.
    const liqEth = tryLiquidate(ETH, wallet1, 1_000_000_000n, 0n, wallet5);
    expect(liqEth.result, "ETH liquidation is unaffected by the phantom feed").toBeOk(
      Cl.bool(true)
    );
  });

  it("bad-debt socialization succeeds on a full seizure that empties the collateral list", () => {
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
    borrow(120_000n * ONE_STX, wallet1);
    setPrice(SBTC, 20_000n * EIGHT_DECIMALS);
    advance(5);

    const res = liquidate(SBTC, wallet1, 100_000_000_000n, ONE_BTC, wallet5);
    expect(res.result, "bad-debt liquidation succeeds with an empty post-seizure list").toBeOk(
      Cl.bool(true)
    );
    expect(positionOf(wallet1)["debt-shares"].value).toBe(0n);
    expect(collateralList(wallet1), "the emptied list stays empty").toEqual([]);

    // The read-only collateral-value view also handles the empty list now.
    const view = simnet.callReadOnlyFn(
      "borrower-v1",
      "get-user-collaterals-value",
      [Cl.principal(wallet1), Cl.list([])],
      deployer
    ).result as any;
    expect(view.type, "empty-list collateral value read succeeds").toBe("ok");
    expect(view.value.value, "no collaterals values to zero").toBe(0n);
  });
});

describe("state-v2 socialization accounting: borrowable-balance tracks free cash minus reserve", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("bad-debt socialization keeps borrowable-balance equal to free-liquidity minus reserve", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    initStaking();
    stake(5_000_000_000n, wallet4);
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
    borrow(120_000n * ONE_STX, wallet1);
    setPrice(SBTC, 20_000n * EIGHT_DECIMALS);
    advance(5);

    liquidate(SBTC, wallet1, 100_000_000_000n, ONE_BTC, wallet5);

    const free = freeLiquidity();
    const reserveNow = reserveBalance();
    expect(reserveNow, "reserve fully consumed").toBe(0n);
    expect(free - reserveNow).toBe(956_727_273_728n);
    expect(borrowableBalance()).toBe(free - reserveNow);
  });
});

describe("state-v2 market-token-as-collateral guard", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("rejects the market token in state-v1.update-collateral-settings (u117)", () => {
    const res = simnet.callPublicFn(
      "state-v1",
      "update-collateral-settings",
      [
        Cl.contractPrincipal(deployer, MARKET),
        Cl.uint(50_000_000),
        Cl.uint(65_000_000),
        Cl.uint(10_000_000),
        Cl.uint(6),
      ],
      deployer
    );
    expect(res.result, "market token rejected by the state contract").toBeErr(Cl.uint(117));
    const lookup = simnet.callReadOnlyFn(
      "state-v1",
      "get-collateral",
      [Cl.contractPrincipal(deployer, MARKET)],
      deployer
    ).result as any;
    expect(lookup.type, "no collateral entry written").toBe("none");

    // A non-market collateral still updates normally.
    setCollateralSettings(SBTC, 60_000_000, 70_000_000, 10_000_000, 8);
  });
});

describe("state-v2 LP withdraw liquidity guard", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("rejects an LP withdraw that would dip into the reserve and keeps the borrowable invariant", () => {
    deposit(100_000_000n, wallet4); // initialize already seeded 1,000 dead shares to NULL
    const reserve = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(50_000_000n)],
      deployer
    );
    expect(reserve.result, "reserve funded").toBeOk(Cl.bool(true));
    zeroIr();

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(30_000_000n, wallet1);

    expect(freeLiquidity(), "cash before the withdraw").toBe(120_001_000n);
    expect(reserveBalance(), "reserve before the withdraw").toBe(50_000_000n);
    expect(borrowableBalance(), "borrowable before the withdraw").toBe(70_001_000n);
    expect(borrowableBalance(), "invariant holds before the withdraw").toBe(
      freeLiquidity() - reserveBalance()
    );

    const over = tryWithdraw(100_000_000n, wallet4);
    expect(over.result, "reserve-dipping withdraw is rejected (u103)").toBeErr(Cl.uint(103));

    expect(freeLiquidity(), "cash unchanged after the rejected withdraw").toBe(120_001_000n);
    expect(reserveBalance(), "reserve unchanged after the rejected withdraw").toBe(50_000_000n);
    expect(borrowableBalance(), "borrowable unchanged after the rejected withdraw").toBe(
      70_001_000n
    );
    expect(borrowableBalance(), "invariant holds after the rejected withdraw").toBe(
      freeLiquidity() - reserveBalance()
    );

    const overByOne = tryWithdraw(70_001_001n, wallet4);
    expect(
      overByOne.result,
      "withdraw one unit above available liquidity is rejected (u103)"
    ).toBeErr(Cl.uint(103));
    expect(freeLiquidity(), "cash unchanged after the boundary rejection").toBe(120_001_000n);
    expect(reserveBalance(), "reserve unchanged after the boundary rejection").toBe(50_000_000n);
    expect(borrowableBalance(), "borrowable unchanged after the boundary rejection").toBe(
      70_001_000n
    );
    expect(lpParams().totalShares, "shares unchanged after the boundary rejection").toBe(
      100_001_000n
    );

    const overRedeem = simnet.callPublicFn(
      "liquidity-provider-v1",
      "redeem",
      [Cl.uint(100_000_000n), Cl.principal(wallet4)],
      wallet4
    );
    expect(overRedeem.result, "reserve-dipping redeem is rejected (u103)").toBeErr(Cl.uint(103));
    expect(freeLiquidity(), "cash unchanged after the rejected redeem").toBe(120_001_000n);
    expect(reserveBalance(), "reserve unchanged after the rejected redeem").toBe(50_000_000n);
    expect(borrowableBalance(), "borrowable unchanged after the rejected redeem").toBe(
      70_001_000n
    );
    expect(lpParams().totalShares, "shares unchanged after the rejected redeem").toBe(
      100_001_000n
    );

    const ok = tryWithdraw(70_001_000n, wallet4);
    expect(ok.result, "withdraw at available liquidity succeeds").toBeOk(Cl.bool(true));
    expect(freeLiquidity(), "cash after the legal withdraw").toBe(50_000_000n);
    expect(reserveBalance(), "reserve after the legal withdraw").toBe(50_000_000n);
    expect(borrowableBalance(), "borrowable after the legal withdraw").toBe(0n);
    expect(borrowableBalance(), "invariant holds after the legal withdraw").toBe(
      freeLiquidity() - reserveBalance()
    );

    repay(30_000_000n, wallet1);
    expect(freeLiquidity(), "cash after repay").toBe(80_000_000n);
    expect(borrowableBalance(), "principal repay credited borrowable").toBe(30_000_000n);
    expect(borrowableBalance(), "invariant holds after repay").toBe(
      freeLiquidity() - reserveBalance()
    );

    const reserveOut = simnet.callPublicFn(
      "state-v1",
      "withdraw-from-reserve",
      [Cl.uint(50_000_000n)],
      wallet8
    );
    expect(reserveOut.result, "reserve withdrawn").toBeOk(Cl.bool(true));
    expect(freeLiquidity(), "cash after the reserve withdrawal").toBe(30_000_000n);
    expect(reserveBalance(), "reserve emptied").toBe(0n);
    expect(borrowableBalance(), "borrowable equals remaining cash").toBe(30_000_000n);
    expect(borrowableBalance(), "invariant holds after the reserve withdrawal").toBe(
      freeLiquidity() - reserveBalance()
    );

    borrow(1_001n, wallet1);
    expect(freeLiquidity(), "cash after the final borrow").toBe(29_998_999n);
    expect(borrowableBalance(), "invariant holds after the final borrow").toBe(
      freeLiquidity() - reserveBalance()
    );
  });
});

describe("state-v2 total-assets guard on LP withdraw", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("rejects withdraw(1) with u105 when total-assets is zero after socialization and keeps shares", () => {
    deposit(100_000_000n, wallet4);
    zeroIr();

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_001_000n, wallet1);

    setPrice(SBTC, 1n);
    advance(5);
    liquidate(SBTC, wallet1, 1n, 0n, wallet5);

    const lp = lpParams();
    expect(lp.totalAssets, "total assets wiped").toBe(0n);
    expect(lp.totalShares, "shares survive").toBe(100_001_000n);

    const w = tryWithdraw(1n, wallet4);
    expect(w.result, "withdraw beyond total assets is rejected (u105)").toBeErr(Cl.uint(105));

    expect(lpParams().totalAssets, "total assets unchanged after the rejected withdraw").toBe(0n);
    expect(lpParams().totalShares, "shares unchanged after the rejected withdraw").toBe(
      100_001_000n
    );
    expect(freeLiquidity(), "cash unchanged after the rejected withdraw").toBe(0n);
    expect(reserveBalance(), "reserve unchanged after the rejected withdraw").toBe(0n);
    expect(borrowableBalance(), "borrowable unchanged after the rejected withdraw").toBe(0n);

    const r = simnet.callPublicFn(
      "liquidity-provider-v1",
      "redeem",
      [Cl.uint(1n), Cl.principal(wallet4)],
      wallet4
    );
    expect(r.result, "redeem(1) still fails on the null transfer u101").toBeErr(Cl.uint(101));
    expect(lpParams().totalAssets, "total assets unchanged after the rejected redeem").toBe(0n);
    expect(lpParams().totalShares, "shares unchanged after the rejected redeem").toBe(
      100_001_000n
    );
  });
});

describe("state-v2 borrow during a flash-loan liquidity gap", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("returns u103 instead of ArithmeticUnderflow when cash is loaned out and a borrow exceeds it", () => {
    deposit(100_000_000n, wallet4);
    allowFlashCallback("borrow-in-callback");
    const reserve = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(50_000_000n)],
      deployer
    );
    expect(reserve.result, "reserve funded").toBeOk(Cl.bool(true));
    zeroIr();

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(30_000_000n, wallet1);
    expect(freeLiquidity(), "cash before the loan").toBe(120_001_000n);
    expect(borrowableBalance(), "borrowable before the loan").toBe(70_001_000n);

    const callback = `(impl-trait .trait-flash-loan-v1.flash-loan)
(define-public (on-granite-flash-loan (amount uint) (fee uint) (data (optional (buff 20480))))
  (match data
    d (contract-call? .borrower-v1 borrow (unwrap-panic (as-max-len? d u8192)) u1001 (some tx-sender))
    (err u1)))`;
    const dep = simnet.deployContract(
      "borrow-in-callback",
      callback,
      { clarityVersion: ClarityVersion.Clarity3 },
      deployer
    );
    expect(dep.result, "callback deploys").not.toBe(ClarityType.ResponseErr);

    const res = simnet.callPublicFn(
      "flash-loan-v1",
      "flash-loan",
      [
        Cl.uint(120_000_000n),
        Cl.contractPrincipal(deployer, "borrow-in-callback"),
        Cl.some(Cl.buffer(build_price_update())),
      ],
      wallet1
    );
    expect(
      res.result,
      "borrow over the loaned-out cash returns u103, not a runtime abort"
    ).toBeErr(Cl.uint(103));
    expect(freeLiquidity(), "flash loan rolled back").toBe(120_001_000n);
    expect(reserveBalance(), "reserve unchanged").toBe(50_000_000n);
    expect(borrowableBalance(), "borrowable unchanged").toBe(70_001_000n);
    expect(positionOf(wallet1)["borrowed-amount"].value, "wallet1 debt unchanged").toBe(
      30_000_000n
    );
  });
});

describe("state-v2 collateral decimals bound", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("rejects collateral decimals above 18 (u104) and accepts 18", () => {
    for (const decimals of [19n, 31n]) {
      const bad = simnet.callPublicFn(
        "state-v1",
        "update-collateral-settings",
        [
          Cl.contractPrincipal(deployer, SBTC),
          Cl.uint(50_000_000),
          Cl.uint(65_000_000),
          Cl.uint(10_000_000),
          Cl.uint(decimals),
        ],
        deployer
      );
      expect(bad.result, `decimals ${decimals} rejected`).toBeErr(Cl.uint(104));
    }
    const after = simnet.callReadOnlyFn(
      "state-v1",
      "get-collateral",
      [Cl.contractPrincipal(deployer, SBTC)],
      deployer
    ).result as any;

    expect(after.type, "existing collateral kept").toBe(ClarityType.OptionalSome);
    expect(after.value.value.decimals.value, "existing decimals preserved").toBe(8n);

    const bad45 = simnet.callPublicFn(
      "state-v1",
      "update-collateral-settings",
      [
        Cl.contractPrincipal(deployer, SBTC),
        Cl.uint(50_000_000),
        Cl.uint(65_000_000),
        Cl.uint(10_000_000),
        Cl.uint(45),
      ],
      deployer
    );
    expect(bad45.result, "decimals 45 rejected").toBeErr(Cl.uint(104));

    const ok = simnet.callPublicFn(
      "state-v1",
      "update-collateral-settings",
      [
        Cl.contractPrincipal(deployer, SBTC),
        Cl.uint(50_000_000),
        Cl.uint(65_000_000),
        Cl.uint(10_000_000),
        Cl.uint(18),
      ],
      deployer
    );
    expect(ok.result, "decimals 18 accepted").toBeOk(Cl.bool(true));
    const updated = simnet.callReadOnlyFn(
      "state-v1",
      "get-collateral",
      [Cl.contractPrincipal(deployer, SBTC)],
      deployer
    ).result as any;
    expect(updated.value.value.decimals.value, "decimals updated to 18").toBe(18n);
  });
});

describe("state-v2 liquidator to-fixed decimals multiplier", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("bases the to-fixed overflow guard on the collateral decimals vs the STX market token decimals", () => {
    const oneE30 = 1_000_000_000_000_000_000_000_000_000_000n;
    const liquidateArgs = (decimals: bigint) => [
      Cl.uint(oneE30),
      Cl.uint(0),
      Cl.uint(oneE30),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(100_000_000),
      Cl.uint(oneE30),
      Cl.uint(decimals),
    ];

    for (const decimals of [18n, 15n]) {
      const res = simnet.callReadOnlyFn(
        "liquidator-v1",
        "liquidate",
        liquidateArgs(decimals),
        deployer
      );
      expect(res.result, `decimals ${decimals} overflows after scaling, so u30013`).toBeErr(
        Cl.uint(30013)
      );
    }

    const ok = simnet.callReadOnlyFn(
      "liquidator-v1",
      "liquidate",
      liquidateArgs(14n),
      deployer
    );
    expect(ok.result.type, "decimals 14 scales by 1e8 and fits").toBe(ClarityType.ResponseOk);
  });
});

describe("state-v2 socialization inside a flash-loan liquidity gap", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("credits the reserve used so borrowable matches free cash minus reserve after the loan", () => {
    deposit(100_000_000n, wallet4);
    allowFlashCallback("liquidate-in-callback");
    const reserve = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(50_000_000n)],
      deployer
    );
    expect(reserve.result, "reserve funded").toBeOk(Cl.bool(true));
    zeroIr();

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(30_000_000n, wallet1);
    setPrice(SBTC, 1n);
    advance(5);

    const callback = `(impl-trait .trait-flash-loan-v1.flash-loan)
(define-public (on-granite-flash-loan (amount uint) (fee uint) (data (optional (buff 20480))))
  (match data
    d (contract-call? .liquidator-v1 liquidate-collateral (unwrap-panic (as-max-len? d u8192)) .mock-btc tx-sender u1 u0)
    (err u1)))`;
    const dep = simnet.deployContract(
      "liquidate-in-callback",
      callback,
      { clarityVersion: ClarityVersion.Clarity3 },
      deployer
    );
    expect(dep.result, "callback deploys").not.toBe(ClarityType.ResponseErr);

    const res = simnet.callPublicFn(
      "flash-loan-v1",
      "flash-loan",
      [
        Cl.uint(110_000_000n),
        Cl.contractPrincipal(deployer, "liquidate-in-callback"),
        Cl.some(Cl.buffer(build_price_update())),
      ],
      wallet1
    );
    expect(res.result, "flash loan with the bad-debt liquidation succeeds").toBeOk(Cl.bool(true));
    expect(reserveBalance(), "reserve consumed 30m by the socialized debt").toBe(20_000_000n);
    expect(freeLiquidity(), "loan repaid in full").toBe(120_001_000n);
    expect(borrowableBalance(), "borrowable equals free cash minus reserve").toBe(
      freeLiquidity() - reserveBalance()
    );
    expect(borrowableBalance()).toBe(100_001_000n);
  });
});
