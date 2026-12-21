// withdraw and redeem must size the LP withdrawal cap from the same post-accrual total-assets.
import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  EIGHT_DECIMALS,
  SBTC,
  addCollateral,
  baseSetup,
  borrow,
  deposit,
  deployer,
  mintSbtc,
  setCaps,
  tryWithdraw,
  wallet1,
  wallet4,
  wallet8,
} from "./helpers.ts";

const lpCapBucket = (): bigint =>
  (simnet.callReadOnlyFn("withdrawal-caps-v1", "get-lp-bucket", [], deployer).result as any)
    .value as bigint;

const ONE_BTC = EIGHT_DECIMALS;

const setupAccrualBoundary = (): void => {
  baseSetup();
  setCaps({ lp: 50_000_000, refill: 36000, decay: 1 });
  const gov = simnet.callPublicFn(
    "state-v1",
    "update-governance",
    [Cl.principal(wallet8)],
    deployer
  );
  expect(gov.result, "hand governance to the temporary governor").toBeOk(Cl.bool(true));
  // base-ir 64e9 over one 10s block gives rt 20,294 and 2 units of interest on 50 STX
  // open interest: total-assets rises from 100,001,000 to 100,001,002, so the 50% LP
  // cap moves from 50,000,500 to 50,000,501.
  const ir = simnet.callPublicFn(
    "linear-kinked-ir-v1",
    "update-ir-params",
    [Cl.uint(0), Cl.uint(0), Cl.uint(999_999_999_999), Cl.uint(64_000_000_000)],
    wallet8
  );
  expect(ir.result, "tiny in-bound IR params").toBeOk(Cl.bool(true));
  deposit(100_000_000n, wallet4);
  mintSbtc(ONE_BTC, wallet1);
  addCollateral(SBTC, ONE_BTC, wallet1);
  borrow(50_000_000n, wallet1);
};

describe("LP withdraw accrues before the cap check", () => {
  beforeEach(() => {
    setupAccrualBoundary();
  });

  it("withdraw succeeds at the post-accrual cap boundary just above the stored cap", () => {
    const res = tryWithdraw(50_000_501n, wallet4);
    expect(res.result, "withdraw at the post-accrual cap succeeds").toBeOk(Cl.bool(true));
  });

  it("rejects one unit above the post-accrual cap", () => {
    const before = lpCapBucket();
    const res = tryWithdraw(50_000_502n, wallet4);
    expect(res.result, "withdraw above the post-accrual cap is rejected").toBeErr(Cl.uint(120002));
    expect(lpCapBucket(), "bucket unchanged after the rejected withdraw").toBe(before);
  });

  it("redeem succeeds at the same post-accrual boundary", () => {
    const res = simnet.callPublicFn(
      "liquidity-provider-v1",
      "redeem",
      [Cl.uint(50_000_500n), Cl.principal(wallet4)],
      wallet4
    );
    expect(res.result, "redeem at the post-accrual cap succeeds").toBeOk(Cl.bool(true));
  });
});
