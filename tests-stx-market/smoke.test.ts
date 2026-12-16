import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  MARKET,
  SBTC,
  SIX_DECIMALS,
  STATE,
  addCollateral,
  baseSetup,
  borrow,
  deposit,
  debtParams,
  deployer,
  lpParams,
  mintSbtc,
  readOkUint,
  stxBalance,
  wallet1,
  wallet4,
} from "./helpers.ts";

describe("STX as market token: smoke setup", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("derives MARKET-TOKEN-DECIMALS from the stx-sip010 facade (u6)", () => {
    expect(readOkUint("constants-v1", "get-market-token-decimals")).toBe(6n);
    expect(readOkUint("constants-v2", "get-market-token-decimals")).toBe(6n);
    expect(
      simnet.callReadOnlyFn("state-v1", "get-decimals", [], deployer).result,
      "state-v1's LP token decimals follow the market token"
    ).toBeOk(Cl.uint(6));
  });

  it("moves native STX for LP deposit, borrow and collateralized debt", () => {
    const lp = wallet4;
    const borrower = wallet1;
    const lpBefore = stxBalance(lp);
    deposit(1_000_000n * SIX_DECIMALS, lp); // 1,000,000 STX
    expect(stxBalance(lp), "LP native STX drops by the deposit").toBe(lpBefore - 1_000_000n * SIX_DECIMALS);
    expect(lpParams().totalAssets, "total assets count raw STX units").toBe(1_000_000n * SIX_DECIMALS + 1000n);

    mintSbtc(100_000_000n, borrower); // 1 BTC
    addCollateral(SBTC, 100_000_000n, borrower);
    expect(stxBalance(STATE), "state-v1 holds the pool's STX").toBe(1_000_000n * SIX_DECIMALS + 1000n);

    const beforeBorrow = stxBalance(borrower);
    const amount = 100_000n * SIX_DECIMALS; // 100,000 STX = $25,000 at $0.25
    borrow(amount, borrower);
    expect(stxBalance(borrower), "borrow pays the market token, which is native STX").toBe(beforeBorrow + amount);
    expect(debtParams().openInterest, "debt is recorded in STX units").toBe(amount);
  });
});
