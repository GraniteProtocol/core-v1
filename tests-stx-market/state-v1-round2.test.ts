// Additional state-v1 defect reproductions (row b639dc59 / GRNT-3981).
// - LP withdraw above available-liquidity corrupts borrowable-balance and the next borrow aborts
// - withdraw after total bad-debt socialization (total-assets 0, shares > 0) aborts
// - a caller catching a failed repayment error does not commit the callee's state change
import { beforeEach, describe, expect, it } from "vitest";
import { Cl, ClarityType, ClarityVersion } from "@stacks/transactions";
import { build_price_update } from "../tests/pyth.ts";
import {
  EIGHT_DECIMALS,
  SBTC,
  SIX_DECIMALS,
  addCollateral,
  advance,
  baseSetup,
  borrow,
  borrowableBalance,
  deployer,
  deposit,
  freeLiquidity,
  liquidate,
  lpParams,
  mintSbtc,
  positionOf,
  repay,
  reserveBalance,
  tryBorrow,
  tryWithdraw,
  wallet1,
  wallet4,
  wallet5,
  wallet8,
} from "./helpers.ts";
import { set_price_without_scaling } from "../tests/pyth.ts";

const ONE_BTC = EIGHT_DECIMALS;
const ONE_STX = SIX_DECIMALS;

const setPrice = (token: string, fixed8: bigint): void => {
  void set_price_without_scaling(token, fixed8, deployer);
};

const zeroIr = (governor: string = wallet8): void => {
  const gov = simnet.callPublicFn("state-v1", "update-governance", [Cl.principal(governor)], deployer);
  expect(gov.result, "hand governance to the temporary IR governor").toBeOk(Cl.bool(true));
  const ir = simnet.callPublicFn(
    "linear-kinked-ir-v1",
    "update-ir-params",
    [Cl.uint(0), Cl.uint(0), Cl.uint(700_000_000_000), Cl.uint(0)],
    governor
  );
  expect(ir.result, "zero all interest-rate parameters").toBeOk(Cl.bool(true));
};

describe("sweep 2: reserve-dipping LP exit breaks borrowable-balance", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("withdraw skips available-liquidity, floors borrowable, then borrow panics", () => {
    deposit(100_000_000n, wallet4); // initialize already seeded 1,000 dead shares to NULL
    const reserve = simnet.callPublicFn("state-v1", "deposit-to-reserve", [Cl.uint(50_000_000n)], deployer);
    expect(reserve.result, "reserve funded").toBeOk(Cl.bool(true));
    zeroIr();

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(30_000_000n, wallet1); // cash 120,001,000; reserve 50,000,000; available 70,001,000
    expect(freeLiquidity() - reserveBalance(), "invariant holds before the exit").toBe(
      borrowableBalance()
    );

    const w = tryWithdraw(100_000_000n, wallet4);
    expect(w.result, "withdraw succeeds above available-liquidity").toBeOk(Cl.bool(true));
    expect(freeLiquidity(), "cash after the exit").toBe(20_001_000n);
    expect(reserveBalance(), "reserve untouched").toBe(50_000_000n);
    expect(borrowableBalance(), "borrowable floored to zero").toBe(0n);

    repay(30_000_000n, wallet1);
    expect(freeLiquidity(), "cash after repay").toBe(50_001_000n);
    expect(borrowableBalance(), "principal repay credited borrowable").toBe(30_000_000n);

    const wr = simnet.callPublicFn("state-v1", "withdraw-from-reserve", [Cl.uint(50_000_000n)], wallet8);
    expect(wr.result, "reserve withdrawn").toBeOk(Cl.bool(true));
    expect(freeLiquidity(), "cash after reserve withdrawal").toBe(1_000n);
    expect(reserveBalance()).toBe(0n);
    expect(borrowableBalance(), "borrowable now exceeds free cash").toBe(30_000_000n);

    expect(() => tryBorrow(1_001n, wallet1), "borrow 1,001 against 1,000 cash aborts").toThrow(
      /ArithmeticUnderflow/
    );
  });
});

describe("sweep 2: TA=0 / TS>0 after total bad-debt socialization", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("withdraw(1) burns a share then panics on the total-assets subtraction", () => {
    deposit(100_000_000n, wallet4);
    zeroIr();

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_001_000n, wallet1);
    expect(borrowableBalance()).toBe(0n);

    setPrice(SBTC, 1n);
    advance(5);
    liquidate(SBTC, wallet1, 1n, 0n, wallet5);

    const lp = lpParams();
    expect(lp.totalAssets, "total assets wiped").toBe(0n);
    expect(lp.totalShares, "shares survive").toBeGreaterThan(0n);

    expect(() => tryWithdraw(1n, wallet4), "withdraw(1) aborts").toThrow(/ArithmeticUnderflow/);

    const r = simnet.callPublicFn(
      "liquidity-provider-v1",
      "redeem",
      [Cl.uint(1n), Cl.principal(wallet4)],
      wallet4
    );
    expect(r.result, "redeem(1) fails on the null transfer u101").toBeErr(Cl.uint(101));
  });
});

describe("sweep 2: caught Clarity error does not commit callee state", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("a wrapper catching borrower-v1.repay's failed transfer leaves the debt unchanged", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(30_000_000n, wallet1);

    const source = `(define-public (repay-catch (amount uint) (user principal))
  (match (contract-call? .borrower-v1 repay amount (some user))
    ok-v (ok false)
    err-v (ok true)))`;
    const dep = simnet.deployContract(
      "repay-catcher",
      source,
      { clarityVersion: ClarityVersion.Clarity3 },
      deployer
    );
    expect(dep.result, "catcher deploys").not.toBe(ClarityType.ResponseErr);

    const before = positionOf(wallet1);
    const res = simnet.callPublicFn(
      "repay-catcher",
      "repay-catch",
      [Cl.uint(30_000_000n), Cl.principal(wallet1)],
      deployer
    );
    expect(res.result, "catcher saw the repayment error and returned ok").toBeOk(Cl.bool(true));

    const after = positionOf(wallet1);
    expect(after["debt-shares"].value, "debt shares unchanged").toBe(before["debt-shares"].value);
    expect(after["borrowed-amount"].value, "borrowed amount unchanged").toBe(
      before["borrowed-amount"].value
    );
  });
});
