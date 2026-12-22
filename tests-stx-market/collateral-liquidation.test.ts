import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  ETH,
  EIGHT_DECIMALS,
  MARKET,
  SBTC,
  SBTC_PRICE,
  SIX_DECIMALS,
  STATE,
  addCollateral,
  advance,
  allowFlashCallback,
  baseSetup,
  borrow,
  borrowableBalance,
  capBucket,
  debtParams,
  deposit,
  deployer,
  freeLiquidity,
  healthOf,
  healthValue,
  initStaking,
  liquidationData,
  liquidate,
  lpParams,
  lpTokenBalance,
  mintSbtc,
  positionOf,
  removeCollateral,
  reserveBalance,
  setCaps,
  setCollateralSettings,
  setFixedPrice,
  stake,
  stakedLpBalance,
  stxBalance,
  tokenBalance,
  tryAddCollateral,
  tryBatchLiquidate,
  tryBorrow,
  tryLiquidate,
  tryRemoveCollateral,
  trySetCollateralSettings,
  userCollateralOf,
  wallet1,
  wallet2,
  wallet3,
  wallet4,
  wallet5,
  wallet8,
} from "./helpers.ts";
import { mint_token } from "../tests/utils.ts";
import { build_price_update, set_price_without_scaling } from "../tests/pyth.ts";

const ONE_STX = SIX_DECIMALS;
const ONE_BTC = EIGHT_DECIMALS;
// The same suite runs against the state-v2 generated project (STX_MARKET_STATE_V2=1); only the
// assertions that pinned the state-v1 stale-list bug differ there.
const STATE_V2 = process.env.STX_MARKET_STATE_V2 === "1";
const FLASH_LIQUIDATOR = `${deployer}.mock-liquidator-with-flash-loan`;

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

/**
 * Sets a price directly in the off-chain registry. The token's feed must already
 * be registered (baseSetup registers STX and sBTC; registerEth registers ETH).
 */
const setPrice = (token: string, fixed8: bigint): void => {
  void set_price_without_scaling(token, fixed8, deployer);
};

/**
 * Zeroes the interest-rate curve so liquidation arithmetic is exact across the
 * mandatory 6-block gap. update-ir-params cannot be called by the deployer once
 * initialized, so governance is first handed to a distinct account.
 *
 * Any governance-only setup (setFixedPrice for a new token, setCaps,
 * initStaking, deposit-to-reserve, state-v1.remove-collateral) must run before
 * this call.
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

const registerEth = (
  price: bigint,
  maxLtv = 70_000_000,
  liquidationLtv = 80_000_000,
  premium = 10_000_000
): void => {
  setFixedPrice(ETH, price);
  setCollateralSettings(ETH, maxLtv, liquidationLtv, premium, 8);
};

const depositToReserve = (amount: bigint): void => {
  const res = simnet.callPublicFn("state-v1", "deposit-to-reserve", [Cl.uint(amount)], deployer);
  expect(res.result, "deposit-to-reserve").toBeOk(Cl.bool(true));
};

const giveStx = (recipient: string, amount: bigint, from: string = wallet5): void => {
  const res = simnet.callPublicFn(
    "stx-sip010",
    "transfer",
    [Cl.uint(amount), Cl.principal(from), Cl.principal(recipient), Cl.none()],
    from
  );
  expect(res.result, "native STX transfer through the facade").toBeOk(Cl.bool(true));
};

/** Walks ok/some wrappers to the underlying tuple map (or returns cv unchanged). */
const unwrapToMap = (cv: any): any => {
  if (cv == null) return cv;
  if (cv.type === "ok" || cv.type === "some") return unwrapToMap(cv.value);
  if (cv.type === "tuple") return cv.value;
  return cv;
};

const cvBigInt = (cv: any): bigint => {
  if (typeof cv === "bigint") return cv;
  if (cv.type === "ok" || cv.type === "some" || cv.type === "err") return cvBigInt(cv.value);
  if (cv.type === "uint") return cv.value as bigint;
  if (typeof cv.value === "bigint") return cv.value;
  throw new Error(`not an integer clarity value: ${JSON.stringify(cv)}`);
};

const userCollateralValue = (user: string, price: bigint): bigint => {
  const res = simnet.callReadOnlyFn(
    "borrower-v1",
    "get-user-collaterals-value",
    [Cl.principal(user), Cl.list([Cl.uint(price)])],
    deployer
  );
  expect((res.result as any).type, "get-user-collaterals-value ok").toBe("ok");
  return cvBigInt(res.result);
};

const actionPrints = (res: any, action: string): any[] =>
  res.events
    .filter((e: any) => e.event === "print_event")
    .map((e: any) => e.data?.value?.value)
    .filter((v: any) => v && typeof v === "object" && v.action?.value === action);

const collateralList = (user: string): string[] =>
  (positionOf(user)?.collaterals?.value ?? []).map((c: any) => c.value);

const stakingWipedOut = (): boolean => {
  const res = simnet.callReadOnlyFn("staking-v1", "is-staking-wiped-out", [], deployer);
  return res.result.type === "true";
};

const uintRead = (contract: string, fn: string, args: any[] = []): bigint => {
  const res = simnet.callReadOnlyFn(contract, fn, args, deployer);
  return cvBigInt(res.result);
};

// ---------------------------------------------------------------------------
// COLLATERAL
// ---------------------------------------------------------------------------

describe("STX market: sBTC collateral lifecycle", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("add sBTC moves mock-btc from user to state-v1, records the amount, and scales 8-dec sBTC into 6-dec market value", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    const userBefore = tokenBalance(SBTC, wallet1);
    const stateBefore = tokenBalance(SBTC, STATE);
    expect(userBefore, "wallet starts with the minted sBTC").toBe(ONE_BTC);

    addCollateral(SBTC, ONE_BTC, wallet1);

    expect(tokenBalance(SBTC, wallet1), "user sBTC drops by the posted amount").toBe(
      userBefore - ONE_BTC
    );
    expect(tokenBalance(SBTC, STATE), "state-v1 sBTC rises by the posted amount").toBe(
      stateBefore + ONE_BTC
    );
    expect(userCollateralOf(wallet1, SBTC), "state-v1 records the posted amount").toBe(ONE_BTC);
    expect(collateralList(wallet1)).toEqual([`${deployer}.mock-btc`]);

    // 1 BTC = 1e8 sats = $60,000. In 6-decimal market value units: $60,000 * 1e6 =
    // 60_000_000_000. This is math-v1.to-fixed(8 -> 6) over floor(amount * price / 1e8).
    expect(userCollateralValue(wallet1, SBTC_PRICE), "8-dec sBTC valued in 6-dec units").toBe(
      60_000_000_000n
    );

    // $60,000 * 50% max LTV = $30,000. At $0.25/STX that is exactly 120,000 STX.
    borrow(120_000n * ONE_STX, wallet1);
    expect(debtParams().openInterest, "debt is recorded in 6-dec STX raw units").toBe(
      120_000n * ONE_STX
    );
    expect(
      tryBorrow(1n, wallet1).result,
      "one raw uSTX more breaches max LTV at the exact 8->6 decimal boundary"
    ).toBeErr(Cl.uint(20002));
  });

  it("add sBTC on top of an existing balance accumulates without duplicating the position entry", () => {
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, 40_000_000n, wallet1);
    addCollateral(SBTC, 60_000_000n, wallet1);

    expect(userCollateralOf(wallet1, SBTC)).toBe(ONE_BTC);
    expect(tokenBalance(SBTC, STATE)).toBe(ONE_BTC);
    expect(collateralList(wallet1), "the second deposit merges into the existing entry").toEqual([
      `${deployer}.mock-btc`,
    ]);
  });

  it("remove partial and full sBTC collateral, deleting the map entry and position list on full removal", () => {
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    const userAfterAdd = tokenBalance(SBTC, wallet1);

    removeCollateral(SBTC, 40_000_000n, wallet1);
    expect(userCollateralOf(wallet1, SBTC)).toBe(60_000_000n);
    expect(tokenBalance(SBTC, wallet1)).toBe(userAfterAdd + 40_000_000n);
    expect(tokenBalance(SBTC, STATE)).toBe(60_000_000n);
    expect(collateralList(wallet1), "partial removal keeps the token in the position list").toEqual([
      `${deployer}.mock-btc`,
    ]);

    removeCollateral(SBTC, 60_000_000n, wallet1);
    expect(
      userCollateralOf(wallet1, SBTC),
      "full removal deletes the user-collateral map entry"
    ).toBeNull();
    expect(collateralList(wallet1), "full removal drops the token from the position list").toEqual(
      []
    );
    expect(tokenBalance(SBTC, wallet1)).toBe(ONE_BTC);
    expect(tokenBalance(SBTC, STATE)).toBe(0n);
  });

  it("remove more than deposited (or removing with no balance) fails ERR-INSUFFICIENT-BALANCE (u20006)", () => {
    expect(
      tryRemoveCollateral(SBTC, 1n, wallet1).result,
      "no recorded balance hits the unwrap! on user-balance"
    ).toBeErr(Cl.uint(20006));

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, 50_000_000n, wallet1);
    expect(
      tryRemoveCollateral(SBTC, 50_000_001n, wallet1).result,
      "over-removal hits math-v1.sub returning none"
    ).toBeErr(Cl.uint(20006));

    expect(userCollateralOf(wallet1, SBTC), "failed over-removal leaves the balance intact").toBe(
      50_000_000n
    );
    expect(tokenBalance(SBTC, wallet1)).toBe(50_000_000n);
  });

  it("remove beyond max LTV fails ERR-MAX-LTV (u20002) with an exact removal boundary", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1); // value $25,000 = 25_000_000_000

    // At $60,000 each sat is worth 600 micro-USD, so its max-LTV contribution is
    // 300 micro-USD per sat. 25_000_000_000 / 300 = 83_333_333.33 -> 83_333_334 sats
    // must remain, so at most 16_666_666 sats can be removed.
    expect(
      tryRemoveCollateral(SBTC, 16_666_667n, wallet1).result,
      "one sat past the exact boundary is rejected"
    ).toBeErr(Cl.uint(20002));

    removeCollateral(SBTC, 16_666_666n, wallet1);
    expect(userCollateralOf(wallet1, SBTC), "exact boundary removal succeeds").toBe(83_333_334n);
    expect(
      tryRemoveCollateral(SBTC, 1n, wallet1).result,
      "no further removal room remains at the exact max-LTV boundary"
    ).toBeErr(Cl.uint(20002));
  });

  it("add/remove with maybe-user other than tx-sender fails ERR-NOT-TX-SENDER (u20010)", () => {
    mintSbtc(ONE_BTC, wallet1);
    expect(
      tryAddCollateral(SBTC, 10_000_000n, wallet1, wallet2).result,
      "add-collateral(..., some(other)) is ERR-NOT-TX-SENDER"
    ).toBeErr(Cl.uint(20010));

    addCollateral(SBTC, 10_000_000n, wallet1, wallet1); // sender naming itself is allowed
    expect(
      tryRemoveCollateral(SBTC, 1_000_000n, wallet1, wallet2).result,
      "remove-collateral(..., some(other)) is ERR-NOT-TX-SENDER"
    ).toBeErr(Cl.uint(20010));
    expect(userCollateralOf(wallet1, SBTC)).toBe(10_000_000n);
  });

  it("unregistered collateral fails through state-v1 ERR-COLLATERAL-NOT-SUPPORTED (u108)", () => {
    mint_token(ETH, 1_000_000, wallet1);

    const addRes = tryAddCollateral(ETH, 1_000_000n, wallet1);
    // borrower-v1 calls state-v1.get-collateral-params with try!, which returns
    // state-v1's ERR-COLLATERAL-NOT-SUPPORTED = u108 for a token absent from the
    // collaterals map (borrower-v1's own u20007 is only the zero-max-LTV guard).
    expect(addRes.result, "unregistered add-collateral returns state-v1 u108").toBeErr(Cl.uint(108));

    const removeRes = tryRemoveCollateral(ETH, 1_000_000n, wallet1);
    expect(removeRes.result, "unregistered remove-collateral returns state-v1 u108").toBeErr(
      Cl.uint(108)
    );
  });

  it("registering a collateral with zero max-ltv saves settings but blocks add with ERR-COLLATERAL-NOT-SUPPORTED (u20007)", () => {
    const saved = trySetCollateralSettings(ETH, 0, 65_000_000, 10_000_000, 8);
    expect(saved.result, "max-ltv 0 < liquidation-ltv passes update-collateral-settings").toBeOk(
      Cl.bool(true)
    );
    mint_token(ETH, 1_000_000, wallet1);

    const addRes = tryAddCollateral(ETH, 1_000_000n, wallet1);
    expect(
      addRes.result,
      "borrower-v1's (> max-ltv u0) guard rejects the zero-max-LTV registration"
    ).toBeErr(Cl.uint(20007));
  });

  it("liquidating a collateral after governance removes its registration fails with liquidator ERR-COLLATERAL-NOT-SUPPORTED (u30005)", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1);
    setPrice(SBTC, 20_000n * EIGHT_DECIMALS);
    advance(5);

    const removed = simnet.callPublicFn(
      "state-v1",
      "remove-collateral",
      [Cl.contractPrincipal(deployer, SBTC)],
      deployer
    );
    expect(removed.result, "governance removes the collateral registration").toBeOk(Cl.bool(true));

    const res = tryLiquidate(SBTC, wallet1, 2_500_000_000n, 0n, wallet5);
    expect(
      res.result,
      "get-liquidate-params finds the token in the position but state-v1 returns none"
    ).toBeErr(Cl.uint(30005));
  });

  it("1 sat of sBTC at $60,000 values to 600 micro-USD (not 0) and yields an exact 1200 raw uSTX borrow boundary", () => {
    zeroIr();
    deposit(1_000n * ONE_STX, wallet4);
    mintSbtc(1n, wallet1);
    addCollateral(SBTC, 1n, wallet1);

    // Exact contract math: floor(1 * 6e12 / 1e8) = 60_000 (8-dec), to-fixed(8->6)
    // divides by 100 -> 600 in 6-dec units. 1 sat at $60,000 is $0.0006, which is
    // 600 micro-USD, so to-fixed does NOT floor it to zero at this price.
    expect(userCollateralValue(wallet1, SBTC_PRICE), "1 sat valued in 6-dec units").toBe(600n);

    // Max LTV = floor(600 * 50e6 / 1e8) = 300. Borrowed value =
    // ceil(raw * 25e6 / 1e8) = ceil(raw / 4), so raw <= 1200 fits and 1201 does not.
    borrow(1200n, wallet1);
    expect(debtParams().openInterest).toBe(1200n);
    expect(tryBorrow(1n, wallet1).result).toBeErr(Cl.uint(20002));
  });

  it("at a $1 sBTC price, 1 sat floors to zero in 6-dec units and gives zero borrowing power", () => {
    setPrice(SBTC, 100_000_000n); // $1.00 fixed 8
    zeroIr();
    deposit(1_000n * ONE_STX, wallet4);
    mintSbtc(1n, wallet1);
    addCollateral(SBTC, 1n, wallet1);

    // floor(1 * 1e8 / 1e8) = 1 in 8-dec; to-fixed(8->6) = 1 / 100 = 0.
    expect(userCollateralValue(wallet1, 100_000_000n), "1 sat at $1 floors to 0").toBe(0n);
    expect(
      tryBorrow(1n, wallet1).result,
      "zero collateral value gives zero max-LTV borrowing power"
    ).toBeErr(Cl.uint(20002));
  });

  it("to-fixed flooring at a cents price truncates sBTC value and moves the borrow boundary", () => {
    setPrice(SBTC, 6_000_001_000_000n); // $60,000.01
    zeroIr();
    deposit(1_000n * ONE_STX, wallet4);
    mintSbtc(200n, wallet1);
    addCollateral(SBTC, 100n, wallet1);

    // Exact value of 100 sats at $60,000.01 is 60,000.01 micro-USD; the contract
    // floors twice: (100 * 6_000_001_000_000 / 1e8) = 6_000_001 then /100 = 60_000.
    expect(
      userCollateralValue(wallet1, 6_000_001_000_000n),
      "fractional micro-USD is floored"
    ).toBe(60_000n);
    // 50% LTV = 30_000; at $0.25/STX raw debt <= 120_000.
    borrow(120_000n, wallet1);
    expect(tryBorrow(1n, wallet1).result).toBeErr(Cl.uint(20002));

    // A second 100 sats floors to 120_000 exactly (200 sats = 120,000.02 exact).
    addCollateral(SBTC, 100n, wallet1);
    expect(userCollateralValue(wallet1, 6_000_001_000_000n), "200 sats floors to 120_000").toBe(
      120_000n
    );
  });

  it("price changes move health and max-LTV proportionally", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(60_000n * ONE_STX, wallet1); // $15,000 at $0.25

    // At $60,000: liquid LTV 65% of $60,000 = $39,000; debt $15,000 -> 2.60.
    expect(healthValue(wallet1), "health at $60,000").toBe(260_000_000n);
    setPrice(SBTC, 30_000n * EIGHT_DECIMALS);
    // At $30,000: liquid LTV $19,500 / $15,000 = 1.30 (exactly half).
    expect(healthValue(wallet1), "health at half price is half").toBe(130_000_000n);

    // Max LTV at $30,000 is $15,000 = exactly 60,000 STX, already fully borrowed.
    expect(
      tryBorrow(1n, wallet1).result,
      "one raw uSTX past max-LTV at $30,000 is rejected"
    ).toBeErr(Cl.uint(20002));

    setPrice(SBTC, 20_000n * EIGHT_DECIMALS);
    // At $20,000: liquid LTV $13,000 / $15,000 = 0.86666666 (floored).
    expect(healthValue(wallet1), "health at $20,000").toBe(86_666_666n);

    setPrice(SBTC, 60_000n * EIGHT_DECIMALS);
    expect(healthValue(wallet1), "health returns to 2.60 at $60,000").toBe(260_000_000n);
    // Max LTV at $60,000 is $30,000 = 120,000 STX; 60,000 STX more reaches it.
    borrow(60_000n * ONE_STX, wallet1);
    expect(healthValue(wallet1), "health after reaching max LTV at $60,000").toBe(130_000_000n);
    expect(tryBorrow(1n, wallet1).result).toBeErr(Cl.uint(20002));
  });

  it("multi-collateral: sBTC and ETH in one position, each with its own max-LTV, health sums total liquid LTV", () => {
    registerEth(2_000n * EIGHT_DECIMALS); // $2,000 per ETH, 70/80/10, 8 decimals
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(10_000_000n, wallet1); // 0.1 BTC = $6,000
    mint_token(ETH, 100_000_000, wallet1); // 1 ETH = $2,000
    addCollateral(SBTC, 10_000_000n, wallet1);
    addCollateral(ETH, 100_000_000n, wallet1);
    expect(collateralList(wallet1), "both collaterals land in the same position").toEqual([
      `${deployer}.mock-btc`,
      `${deployer}.mock-eth`,
    ]);

    borrow(12_000n * ONE_STX, wallet1); // $3,000 at $0.25
    // Liquid LTV: sBTC 0.1 * $60,000 * 65% = $3,900; ETH $2,000 * 80% = $1,600 -> $5,500.
    const h = unwrapToMap(healthOf(wallet1));
    expect(h["total-liquid-ltv"].value, "liquid LTV sums both legs").toBe(5_500_000_000n);
    expect(h["position-health"].value, "health = 5,500 / 3,000").toBe(183_333_333n);

    // Max LTV: sBTC $6,000 * 50% = $3,000; ETH $2,000 * 70% = $1,400 -> $4,400.
    // At $0.25/STX: 17,600 STX. Existing debt 12,000 STX; 5,600 STX more reaches it.
    expect(
      tryBorrow(5_600n * ONE_STX + 1n, wallet1).result,
      "one raw uSTX over combined max LTV is rejected"
    ).toBeErr(Cl.uint(20002));
    borrow(5_600n * ONE_STX, wallet1);
    expect(debtParams().openInterest).toBe(17_600n * ONE_STX);
    expect(tryBorrow(1n, wallet1).result).toBeErr(Cl.uint(20002));
  });

  it("multi-collateral: remove sBTC completely while ETH alone still holds the debt", () => {
    registerEth(2_000n * EIGHT_DECIMALS);
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(10_000_000n, wallet1);
    mint_token(ETH, 100_000_000, wallet1);
    addCollateral(SBTC, 10_000_000n, wallet1);
    addCollateral(ETH, 100_000_000n, wallet1);
    // $1,400 debt exactly equals ETH's own max LTV ($2,000 * 70%).
    borrow(5_600n * ONE_STX, wallet1);

    removeCollateral(SBTC, 10_000_000n, wallet1);
    expect(userCollateralOf(wallet1, SBTC)).toBeNull();
    expect(userCollateralOf(wallet1, ETH)).toBe(100_000_000n);
    expect(collateralList(wallet1), "position now carries only ETH").toEqual([
      `${deployer}.mock-eth`,
    ]);
    expect(positionOf(wallet1)["debt-shares"].value, "debt survives removal of the other leg").toBe(
      5_600n * ONE_STX
    );

    expect(
      tryRemoveCollateral(ETH, 1n, wallet1).result,
      "removing any ETH now breaches max LTV with the debt still open"
    ).toBeErr(Cl.uint(20002));
  });

  /**
   * This is why sBTC is this market's collateral. The contracts allow STX to be
   * registered as collateral (state-v1 only validates LTV/premium ratios), but
   * state-v1 already custodies the market token's STX liquidity. Adding STX as
   * collateral moves native STX into the same address, so stx-sip010.get-balance(state-v1)
   * (which state-v1.free-liquidity and withdrawal-caps' collateral bucket read)
   * counts liquidity + posted collateral as one sum, while total-assets stays
   * unchanged. Example: 100,000 STX liquidity + 20,000 STX collateral makes
   * free-liquidity read 120,000,001,000 and makes the 10% collateral withdrawal
   * cap ceiling 12,000,000,100 instead of 10,000,000,100.
   */
  it("STX as collateral conflates with the STX market token: free-liquidity and collateral-cap ceiling include posted STX (why sBTC is this market's collateral)", () => {
    if (STATE_V2) {
      const rejected = simnet.callPublicFn(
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
      expect(rejected.result, "state-v2 rejects the market token as collateral").toBeErr(
        Cl.uint(117)
      );
      return;
    }
    deposit(100_000n * ONE_STX, wallet4); // 100_000_000_000 raw STX + 1000 dust
    setCaps({ collateral: { [MARKET]: 10_000_000 } }); // 10% collateral cap factor
    setCollateralSettings(MARKET, 50_000_000, 65_000_000, 10_000_000, 6);

    const totalAssetsBefore = lpParams().totalAssets;
    const borrowableBefore = borrowableBalance();
    const freeBefore = freeLiquidity();
    expect(freeBefore, "state-v1 holds liquidity + 1000 dust").toBe(100_000_001_000n);
    expect(totalAssetsBefore).toBe(100_000_001_000n);

    const posted = 20_000n * ONE_STX; // 20_000_000_000 raw
    const walletBefore = stxBalance(wallet1);
    addCollateral(MARKET, posted, wallet1);

    expect(stxBalance(wallet1), "user native STX drops by the posted amount").toBe(
      walletBefore - posted
    );
    expect(userCollateralOf(wallet1, MARKET), "state-v1 records the STX collateral").toBe(posted);
    // state-v1's native STX balance is now liquidity + posted collateral.
    expect(stxBalance(STATE), "state-v1 native STX = liquidity + posted collateral").toBe(
      120_000_001_000n
    );
    // free-liquidity (stx-sip010.get-balance(state-v1)) jumps by the collateral
    // amount, while total-assets does not move.
    expect(freeLiquidity(), "free-liquidity jumps by the posted collateral").toBe(
      freeBefore + posted
    );
    expect(freeLiquidity(), "free-liquidity equals liquidity + posted collateral").toBe(
      totalAssetsBefore + posted
    );
    expect(lpParams().totalAssets, "total-assets is unchanged by posting STX collateral").toBe(
      totalAssetsBefore
    );
    expect(borrowableBalance(), "borrowable-balance is unchanged").toBe(borrowableBefore);

    // utility.get-collateral-withdrawal-caps takes the caller's total-liquidity.
    // Fed state-v1's STX balance, the cap ceiling is 10% of liquidity + collateral.
    const utilRes = simnet.callReadOnlyFn(
      "utility",
      "get-collateral-withdrawal-caps",
      [
        Cl.contractPrincipal(deployer, MARKET),
        Cl.uint(stxBalance(STATE)),
        Cl.uint(0),
      ],
      deployer
    );
    expect(utilRes.result.type).toBe("ok");
    expect(
      unwrapToMap(utilRes.result)["max-bucket"].value,
      "cap ceiling from total state-v1 STX balance"
    ).toBe(12_000_000_100n);
    // For comparison, 10% of the truly withdrawable free liquidity is lower.
    const utilFree = simnet.callReadOnlyFn(
      "utility",
      "get-collateral-withdrawal-caps",
      [
        Cl.contractPrincipal(deployer, MARKET),
        Cl.uint(freeBefore),
        Cl.uint(0),
      ],
      deployer
    );
    expect(
      unwrapToMap(utilFree.result)["max-bucket"].value,
      "cap ceiling from free liquidity alone"
    ).toBe(10_000_000_100n);

    // The actual withdrawal-caps path reads token.get-balance(state-v1), i.e. the
    // inflated total. After 20 empty blocks (12000s > 10800s decay window), the
    // bucket decays to 10% of 120_000_001_000 = 12_000_000_100, so a removal of
    // 12_000_000_100 (12% of real free liquidity) passes the collateral cap.
    advance(20);
    expect(
      tryRemoveCollateral(MARKET, 12_000_000_101n, wallet1).result,
      "one raw unit above the inflated ceiling is rejected"
    ).toBeErr(Cl.uint(120004));
    removeCollateral(MARKET, 12_000_000_100n, wallet1);
    expect(userCollateralOf(wallet1, MARKET)).toBe(posted - 12_000_000_100n);
    expect(capBucket("get-collateral-bucket", MARKET), "bucket fully consumed").toBe(0n);
  });

});

// ---------------------------------------------------------------------------
// LIQUIDATION
// ---------------------------------------------------------------------------

describe("STX market: liquidation of sBTC collateral", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("partial liquidation of a slightly unhealthy sBTC position: exact STX repay, sBTC seizure, health, and balances", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1); // debt value $25,000
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS); // collateral value $35,000
    expect(healthValue(wallet1), "pre-liquidation health 22,750 / 25,000").toBe(91_000_000n);

    advance(5); // next tx lands at borrowed-block + 6

    // liquidator-repay-amount is USD VALUE in 6-dec units: 2_500_000_000 = $2,500.
    const request = 2_500_000_000n;
    const data = liquidationData(wallet1, SBTC, request);
    expect(data.type, "get-liquidation-data succeeds").toBe("ok");
    const liq = unwrapToMap(data);
    // request $2,500 < repay-allowed $7,894.736842, so repay-amount = request.
    expect(liq["repay-amount"].value).toBe(2_500_000_000n);
    // repay-amount-tokens = ceil(2_500_000_000 * 1e8 / 25_000_000) = *4 exact.
    expect(liq["repay-amount-tokens"].value).toBe(10_000_000_000n);
    // collateral-to-give: floor(2_500_000_000 * 1.1e8 / 1e8) = 2_750_000_000
    // (8-dec value); /1e8 * 1e8 = 2_750_000_000 / 3.5e12 = 78_571 (6-dec);
    // to-fixed 6->8 multiplies by 100 -> 7_857_100 sats.
    expect(liq["collateral-to-give"].value).toBe(7_857_100n);
    expect(liq["repayment-info"].value["repay-allowed"].value).toBe(7_894_736_842n);
    expect(liq["repayment-info"].value["total-repay-amount"].value).toBe(7_894_736_842n);
    expect(liq["repayment-info"].value["repay-amount-without-discount"].value).toBe(
      31_818_181_819n
    );

    const liqStxBefore = stxBalance(wallet5);
    const stateStxBefore = stxBalance(STATE);
    const stateBtcBefore = tokenBalance(SBTC, STATE);
    const liqBtcBefore = tokenBalance(SBTC, wallet5);

    const res = liquidate(SBTC, wallet1, request, 7_857_100n, wallet5);

    expect(stxBalance(wallet5), "liquidator pays STX (the market token)").toBe(
      liqStxBefore - 10_000_000_000n
    );
    expect(stxBalance(STATE), "state-v1 receives the STX repayment").toBe(
      stateStxBefore + 10_000_000_000n
    );
    expect(tokenBalance(SBTC, STATE), "state-v1 releases sBTC").toBe(
      stateBtcBefore - 7_857_100n
    );
    expect(tokenBalance(SBTC, wallet5), "liquidator receives sBTC at the 10% premium").toBe(
      liqBtcBefore + 7_857_100n
    );
    expect(userCollateralOf(wallet1, SBTC)).toBe(ONE_BTC - 7_857_100n);

    const pos = positionOf(wallet1);
    expect(pos["debt-shares"].value, "position remains open with reduced debt").toBe(
      90_000_000_000n
    );
    expect(pos["borrowed-amount"].value).toBe(90_000_000_000n);
    expect(collateralList(wallet1)).toEqual([`${deployer}.mock-btc`]);

    const ev = actionPrints(res, "liquidate-collateral");
    expect(ev).toHaveLength(1);
    expect(ev[0]["bad-debt"].type, "bad-debt is false on the print event").toBe("false");
    expect(ev[0]["liquidated-collateral-amount"].value).toBe(7_857_100n);
    expect(ev[0]["repaid-amount"].value).toBe(10_000_000_000n);
    expect(ev[0]["repaid-shares"].value).toBe(10_000_000_000n);
    expect(ev[0]["swept"].type).toBe("none");
    const eventHealth = unwrapToMap(ev[0]["account-health"]);
    expect(eventHealth["position-health"].value).toBe(93_166_710n);

    const postHealth = healthValue(wallet1);
    expect(postHealth, "post-liquidation health").toBe(93_166_710n);
    expect(postHealth, "health moves in the right direction (improves)").toBeGreaterThan(
      91_000_000n
    );
    expect(postHealth, "post-liquidation health <= 102%").toBeLessThanOrEqual(102_000_000n);
  });

  it("liquidation is rejected for a healthy position (u30003)", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1);
    advance(6);

    expect(healthValue(wallet1)).toBeGreaterThan(100_000_000n);
    const res = tryLiquidate(SBTC, wallet1, 2_500_000_000n, 0n, wallet5);
    expect(res.result, "healthy position is ERR-USER-POSITION-HEALTHY").toBeErr(Cl.uint(30003));
    expect(userCollateralOf(wallet1, SBTC)).toBe(ONE_BTC);
  });

  it("liquidation is rejected before the 6-block gap (u30011) and allowed exactly at the gap", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1);
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);

    advance(4); // borrow at B; advance -> B+4; next tx executes at B+5 (gap 5 < 6)
    const early = tryLiquidate(SBTC, wallet1, 2_500_000_000n, 1n, wallet5);
    expect(early.result, "gap of 5 blocks is ERR-LIQUIDATION-NOT-ALLOWED").toBeErr(Cl.uint(30011));
    expect(userCollateralOf(wallet1, SBTC), "rejected liquidation changes nothing").toBe(ONE_BTC);

    // The failed tx consumed a block; the next call executes at B+6, gap exactly 6.
    const atGap = tryLiquidate(SBTC, wallet1, 2_500_000_000n, 1n, wallet5);
    expect(atGap.result, "gap exactly 6 blocks is allowed").toBeOk(Cl.bool(true));
  });

  it("liquidation is rejected for zero liquidator-repay-amount (u30010)", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1);
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    advance(5);

    const data = liquidationData(wallet1, SBTC, 0n);
    expect(data.type, "get-liquidation-data rejects zero repay").toBe("err");
    expect(cvBigInt(data), "read-only zero-repay error").toBe(30010n);

    const res = tryLiquidate(SBTC, wallet1, 0n, 0n, wallet5);
    expect(res.result, "execute-liquidation rejects zero repay").toBeErr(Cl.uint(30010));
    expect(userCollateralOf(wallet1, SBTC)).toBe(ONE_BTC);
    expect(positionOf(wallet1)["debt-shares"].value).toBe(100_000n * ONE_STX);
  });

  it("liquidation slippage guard rejects when min-collateral-expected exceeds the seizure (u30007)", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1);
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    advance(5);

    const liqStxBefore = stxBalance(wallet5);
    const stateBtcBefore = tokenBalance(SBTC, STATE);
    const res = tryLiquidate(SBTC, wallet1, 2_500_000_000n, 7_857_101n, wallet5);
    expect(res.result, "one sat above expected seizure is ERR-SLIPPAGE").toBeErr(Cl.uint(30007));

    // The state update precedes the slippage check in the contract, so the rollback
    // must restore every balance and the position.
    expect(stxBalance(wallet5)).toBe(liqStxBefore);
    expect(tokenBalance(SBTC, STATE)).toBe(stateBtcBefore);
    expect(userCollateralOf(wallet1, SBTC)).toBe(ONE_BTC);
    expect(positionOf(wallet1)["debt-shares"].value).toBe(100_000n * ONE_STX);

    // The exact expected minimum passes.
    const ok = tryLiquidate(SBTC, wallet1, 2_500_000_000n, 7_857_100n, wallet5);
    expect(ok.result, "exact min-collateral-expected passes the guard").toBeOk(Cl.bool(true));
  });

  it("liquidator-repay-amount larger than repay-allowed clamps to repay-allowed at the exact premium math", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1);
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    advance(5);

    // Request $10,000 of value, above the $7,894.74 repay-allowed for this position.
    const request = 10_000_000_000n;
    const data = liquidationData(wallet1, SBTC, request);
    expect(data.type).toBe("ok");
    const liq = unwrapToMap(data);
    expect(liq["repayment-info"].value["repay-allowed"].value).toBe(7_894_736_842n);
    expect(liq["repay-amount"].value, "repay-amount clamps to repay-allowed").toBe(7_894_736_842n);

    // STX at $0.25: repay-amount-tokens = ceil(7_894_736_842 * 1e8 / 25_000_000)
    // = 7_894_736_842 * 4 = 31_578_947_368 raw uSTX (6-dec STX).
    expect(liq["repay-amount-tokens"].value).toBe(31_578_947_368n);
    // Premium math: 7_894_736_842 * 1.1 = 8_684_210_526.2 -> floor 8_684_210_526;
    // / 3.5e12 * 1e8 = 248_120.3007 -> floor 248_120 (6-dec) -> *100 = 24_812_000 sats.
    expect(liq["collateral-to-give"].value).toBe(24_812_000n);

    const liqStxBefore = stxBalance(wallet5);
    const stateStxBefore = stxBalance(STATE);
    const stateBtcBefore = tokenBalance(SBTC, STATE);
    const liqBtcBefore = tokenBalance(SBTC, wallet5);
    const res = liquidate(SBTC, wallet1, request, 24_812_000n, wallet5);

    expect(stxBalance(wallet5)).toBe(liqStxBefore - 31_578_947_368n);
    expect(stxBalance(STATE)).toBe(stateStxBefore + 31_578_947_368n);
    expect(tokenBalance(SBTC, STATE)).toBe(stateBtcBefore - 24_812_000n);
    expect(tokenBalance(SBTC, wallet5)).toBe(liqBtcBefore + 24_812_000n);
    expect(userCollateralOf(wallet1, SBTC)).toBe(ONE_BTC - 24_812_000n);

    const pos = positionOf(wallet1);
    expect(pos["debt-shares"].value).toBe(68_421_052_632n);
    expect(pos["borrowed-amount"].value).toBe(68_421_052_632n);

    const ev = actionPrints(res, "liquidate-collateral");
    expect(ev).toHaveLength(1);
    expect(ev[0]["bad-debt"].type).toBe("false");
    const eventHealth = unwrapToMap(ev[0]["account-health"]);
    expect(eventHealth["position-health"].value).toBe(100_000_039n);
    expect(healthValue(wallet1), "post-liquidation health <= 102%").toBe(100_000_039n);
  });

  it("liquidation premium rounding: floors in calc-collateral-to-give, caps at user balance, and seizure quantizes to collateral decimals", () => {
    // Direct read-only exercise of liquidator-v1.liquidate with the same numbers
    // as the partial-liquidation scenario above.
    const baseArgs = (deposited: bigint, decimals: bigint) => [
      Cl.uint(25_000_000_000), // debt value
      Cl.uint(22_750_000_000), // total-collaterals-liquid-value
      Cl.uint(35_000_000_000), // collateral-value
      Cl.uint(10_000_000), // liquidation-discount (10% premium)
      Cl.uint(65_000_000), // collateral-liquid-ltv
      Cl.uint(deposited), // deposited-collateral-amount
      Cl.uint(3_500_000_000_000), // collateral-price ($35,000)
      Cl.uint(10_000_000_000), // liquidator-repay-amount ($10,000 value)
      Cl.uint(decimals),
    ];

    const res = simnet.callReadOnlyFn(
      "liquidator-v1",
      "liquidate",
      baseArgs(ONE_BTC, 8n),
      deployer
    );
    expect(res.result.type).toBe("ok");
    const out = unwrapToMap(res.result);
    expect(out["repay-amount"].value).toBe(7_894_736_842n);
    expect(out["collateral-to-give"].value, "two floors: premium floor then 6-dec quantization").toBe(
      24_812_000n
    );
    expect(out["collateral-to-give"].value % 100n, "8-dec seizure is quantized to 100-sat steps").toBe(
      0n
    );
    const repayInfo = unwrapToMap(out["repayment-info"]);
    expect(repayInfo["denominator"].value).toBe(28_500_000n);
    expect(repayInfo["total-repay-amount"].value).toBe(7_894_736_842n);
    expect(repayInfo["repay-amount-without-discount"].value).toBe(31_818_181_819n);

    // Cap branch: a deposited balance below the computed seizure is returned as-is.
    const capped = simnet.callReadOnlyFn(
      "liquidator-v1",
      "liquidate",
      baseArgs(500n, 8n),
      deployer
    );
    expect(capped.result.type).toBe("ok");
    expect(
      unwrapToMap(capped.result)["collateral-to-give"].value,
      "collateral-to-give caps at the user's deposited balance"
    ).toBe(500n);

    // 10-dec collateral: the same intermediate 6-dec amount becomes 248_120 * 1e4.
    const tenDec = simnet.callReadOnlyFn(
      "liquidator-v1",
      "liquidate",
      baseArgs(10_000_000_000n, 10n),
      deployer
    );
    expect(tenDec.result.type).toBe("ok");
    expect(unwrapToMap(tenDec.result)["collateral-to-give"].value).toBe(2_481_200_000n);
  });

  it("repay-amount-tokens rounds USD value up to raw uSTX when STX is $0.30 (ceil conversion)", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1); // at $0.25: $25,000 value, health 156%

    setPrice(MARKET, 30_000_000n); // STX = $0.30
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    // Debt value = ceil(100_000e6 * 0.30) = 30_000_000_000; health 22,750/30,000.
    expect(healthValue(wallet1)).toBe(75_833_333n);
    advance(5);

    const data = liquidationData(wallet1, SBTC, 100_000_000_000n);
    expect(data.type).toBe("ok");
    const liq = unwrapToMap(data);
    expect(liq["repay-amount"].value).toBe(25_438_596_491n);
    // ceil(25_438_596_491 * 1e8 / 30_000_000) = ceil(84_795_321_636.66...) = 84_795_321_637.
    expect(liq["repay-amount-tokens"].value, "USD->STX conversion rounds up").toBe(
      84_795_321_637n
    );
    expect(liq["collateral-to-give"].value).toBe(79_949_800n);

    const res = liquidate(SBTC, wallet1, 100_000_000_000n, 79_949_800n, wallet5);
    expect(actionPrints(res, "liquidate-collateral")[0]["bad-debt"].type).toBe("false");
    expect(healthValue(wallet1), "post-liquidation health <= 102%").toBe(100_000_372n);
    expect(positionOf(wallet1)["borrowed-amount"].value).toBe(15_204_678_363n);
  });

  it("full liquidation of a deeply underwater but solvent multi-collateral position: full sBTC seizure, bad-debt false, health after, and LEV-M-01 stale list", () => {
    registerEth(2_000n * EIGHT_DECIMALS);
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(1_000_000n, wallet1); // 0.01 BTC
    mint_token(ETH, 100_000_000, wallet1); // 1 ETH
    addCollateral(SBTC, 1_000_000n, wallet1);
    addCollateral(ETH, 100_000_000n, wallet1);
    borrow(4_800n * ONE_STX, wallet1); // $1,200 at $0.25 (max $1,700)

    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    setPrice(ETH, 1_000n * EIGHT_DECIMALS);
    expect(healthValue(wallet1)).toBe(85_625_000n);
    advance(5);

    // Requesting $100,000 clamps to the specific-collateral cap, full sBTC seizure.
    // repay-allowed = min(total-repay 605_263_157, sBTC-only without discount
    // 318_181_819, debt 1_200_000_000) = 318_181_819.
    const request = 100_000_000_000n;
    const data = liquidationData(wallet1, SBTC, request);
    expect(data.type).toBe("ok");
    const liq = unwrapToMap(data);
    expect(liq["repay-amount"].value).toBe(318_181_819n);
    expect(liq["repay-amount-tokens"].value).toBe(1_272_727_276n); // *4 exact
    expect(liq["collateral-to-give"].value, "seizes the whole 0.01 BTC leg").toBe(1_000_000n);

    const liqStxBefore = stxBalance(wallet5);
    const res = liquidate(SBTC, wallet1, request, 1_000_000n, wallet5);

    expect(stxBalance(wallet5)).toBe(liqStxBefore - 1_272_727_276n);
    expect(tokenBalance(SBTC, wallet5)).toBe(1_000_000n);
    expect(tokenBalance(SBTC, STATE)).toBe(0n);
    expect(userCollateralOf(wallet1, SBTC), "liquidated collateral map amount is zero").toBe(0n);
    expect(userCollateralOf(wallet1, ETH), "the ETH leg is untouched").toBe(100_000_000n);

    // LEV-M-01 (state-v1 immutable): update-liquidate-collateral-state writes back
    // the stale position collaterals list instead of the updated-collaterals input,
    // so the fully seized, zero-balance token stays in the position list.
    expect(collateralList(wallet1), "LEV-M-01: stale list keeps the seized token").toEqual(
      STATE_V2 ? [`${deployer}.mock-eth`] : [`${deployer}.mock-btc`, `${deployer}.mock-eth`]
    );

    const pos = positionOf(wallet1);
    // Full debt clearing under bad-debt false is arithmetically impossible:
    // bad-debt false requires CV >= debt + 10% reward, while repay-allowed is
    // capped by total-repay-amount < debt once total-repay includes the
    // (1+premium)*liqLtv denominator (here 0.285). The debt survives.
    expect(pos["debt-shares"].value).toBe(3_527_272_724n);
    expect(pos["borrowed-amount"].value).toBe(3_527_272_724n);

    const ev = actionPrints(res, "liquidate-collateral");
    expect(ev).toHaveLength(1);
    expect(ev[0]["bad-debt"].type).toBe("false");
    expect(ev[0]["swept"].type).toBe("none");
    const eventHealth = unwrapToMap(ev[0]["account-health"]);
    expect(eventHealth["position-health"].value).toBe(90_721_649n);
    expect(healthValue(wallet1), "post-liquidation health <= 102%").toBe(90_721_649n);
  });

  it("bad-debt socialization with reserve: seizes all collateral, clears debt, reserve absorbs first, LP total-assets absorbs the rest", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    depositToReserve(4_000_000_000n); // 4,000 STX
    zeroIr();
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(120_000n * ONE_STX, wallet1); // $30,000 at $0.25 (max LTV exactly)
    setPrice(SBTC, 20_000n * EIGHT_DECIMALS); // $20,000: CV < debt + reward (bad debt)
    advance(5);

    const totalAssetsBefore = lpParams().totalAssets;
    expect(totalAssetsBefore).toBe(1_000_000_001_000n);
    expect(reserveBalance()).toBe(4_000_000_000n);

    // repay-allowed = ceil(20_000_000_000 / 1.1) = 18_181_818_182;
    // repay-amount-tokens = 18_181_818_182 * 4 = 72_727_272_728;
    // seizure = floor(18_181_818_182 * 1.1) -> 20_000_000_000 value -> 1 BTC full.
    const request = 100_000_000_000n;
    const data = liquidationData(wallet1, SBTC, request);
    expect(data.type).toBe("ok");
    const liq = unwrapToMap(data);
    expect(liq["repay-amount"].value).toBe(18_181_818_182n);
    expect(liq["repay-amount-tokens"].value).toBe(72_727_272_728n);
    expect(liq["collateral-to-give"].value).toBe(ONE_BTC);

    const liqStxBefore = stxBalance(wallet5);
    const stateStxBefore = stxBalance(STATE);
    const res = liquidate(SBTC, wallet1, request, ONE_BTC, wallet5);

    // all collateral seized; debt zeroed
    expect(tokenBalance(SBTC, wallet5)).toBe(ONE_BTC);
    expect(tokenBalance(SBTC, STATE)).toBe(0n);
    expect(userCollateralOf(wallet1, SBTC)).toBe(0n);
    expect(positionOf(wallet1)["debt-shares"].value).toBe(0n);
    expect(positionOf(wallet1)["borrowed-amount"].value).toBe(0n);
    expect(healthValue(wallet1), "zero debt reads as health 1.00").toBe(100_000_000n);

    // liquidator paid the full repay in STX; state received it
    expect(stxBalance(wallet5)).toBe(liqStxBefore - 72_727_272_728n);
    expect(stxBalance(STATE)).toBe(stateStxBefore + 72_727_272_728n);

    // remaining debt after repay = 120_000_000_000 - 72_727_272_728 = 47_272_727_272.
    // Reserve 4_000_000_000 absorbs part (reserve -> 0); LP total-assets absorbs
    // the remaining 43_272_727_272.
    expect(reserveBalance(), "reserve is fully consumed first").toBe(0n);
    expect(lpParams().totalAssets, "LP total-assets written down by the uncovered loss").toBe(
      956_727_273_728n
    );
    expect(borrowableBalance()).toBe(STATE_V2 ? 956_727_273_728n : 909_454_546_456n);
    expect(lpParams().totalAssets, "no negative balances").toBeGreaterThan(0n);
    expect(borrowableBalance()).toBeGreaterThan(0n);

    const ev = actionPrints(res, "liquidate-collateral");
    expect(ev).toHaveLength(1);
    expect(ev[0]["bad-debt"].type, "bad-debt true on the print event").toBe("true");
    expect(ev[0]["swept"].type, "full exact seizure needs no sweep").toBe("none");

    const soc = actionPrints(res, "socialized-bad-debt");
    expect(soc, "socialize-bad-debt prints").toHaveLength(1);
    expect(soc[0]["amount"].value).toBe(47_272_727_272n);
    expect(soc[0]["lp-part"].value).toBe(47_272_727_272n);
    expect(soc[0]["staked-part"].value).toBe(0n);
    expect(soc[0]["protocol-part"].value).toBe(0n);
    expect(soc[0]["updated-total-borrowed-amount"].value).toBe(0n);
    expect(soc[0]["burned-staking-lp-tokens"].value).toBe(0n);

    // LEV-M-01: state-v1 keeps the zeroed token in the list; state-v2 drops it.
    expect(collateralList(wallet1)).toEqual(STATE_V2 ? [] : [`${deployer}.mock-btc`]);
  });

  it("bad-debt with staked LP: slash burns staked LP first, then reserve, then LP total-assets", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    initStaking();
    stake(5_000_000_000n, wallet4); // 5,000 STX worth of LP tokens
    depositToReserve(4_000_000_000n); // 4,000 STX
    zeroIr();

    expect(stakedLpBalance(wallet4)).toBe(5_000_000_000n);
    expect(uintRead("staking-v1", "get-active-staked-lp-tokens")).toBe(5_000_000_000n);
    expect(
      lpTokenBalance(`${deployer}.staking-v1`),
      "staking contract holds the staked LP tokens"
    ).toBe(5_000_000_000n);

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(120_000n * ONE_STX, wallet1); // $30,000
    setPrice(SBTC, 20_000n * EIGHT_DECIMALS);
    advance(5);

    const res = liquidate(SBTC, wallet1, 100_000_000_000n, ONE_BTC, wallet5);

    // Socialized 47_272_727_272 LP-token-equivalent (ratio 1 at zero interest).
    // Staked 5_000_000_000 is slashed (wiping out staking), then reserve 4_000_000_000,
    // then LP total-assets absorbs 38_272_727_272.
    expect(positionOf(wallet1)["debt-shares"].value).toBe(0n);
    expect(positionOf(wallet1)["borrowed-amount"].value).toBe(0n);
    expect(reserveBalance()).toBe(0n);
    expect(lpParams().totalAssets).toBe(956_727_273_728n);
    expect(borrowableBalance()).toBe(STATE_V2 ? 956_727_273_728n : 909_454_546_456n);
    expect(lpParams().totalAssets).toBeGreaterThan(0n);
    expect(borrowableBalance()).toBeGreaterThan(0n);

    // Staked LP accounting: all 5e9 staked LP tokens burned and staking wiped out.
    expect(
      cvBigInt(
        simnet.callReadOnlyFn("staking-v1", "get-active-staked-lp-tokens", [], deployer).result
      ),
      "active staked LP accounting is slashed to zero"
    ).toBe(0n);
    expect(
      cvBigInt(
        simnet.callReadOnlyFn("staking-v1", "get-total-staked-lp-tokens", [], deployer).result
      ),
      "total staked LP accounting is slashed to zero"
    ).toBe(0n);
    expect(
      lpTokenBalance(`${deployer}.staking-v1`),
      "staked LP tokens are burned from the staking contract"
    ).toBe(0n);
    expect(stakingWipedOut(), "slashing every staked token wipes out staking").toBe(true);

    const ev = actionPrints(res, "liquidate-collateral");
    expect(ev[0]["bad-debt"].type).toBe("true");
    const soc = actionPrints(res, "socialized-bad-debt");
    expect(soc).toHaveLength(1);
    expect(soc[0]["amount"].value).toBe(47_272_727_272n);
    expect(soc[0]["lp-part"].value).toBe(47_272_727_272n);
    expect(soc[0]["burned-staking-lp-tokens"].value, "the full staked balance is slashed").toBe(
      5_000_000_000n
    );
  });

  it("dust residue: a cents price leaves a 1-sat unseizable remainder, and the #96 sweep seizes it fully so socialization fires", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    const collateral = 100_000_101n; // 1.00000101 BTC
    mintSbtc(collateral, wallet1);
    addCollateral(SBTC, collateral, wallet1);
    borrow(120_000n * ONE_STX, wallet1); // $30,000
    setPrice(SBTC, 2_013_742_000_000n); // $20,137.42 (carries cents)
    advance(5);

    const request = 100_000_000_000n;
    const data = liquidationData(wallet1, SBTC, request);
    expect(data.type).toBe("ok");
    const liq = unwrapToMap(data);
    // repay-allowed = ceil(20_137_440_338 / 1.1) = 18_306_763_944;
    // repay-amount-tokens = 18_306_763_944 * 4 = 73_227_055_776;
    // computed seizure = 100_000_100 sats, leaving 1 sat whose value floors to 0
    // so max-seizable-from is 0; sweep returns the full 100_000_101 balance.
    expect(liq["repay-amount"].value).toBe(18_306_763_944n);
    expect(liq["repay-amount-tokens"].value).toBe(73_227_055_776n);
    expect(liq["collateral-to-give"].value, "swept seizure in get-liquidation-data").toBe(
      100_000_101n
    );

    const res = liquidate(SBTC, wallet1, request, 100_000_101n, wallet5);

    expect(userCollateralOf(wallet1, SBTC), "no residue remains").toBe(0n);
    expect(tokenBalance(SBTC, wallet5), "liquidator gets the whole balance").toBe(100_000_101n);
    expect(tokenBalance(SBTC, STATE)).toBe(0n);
    expect(positionOf(wallet1)["debt-shares"].value, "debt zeroed by socialization").toBe(0n);

    const ev = actionPrints(res, "liquidate-collateral");
    expect(ev).toHaveLength(1);
    expect(ev[0]["bad-debt"].type).toBe("true");
    expect(ev[0]["liquidated-collateral-amount"].value).toBe(100_000_101n);
    expect(ev[0]["swept"].type, "the sweep is recorded on the event").toBe("some");
    const swept = unwrapToMap(ev[0]["swept"]);
    expect(swept["computed"].value, "computed seizure").toBe(100_000_100n);
    expect(swept["given"].value, "swept seizure equals the full user balance").toBe(100_000_101n);

    const soc = actionPrints(res, "socialized-bad-debt");
    expect(soc, "sweeping the residue unblocks socialization").toHaveLength(1);
    expect(soc[0]["amount"].value).toBe(46_772_944_224n);
    expect(lpParams().totalAssets).toBe(953_227_056_776n);
    expect(reserveBalance()).toBe(0n);
  });

  it("batch-liquidate: two solvent and one bad-debt entry in one accrual, exact per-user outcomes, order preserved", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    for (const user of [wallet1, wallet2, wallet3]) {
      mintSbtc(ONE_BTC, user);
      addCollateral(SBTC, ONE_BTC, user);
    }
    borrow(100_000n * ONE_STX, wallet1);
    borrow(100_000n * ONE_STX, wallet2);
    borrow(120_000n * ONE_STX, wallet3);
    setPrice(SBTC, 30_000n * EIGHT_DECIMALS); // $30,000
    advance(5);

    const lastAccrualBefore = unwrapToMap(
      simnet.callReadOnlyFn("state-v1", "get-accrue-interest-params", [], deployer).result
    )["last-accrued-block-time"].value as bigint;

    const stateStxBefore = stxBalance(STATE);
    const liqStxBefore = stxBalance(wallet5);
    const stateBtcBefore = tokenBalance(SBTC, STATE);
    const liqBtcBefore = tokenBalance(SBTC, wallet5);
    const assetsBefore = lpParams().totalAssets;
    expect(assetsBefore).toBe(1_000_000_001_000n);

    // At $30,000:
    //  - debt 100k STX ($25,000): CV $30,000, reward $3,000 -> bad-debt false;
    //    repay-allowed 19_298_245_614, tokens 77_192_982_456, seizure 70_760_200.
    //  - debt 120k STX ($30,000): CV $30,000 < debt + reward $33,000 -> bad-debt true;
    //    repay-allowed = ceil($30,000/1.1) = 27_272_727_273; tokens 109_090_909_092;
    //    seizure full 100_000_000; socialized debt 120e9 - 109_090_909_092 = 10_909_090_908.
    const request = 100_000_000_000n;
    const res = tryBatchLiquidate(
      SBTC,
      [
        { user: wallet1, repay: request, minCollateral: 70_760_200n },
        { user: wallet3, repay: request, minCollateral: 100_000_000n },
        { user: wallet2, repay: request, minCollateral: 70_760_200n },
      ],
      wallet5
    );
    expect(res.result, "batch-liquidate succeeds").toBeOk(Cl.bool(true));

    const evs = actionPrints(res, "liquidate-collateral");
    expect(evs, "one liquidation event per entry").toHaveLength(3);
    expect(evs.map((e) => e["user"].value), "entries execute in list order").toEqual([
      wallet1,
      wallet3,
      wallet2,
    ]);
    expect(evs.map((e) => e["repaid-amount"].value)).toEqual([
      77_192_982_456n,
      109_090_909_092n,
      77_192_982_456n,
    ]);
    expect(evs.map((e) => e["liquidated-collateral-amount"].value)).toEqual([
      70_760_200n,
      100_000_000n,
      70_760_200n,
    ]);
    expect(evs.map((e) => e["bad-debt"].type)).toEqual(["false", "true", "false"]);

    const soc = actionPrints(res, "socialized-bad-debt");
    expect(soc, "only the bad-debt entry socializes").toHaveLength(1);
    expect(soc[0]["amount"].value).toBe(10_909_090_908n);

    // Per-user collateral and debt outcomes.
    expect(userCollateralOf(wallet1, SBTC)).toBe(29_239_800n);
    expect(userCollateralOf(wallet2, SBTC)).toBe(29_239_800n);
    expect(userCollateralOf(wallet3, SBTC), "bad-debt entry collateral is zeroed").toBe(0n);
    expect(collateralList(wallet3), "LEV-M-01: stale list on the socialized position").toEqual(
      STATE_V2 ? [] : [`${deployer}.mock-btc`]
    );
    expect(positionOf(wallet1)["debt-shares"].value).toBe(22_807_017_544n);
    expect(positionOf(wallet1)["borrowed-amount"].value).toBe(22_807_017_544n);
    expect(positionOf(wallet2)["debt-shares"].value).toBe(22_807_017_544n);
    expect(positionOf(wallet3)["debt-shares"].value).toBe(0n);
    expect(positionOf(wallet3)["borrowed-amount"].value).toBe(0n);

    // Aggregate STX and sBTC movements: exact sums over the three entries.
    const totalRepayTokens = 263_476_874_004n; // 2 * 77_192_982_456 + 109_090_909_092
    const totalSeizure = 241_520_400n; // 2 * 70_760_200 + 100_000_000
    expect(stxBalance(wallet5)).toBe(liqStxBefore - totalRepayTokens);
    expect(stxBalance(STATE)).toBe(stateStxBefore + totalRepayTokens);
    expect(tokenBalance(SBTC, wallet5)).toBe(liqBtcBefore + totalSeizure);
    expect(tokenBalance(SBTC, STATE)).toBe(stateBtcBefore - totalSeizure);

    // Debt params and LP assets: 10_909_090_908 written off, no reserve/staking.
    const dp = debtParams();
    expect(dp.openInterest).toBe(45_614_035_088n);
    expect(dp.totalDebtShares).toBe(45_614_035_088n);
    expect(lpParams().totalAssets).toBe(989_090_910_092n);

    // Single accrual at the top of batch-liquidate.
    const lastAccrualAfter = unwrapToMap(
      simnet.callReadOnlyFn("state-v1", "get-accrue-interest-params", [], deployer).result
    )["last-accrued-block-time"].value as bigint;
    expect(lastAccrualAfter, "the batch accrues interest once at its top").toBeGreaterThan(
      lastAccrualBefore
    );
  });

  it("batch-liquidate processes entries in order: two entries for one user compose against the updated position", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1);
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    advance(5);

    // Entry 1 repays $2,500 value: tokens 10_000_000_000, seizure 7_857_100.
    // Entry 2 then sees collateral 92_142_900 and debt 90_000_000_000 raw; it
    // repays $1,000 value: tokens 4_000_000_000, seizure 3_142_800.
    const res = tryBatchLiquidate(
      SBTC,
      [
        { user: wallet1, repay: 2_500_000_000n, minCollateral: 7_857_100n },
        { user: wallet1, repay: 1_000_000_000n, minCollateral: 3_142_800n },
      ],
      wallet5
    );
    expect(res.result).toBeOk(Cl.bool(true));

    const evs = actionPrints(res, "liquidate-collateral");
    expect(evs).toHaveLength(2);
    expect(evs[0]["repaid-amount"].value).toBe(10_000_000_000n);
    expect(evs[0]["liquidated-collateral-amount"].value).toBe(7_857_100n);
    expect(evs[1]["repaid-amount"].value).toBe(4_000_000_000n);
    expect(evs[1]["liquidated-collateral-amount"].value).toBe(3_142_800n);

    expect(userCollateralOf(wallet1, SBTC)).toBe(89_000_100n);
    expect(positionOf(wallet1)["debt-shares"].value).toBe(86_000_000_000n);
    expect(positionOf(wallet1)["borrowed-amount"].value).toBe(86_000_000_000n);
  });

  it("batch-liquidate rolls back atomically when any entry is healthy, regardless of entry order", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1); // unhealthy at $35,000
    mintSbtc(ONE_BTC, wallet2);
    addCollateral(SBTC, ONE_BTC, wallet2);
    borrow(60_000n * ONE_STX, wallet2); // $15,000 debt; healthy at $35,000
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    advance(5);

    expect(healthValue(wallet1)).toBeLessThan(100_000_000n);
    expect(healthValue(wallet2)).toBeGreaterThan(100_000_000n);

    const snapshot = () => ({
      coll1: userCollateralOf(wallet1, SBTC),
      debt1: positionOf(wallet1)["debt-shares"].value as bigint,
      coll2: userCollateralOf(wallet2, SBTC),
      debt2: positionOf(wallet2)["debt-shares"].value as bigint,
      liqStx: stxBalance(wallet5),
      stateStx: stxBalance(STATE),
      stateBtc: tokenBalance(SBTC, STATE),
    });
    const before = snapshot();

    const unhealthyFirst = tryBatchLiquidate(
      SBTC,
      [
        { user: wallet1, repay: 2_500_000_000n, minCollateral: 1n },
        { user: wallet2, repay: 2_500_000_000n, minCollateral: 1n },
      ],
      wallet5
    );
    expect(unhealthyFirst.result, "healthy entry second aborts the batch").toBeErr(
      Cl.uint(30003)
    );
    expect(snapshot(), "first entry's state changes roll back with the batch").toEqual(before);

    const healthyFirst = tryBatchLiquidate(
      SBTC,
      [
        { user: wallet2, repay: 2_500_000_000n, minCollateral: 1n },
        { user: wallet1, repay: 2_500_000_000n, minCollateral: 1n },
      ],
      wallet5
    );
    expect(healthyFirst.result, "healthy entry first aborts the batch").toBeErr(Cl.uint(30003));
    expect(snapshot(), "nothing changes regardless of entry order").toEqual(before);
  });

  it("full liquidation of a deeply underwater but solvent single-collateral position: exact seizure, bad-debt false, and debt survives", () => {
    zeroIr();
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(72_000n * ONE_STX, wallet1); // $18,000 at $0.25 (max LTV $30,000)
    setPrice(SBTC, 20_000n * EIGHT_DECIMALS); // CV $20,000 == debt + 10% reward -> bad-debt false
    // health = liquid LTV 13,000 / 18,000 = 0.72222222 (deeply underwater).
    expect(healthValue(wallet1)).toBe(72_222_222n);
    advance(5);

    // repay-allowed = min(total-repay 17_543_859_649, without-discount 18_181_818_182,
    // debt 18_000_000_000) = 17_543_859_649. tokens = *4 = 70_175_438_596 raw STX.
    // seizure: 17_543_859_649 * 1.1 = 19_298_245_613.9 -> floor 19_298_245_613;
    // / 2e12 * 1e8 = 964_912 (6-dec) -> *100 = 96_491_200 sats.
    const request = 100_000_000_000n;
    const data = liquidationData(wallet1, SBTC, request);
    expect(data.type).toBe("ok");
    const liq = unwrapToMap(data);
    expect(liq["repay-amount"].value).toBe(17_543_859_649n);
    expect(liq["repay-amount-tokens"].value).toBe(70_175_438_596n);
    expect(liq["collateral-to-give"].value).toBe(96_491_200n);

    const res = liquidate(SBTC, wallet1, request, 96_491_200n, wallet5);
    expect(userCollateralOf(wallet1, SBTC)).toBe(3_508_800n);
    expect(tokenBalance(SBTC, wallet5)).toBe(96_491_200n);
    expect(positionOf(wallet1)["debt-shares"].value).toBe(1_824_561_404n);
    expect(positionOf(wallet1)["borrowed-amount"].value).toBe(1_824_561_404n);
    const ev = actionPrints(res, "liquidate-collateral");
    expect(ev[0]["bad-debt"].type).toBe("false");
    const eventHealth = unwrapToMap(ev[0]["account-health"]);
    expect(eventHealth["position-health"].value).toBe(100_000_799n);
    expect(healthValue(wallet1)).toBe(100_000_799n);
    // repay-allowed is total-repay-amount, strictly below the $18,000 value debt;
    // clearing debt would require bad-debt true (or socialization). The debt and
    // the residual 3,508,800 sats both remain.
  });

  it("flash-loan-funded liquidation through mock-liquidator-with-flash-loan repays STX and seizes sBTC from pre-funded proceeds", () => {
    allowFlashCallback("mock-liquidator-with-flash-loan");
    deposit(1_000_000n * ONE_STX, wallet4);
    zeroIr(); // flash-loan fee will be paid to the temporary governance (wallet8)
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1);
    setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
    advance(5);

    const request = 2_500_000_000n; // liquidator-repay-amount in 6-dec USD value
    const repayTokens = 10_000_000_000n; // 4 * request at $0.25/STX
    const fee = 1_000_000n; // ceil(repayTokens * 10_000 / 100_000_000)
    // The mock callback has no sBTC->STX swap: it just calls liquidate-collateral
    // and repays the flash loan. Pre-funding stands in for the seized-collateral
    // swap proceeds. mock-liquidator-with-flash-loan sizes the flash loan from
    // repay-amount-tokens, so the required STX is repayTokens + the fee on it.
    const prefund = repayTokens + fee; // 10_001_000_000 raw uSTX
    giveStx(FLASH_LIQUIDATOR, prefund, wallet5);
    expect(stxBalance(FLASH_LIQUIDATOR)).toBe(prefund);

    const stateStxBefore = stxBalance(STATE);
    const govStxBefore = stxBalance(wallet8);
    const wallet5StxBefore = stxBalance(wallet5);
    const res = simnet.callPublicFn(
      "mock-liquidator-with-flash-loan",
      "liquidate-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.principal(wallet1),
        Cl.uint(request),
        Cl.uint(repayTokens),
        Cl.uint(7_857_100n),
        Cl.contractPrincipal(deployer, "mock-liquidator-with-flash-loan"),
      ],
      wallet5
    );
    expect(res.result, "flash-loan-funded liquidation succeeds").toBeOk(Cl.bool(true));

    const flashEv = actionPrints(res, "flash-loan")[0];
    expect(
      flashEv["amount"].value,
      "flash loan is sized from repay-amount-tokens (4x the par request)"
    ).toBe(10_000_000_000n);
    expect(flashEv["amount"].value).toBe(4n * request);
    expect(flashEv["fee"].value, "fee is charged on repay-amount-tokens").toBe(1_000_000n);

    expect(stxBalance(FLASH_LIQUIDATOR), "pre-funded STX is fully consumed").toBe(0n);
    expect(tokenBalance(SBTC, FLASH_LIQUIDATOR), "the seized sBTC stays in the callback contract").toBe(
      7_857_100n
    );
    expect(tokenBalance(SBTC, STATE)).toBe(ONE_BTC - 7_857_100n);
    expect(stxBalance(wallet8), "flash loan fee goes to governance").toBe(govStxBefore + fee);
    expect(stxBalance(wallet5), "the EOA caller spends nothing beyond its prefund transfer").toBe(
      wallet5StxBefore
    );
    // Net state STX: flash loan out and back cancel; liquidation adds repayTokens.
    expect(stxBalance(STATE)).toBe(stateStxBefore + repayTokens);

    expect(userCollateralOf(wallet1, SBTC)).toBe(ONE_BTC - 7_857_100n);
    expect(positionOf(wallet1)["debt-shares"].value).toBe(90_000_000_000n);

    const evs = actionPrints(res, "liquidate-collateral");
    expect(evs).toHaveLength(1);
    expect(evs[0]["liquidator"].value).toBe(FLASH_LIQUIDATOR);
    expect(evs[0]["bad-debt"].type).toBe("false");
  });

  it("flash-loan liquidation at STX $0.40 sizes the loan from the quoted repay-amount-tokens", () => {
    allowFlashCallback("mock-liquidator-with-flash-loan");
    deposit(1_000_000n * ONE_STX, wallet4);
    zeroIr(); // flash-loan fee will be paid to the temporary governance (wallet8)
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1); // $25,000 at $0.25
    setPrice(MARKET, 40_000_000n); // STX $0.40: debt $40,000; liquid LTV $32,500 -> unhealthy
    setPrice(SBTC, 50_000n * EIGHT_DECIMALS); // sBTC $50,000: CV $50,000 >= debt + $5,000 reward
    advance(5);

    const request = 2_500_000_000n;
    const data = liquidationData(wallet1, SBTC, request);
    expect(data.type).toBe("ok");
    const liq = unwrapToMap(data);
    expect(liq["repay-amount"].value).toBe(2_500_000_000n);
    const repayTokens = liq["repay-amount-tokens"].value as bigint;
    expect(repayTokens, "quote at $0.40 is 2.5x the par request").toBe(6_250_000_000n);

    const fee = 625_000n; // ceil(6_250_000_000 * 10_000 / 100_000_000)
    const prefund = repayTokens + fee; // 6_250_625_000 raw uSTX
    giveStx(FLASH_LIQUIDATOR, prefund, wallet5);
    expect(stxBalance(FLASH_LIQUIDATOR)).toBe(prefund);

    const stateStxBefore = stxBalance(STATE);
    const govStxBefore = stxBalance(wallet8);
    const wallet5StxBefore = stxBalance(wallet5);
    const res = simnet.callPublicFn(
      "mock-liquidator-with-flash-loan",
      "liquidate-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.principal(wallet1),
        Cl.uint(request),
        Cl.uint(repayTokens),
        Cl.uint(5_500_000n),
        Cl.contractPrincipal(deployer, "mock-liquidator-with-flash-loan"),
      ],
      wallet5
    );
    expect(res.result, "flash-loan-funded liquidation succeeds").toBeOk(Cl.bool(true));

    const flashEv = actionPrints(res, "flash-loan")[0];
    expect(
      flashEv["amount"].value,
      "flash loan is sized from repay-amount-tokens at $0.40"
    ).toBe(6_250_000_000n);
    expect(flashEv["amount"].value).not.toBe(request);
    expect(flashEv["amount"].value).not.toBe(10_000_000_000n);
    expect(flashEv["fee"].value, "fee is charged on repay-amount-tokens").toBe(625_000n);

    expect(stxBalance(FLASH_LIQUIDATOR), "pre-funded STX is fully consumed").toBe(0n);
    expect(tokenBalance(SBTC, FLASH_LIQUIDATOR), "the seized sBTC stays in the callback contract").toBe(
      5_500_000n
    );
    expect(tokenBalance(SBTC, STATE)).toBe(ONE_BTC - 5_500_000n);
    expect(stxBalance(wallet8), "flash loan fee goes to governance").toBe(govStxBefore + 625_000n);
    expect(stxBalance(wallet5), "the EOA caller spends nothing beyond its prefund transfer").toBe(
      wallet5StxBefore
    );
    expect(stxBalance(STATE)).toBe(stateStxBefore + 6_250_000_000n);

    expect(userCollateralOf(wallet1, SBTC)).toBe(94_500_000n);
    const pos = positionOf(wallet1);
    expect(pos["debt-shares"].value).toBe(93_750_000_000n);
    expect(pos["borrowed-amount"].value).toBe(93_750_000_000n);

    const evs = actionPrints(res, "liquidate-collateral");
    expect(evs).toHaveLength(1);
    expect(evs[0]["liquidator"].value).toBe(FLASH_LIQUIDATOR);
    expect(evs[0]["bad-debt"].type).toBe("false");
    expect(evs[0]["repaid-shares"].value).toBe(6_250_000_000n);
  });

  it("seizes a zero-quote dust collateral through the mock without a flash loan", () => {
    allowFlashCallback("mock-liquidator-with-flash-loan");
    registerEth(2_000n * EIGHT_DECIMALS); // $2,000 per ETH, 70/80/10, 8 decimals
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(1n, wallet1); // 1 sat of sBTC dust
    addCollateral(SBTC, 1n, wallet1);
    mint_token("mock-eth", Number(10n * EIGHT_DECIMALS), wallet1);
    addCollateral(ETH, 10n * EIGHT_DECIMALS, wallet1); // 10 ETH = $20,000; max LTV 70% = $14,000
    borrow(10_000n * ONE_STX, wallet1); // $2,500 at $0.25
    // Drop ETH to $100 and price the 1-sat sBTC dust so its 6-decimal value floors to zero.
    setPrice(ETH, 100n * EIGHT_DECIMALS);
    setPrice(SBTC, 100n);
    advance(5);

    const request = 2_500_000_000n;
    const data = liquidationData(wallet1, SBTC, request);
    expect(data.type).toBe("ok");
    const liq = unwrapToMap(data);
    expect(liq["repay-amount"].value, "zero-quote dust seizure").toBe(0n);
    expect(liq["repay-amount-tokens"].value).toBe(0n);
    expect(liq["collateral-to-give"].value).toBe(1n);

    const res = simnet.callPublicFn(
      "mock-liquidator-with-flash-loan",
      "liquidate-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.principal(wallet1),
        Cl.uint(request),
        Cl.uint(0n),
        Cl.uint(0n),
        Cl.contractPrincipal(deployer, "mock-liquidator-with-flash-loan"),
      ],
      wallet5
    );
    expect(res.result, "zero-quote dust seizure succeeds without a flash loan").toBeOk(
      Cl.bool(true)
    );
    expect(tokenBalance(SBTC, FLASH_LIQUIDATOR), "dust sBTC seized by the mock").toBe(1n);
    expect(tokenBalance(SBTC, STATE), "state sBTC dust removed").toBe(0n);
    expect(userCollateralOf(wallet1, SBTC), "dust collateral book entry zeroed").toBe(0n);
  });
});
