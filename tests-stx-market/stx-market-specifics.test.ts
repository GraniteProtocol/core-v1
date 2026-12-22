import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  MARKET,
  SBTC,
  SIX_DECIMALS,
  addCollateral,
  advance,
  baseSetup,
  borrow,
  deposit,
  deployer,
  healthValue,
  mintSbtc,
  setFixedPrice,
  tryLiquidate,
  wallet1,
  wallet4,
  wallet5,
} from "./helpers.ts";

describe("STX market token specifics", () => {
  beforeEach(() => {
    baseSetup();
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
