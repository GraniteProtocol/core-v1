// The liquidation split must assign a remainder that no single bucket can hold, matching repay.
import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  EIGHT_DECIMALS,
  MARKET,
  SBTC,
  SIX_DECIMALS,
  addCollateral,
  baseSetup,
  borrow,
  deployer,
  deposit,
  initStaking,
  liquidate,
  mintSbtc,
  stake,
  wallet1,
  wallet4,
  wallet5,
  wallet8,
} from "./helpers.ts";
import { set_price_without_scaling } from "../tests/pyth.ts";

const ONE_STX = SIX_DECIMALS;
const ONE_BTC = EIGHT_DECIMALS;

describe("liquidator interest-split remainder distribution", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("assigns a remainder no single bucket can hold across LP and staked rooms", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    initStaking();
    stake(1_000_000_000n, wallet4);
    const rp = simnet.callPublicFn(
      "state-v1",
      "set-protocol-reserve-percentage",
      [Cl.uint(25_000_000)],
      deployer
    );
    expect(rp.result, "25% protocol reserve").toBeOk(Cl.bool(true));
    const gov = simnet.callPublicFn(
      "state-v1",
      "update-governance",
      [Cl.principal(wallet8)],
      deployer
    );
    expect(gov.result).toBeOk(Cl.bool(true));
    const ir = simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      [Cl.uint(0), Cl.uint(0), Cl.uint(999_999_999_999), Cl.uint(21_024_000)],
      wallet8
    );
    expect(ir.result, "tiny in-bound IR params").toBeOk(Cl.bool(true));
    const reward = simnet.callPublicFn(
      "staking-reward-v1",
      "update-reward-params",
      [Cl.int(1), Cl.int(0), Cl.uint(99_999_999), Cl.uint(50_000_000)],
      wallet8
    );
    expect(reward.result, "50% staker reward").toBeOk(Cl.bool(true));

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1); // open interest 1e11, one borrower
    // Clear the 6-block liquidation gap with non-accruing transactions: 5 calls plus the
    // liquidation block make 60s elapsed, giving rt 40 and 4 interest units on 1e11.
    for (let i = 0; i < 5; i++) {
      simnet.callPublicFn(
        "mock-usdc",
        "mint",
        [Cl.uint(0), Cl.principal(wallet5)],
        deployer
      );
    }

    // Price the market token at $1 and the collateral at $120,000: unhealthy but solvent,
    // with a requested repay whose interest part is exactly 3 of the 4 accrued units.
    void set_price_without_scaling(MARKET, 100_000_000n, deployer);
    void set_price_without_scaling(SBTC, 120_000n * ONE_BTC, deployer);
    liquidate(SBTC, wallet1, 75_000_000_003n, 0n, wallet5);

    const oi = (simnet.callReadOnlyFn("state-v1", "get-open-interest", [], deployer)
      .result as any).value;
    const lp = oi["lp-open-interest"].value as bigint;
    const staked = oi["staked-open-interest"].value as bigint;
    const protocol = oi["protocol-open-interest"].value as bigint;
    expect(lp, "lp bucket fell by principal + 2").toBe(25_000_000_000n);
    expect(staked, "staked bucket took its room of 1").toBe(0n);
    expect(protocol, "protocol bucket took no remainder").toBe(1n);
    const interestLeft = lp + staked + protocol - 25_000_000_000n;
    expect(interestLeft, "4 accrued and 3 paid leaves 1 unit").toBe(1n);
  });
});
