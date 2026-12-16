import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  MARKET,
  MARKET_PRICE,
  SBTC,
  SBTC_PRICE,
  SIX_DECIMALS,
  STATE,
  addCollateral,
  advance,
  baseSetup,
  borrow,
  deposit,
  deployer,
  freeLiquidity,
  healthValue,
  lpParams,
  mintSbtc,
  setCollateralSettings,
  setCaps,
  setFixedPrice,
  stxBalance,
  tryBorrow,
  tryLiquidate,
  wallet1,
  wallet4,
  wallet5,
} from "./helpers.ts";
import {
  build_price_update,
  init_pyth,
  set_pyth_time_delta,
} from "../tests/pyth.ts";
import {
  initialize_ir,
  initialize_staking_reward,
  set_allowed_contracts,
  set_asset_cap,
  update_supported_collateral,
} from "../tests/utils.ts";

const registerCollateralAndPrice = (marketFeed: boolean): void => {
  init_pyth(deployer);
  set_pyth_time_delta(7200, deployer);
  set_allowed_contracts(deployer);
  set_asset_cap(deployer, 10_000_000_000_000n);
  initialize_ir(deployer);
  initialize_staking_reward(deployer);
  update_supported_collateral(SBTC, 50_000_000, 65_000_000, 10_000_000, 8, deployer);
  setFixedPrice(SBTC, SBTC_PRICE);
  if (marketFeed) setFixedPrice(MARKET, MARKET_PRICE);
  const init = simnet.callPublicFn("liquidity-provider-v1", "initialize", [], deployer);
  expect(init.result).toBeOk(Cl.bool(true));
};

describe("STX market token feed registration", () => {
  it("rejects a borrow when the market token's own price feed is unregistered (u80001)", () => {
    registerCollateralAndPrice(false);
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(100_000_000n, wallet1);
    addCollateral(SBTC, 100_000_000n, wallet1);

    const res = tryBorrow(1_000n * SIX_DECIMALS, wallet1);
    expect(res.result, "unregistered market-token feed fails u80001").toBeErr(Cl.uint(80001));
  });
});

describe("STX market token specifics", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("rejects a borrow whose Lazer payload omits the market token's feed (u80008)", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(100_000_000n, wallet1);
    addCollateral(SBTC, 100_000_000n, wallet1);

    // Clear the registry and register only sBTC, so the signed payload carries no STX feed while
    // the adapter map still maps stx-sip010 -> feed 45.
    init_pyth(deployer);
    set_pyth_time_delta(7200, deployer);
    setFixedPrice(SBTC, SBTC_PRICE);
    expect(build_price_update().length).toBeGreaterThan(0);

    const missing = simnet.callPublicFn(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(1_000n * SIX_DECIMALS), Cl.none()],
      wallet1
    );
    expect(missing.result, "payload missing feed 45 fails u80008").toBeErr(Cl.uint(80008));

    setFixedPrice(MARKET, MARKET_PRICE);
    borrow(1_000n * SIX_DECIMALS, wallet1);
  });

  it("STX appreciation alone can make a healthy position liquidatable", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(100_000_000n, wallet1);
    addCollateral(SBTC, 100_000_000n, wallet1); // 1 BTC = $60,000
    // Borrow 100,000 STX at $0.25 = $25,000 debt. Liquidation LTV 65% of $60,000 = $39,000.
    borrow(100_000n * SIX_DECIMALS, wallet1);
    advance(6);
    expect(healthValue(wallet1), "healthy at STX $0.25").toBeGreaterThan(100_000_000n);

    // sBTC price unchanged ($60,000); STX rises to $0.40 -> debt $40,000 > $39,000 liquid-LTV.
    setFixedPrice(MARKET, 40_000_000n);
    const after = healthValue(wallet1);
    expect(after, "STX appreciation pushes health below 1.0").toBeLessThan(100_000_000n);

    deposit(1_000_000n * SIX_DECIMALS, wallet5);
    const liq = tryLiquidate(SBTC, wallet1, 5_000n * SIX_DECIMALS, 0n, wallet5);
    expect(liq.result, "liquidation succeeds after STX appreciation").toBeOk(Cl.bool(true));
  });

  it("does not stop STX being registered as collateral: the conflation is off-chain policy only", () => {
    deposit(1_000n * SIX_DECIMALS, wallet4); // 1,000 STX of LP liquidity
    const assetsBefore = lpParams().totalAssets;
    const freeBefore = freeLiquidity();
    // Governance registers the market token itself as a collateral: the contract accepts it.
    setCollateralSettings(MARKET, 50_000_000, 65_000_000, 10_000_000, 6);
    const posted = 100n * SIX_DECIMALS;
    addCollateral(MARKET, posted, wallet1);
    expect(freeLiquidity(), "posted collateral is counted as free liquidity").toBe(
      freeBefore + posted
    );
    expect(lpParams().totalAssets, "total-assets did not move").toBe(assetsBefore);
    expect(stxBalance(STATE), "state-v1 pools liquidity and collateral in one balance").toBe(
      freeBefore + posted
    );
    // The collateral withdrawal cap for STX reads the whole state-v1 STX balance, not just the
    // posted collateral: 20% of (liquidity + collateral).
    setCaps({ collateral: { [MARKET]: 20_000_000 } });
    const res = simnet.callReadOnlyFn(
      "utility",
      "get-collateral-withdrawal-caps",
      [
        Cl.contractPrincipal(deployer, MARKET),
        Cl.uint(stxBalance(STATE)),
        Cl.uint(0),
      ],
      deployer
    );
    expect((res.result as any).type, "utility returns a response ok").toBe("ok");
    const maxBucket = (res.result as any).value.value["max-bucket"].value as bigint;
    const expected = (stxBalance(STATE) * 20_000_000n) / 100_000_000n;
    expect(maxBucket, "collateral cap ceiling uses the whole pool balance").toBe(expected);
    expect(maxBucket, "which exceeds 20% of the posted collateral alone").toBeGreaterThan(
      (posted * 20_000_000n) / 100_000_000n
    );
  });

  it("LP and staked LP token metadata keep the USDC prefix in an STX market (cosmetic)", () => {
    expect(
      simnet.callReadOnlyFn("state-v1", "get-symbol", [], deployer).result
    ).toBeOk(Cl.stringAscii("gusdc-GLP"));
    expect(
      simnet.callReadOnlyFn("state-v1", "get-name", [], deployer).result
    ).toBeOk(Cl.stringAscii("gusdc - Granite LP Token"));
    expect(
      simnet.callReadOnlyFn("staking-v1", "get-symbol", [], deployer).result
    ).toBeOk(Cl.stringAscii("gusdc-GSLP"));
    expect(
      simnet.callReadOnlyFn("staking-v1", "get-name", [], deployer).result
    ).toBeOk(Cl.stringAscii("gusdc - Granite Staked LP Token"));
  });
});
