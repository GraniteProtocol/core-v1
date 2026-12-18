import { describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  EIGHT_DECIMALS,
  MARKET,
  MARKET_PRICE,
  SBTC,
  SBTC_PRICE,
  SIX_DECIMALS,
  addCollateral,
  advance,
  baseSetup,
  baseSetupWithoutMarketFeed,
  borrow,
  deposit,
  deployer,
  mintSbtc,
  setFixedPrice,
  tryBatchLiquidate,
  tryBorrow,
  tryLiquidate,
  tryRemoveCollateral,
  userCollateralOf,
  wallet1,
  wallet4,
  wallet5,
} from "./helpers.ts";
import {
  get_token_feed_id,
  init_pyth,
  set_pyth_time_delta,
  set_price_without_scaling,
} from "../tests/pyth.ts";

const ONE_BTC = EIGHT_DECIMALS;

const setPrice = (token: string, fixed8: bigint): void => {
  void set_price_without_scaling(token, fixed8, deployer);
};

const clearRegistryAndPriceOnly = (token: string, fixed8: bigint): void => {
  init_pyth(deployer);
  set_pyth_time_delta(7200, deployer);
  setFixedPrice(token, fixed8);
};

const unhealthySbtcPosition = (): void => {
  baseSetup();
  deposit(1_000_000n * SIX_DECIMALS, wallet4);
  mintSbtc(ONE_BTC, wallet1);
  addCollateral(SBTC, ONE_BTC, wallet1);
  borrow(100_000n * SIX_DECIMALS, wallet1);
  setPrice(SBTC, 35_000n * EIGHT_DECIMALS);
  advance(5);
};

describe("F3 oracle wiring", () => {
  it("maps stx-sip010 to feed 45 and mock-btc to feed 1", () => {
    expect(get_token_feed_id("stx-sip010")).toBe(45);
    expect(get_token_feed_id("mock-btc")).toBe(1);
  });

  it("rejects a borrow with u80001 when the market token's feed is unregistered", () => {
    baseSetupWithoutMarketFeed();
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(100_000_000n, wallet1);
    addCollateral(SBTC, 100_000_000n, wallet1);

    const res = tryBorrow(1_000n * SIX_DECIMALS, wallet1);
    expect(res.result, "unregistered market-token feed fails u80001").toBeErr(Cl.uint(80001));
  });

  it("rejects a borrow with u80008 when the payload omits feed 45", () => {
    baseSetup();
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(100_000_000n, wallet1);
    addCollateral(SBTC, 100_000_000n, wallet1);

    clearRegistryAndPriceOnly(SBTC, SBTC_PRICE);

    const res = tryBorrow(1_000n * SIX_DECIMALS, wallet1);
    expect(res.result, "payload missing feed 45 fails u80008").toBeErr(Cl.uint(80008));
  });

  it("rejects remove-collateral with u80008 when the payload omits feed 45", () => {
    baseSetup();
    deposit(100_000n * SIX_DECIMALS, wallet4);
    mintSbtc(100_000_000n, wallet1);
    addCollateral(SBTC, 100_000_000n, wallet1);
    const before = userCollateralOf(wallet1, SBTC);

    clearRegistryAndPriceOnly(SBTC, SBTC_PRICE);

    const res = tryRemoveCollateral(SBTC, 1_000_000n, wallet1);
    expect(res.result, "payload missing feed 45 fails u80008").toBeErr(Cl.uint(80008));
    expect(userCollateralOf(wallet1, SBTC), "collateral is unchanged").toBe(before);
  });

  it("rejects liquidate-collateral with u80008 when the payload omits feed 45, then succeeds with the full payload", () => {
    unhealthySbtcPosition();

    clearRegistryAndPriceOnly(SBTC, 35_000n * EIGHT_DECIMALS);

    const missing = tryLiquidate(SBTC, wallet1, 2_500_000_000n, 0n, wallet5);
    expect(missing.result, "payload missing feed 45 fails u80008").toBeErr(Cl.uint(80008));

    setFixedPrice(MARKET, MARKET_PRICE);
    const ok = tryLiquidate(SBTC, wallet1, 2_500_000_000n, 0n, wallet5);
    expect(ok.result, "full payload (feed 45 and feed 1) liquidation succeeds").toBeOk(
      Cl.bool(true)
    );
  });

  it("rejects batch-liquidate with u80008 when the payload omits feed 45", () => {
    unhealthySbtcPosition();

    clearRegistryAndPriceOnly(SBTC, 35_000n * EIGHT_DECIMALS);

    const res = tryBatchLiquidate(
      SBTC,
      [{ user: wallet1, repay: 2_500_000_000n, minCollateral: 0n }],
      wallet5
    );
    expect(res.result, "payload missing feed 45 fails u80008").toBeErr(Cl.uint(80008));
  });

  it("rejects liquidate-collateral with u80008 when the payload omits the sBTC feed", () => {
    unhealthySbtcPosition();

    clearRegistryAndPriceOnly(MARKET, MARKET_PRICE);

    const res = tryLiquidate(SBTC, wallet1, 2_500_000_000n, 0n, wallet5);
    expect(res.result, "payload missing collateral feed fails u80008").toBeErr(Cl.uint(80008));
  });

  it("rejects batch-liquidate with u80008 when the payload omits the sBTC feed", () => {
    unhealthySbtcPosition();

    clearRegistryAndPriceOnly(MARKET, MARKET_PRICE);

    const res = tryBatchLiquidate(
      SBTC,
      [{ user: wallet1, repay: 2_500_000_000n, minCollateral: 0n }],
      wallet5
    );
    expect(res.result, "batch payload missing collateral feed fails u80008").toBeErr(
      Cl.uint(80008)
    );
  });
});
