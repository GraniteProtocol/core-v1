// The borrow LTV check must use the post-borrow share-rounded debt, not principal + amount.
import { beforeEach, describe, expect, it } from "vitest";
import { Cl, ClarityType, ClarityVersion } from "@stacks/transactions";
import {
  MARKET,
  SBTC,
  addCollateral,
  baseSetup,
  deposit,
  deployer,
  mintSbtc,
  tryBorrow,
  wallet1,
  wallet4,
  wallet8,
} from "./helpers.ts";
import { set_price_without_scaling } from "../tests/pyth.ts";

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

describe("borrow LTV uses post-borrow share-rounded debt", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("rejects a borrow whose share minting pushes actual debt one unit over max LTV", () => {
    const seeder = `(define-public (seed (user principal) (collateral principal) (shares uint) (amount uint) (total-borrowed uint))
  (contract-call? .state-v1 update-borrow-state {
    user: user,
    user-debt-shares: u0,
    user-collaterals: (list collateral),
    user-borrowed-amount: u0,
    shares: shares,
    amount: amount,
    total-borrowed-amount: total-borrowed
  })
)`;
    const deployed = simnet.deployContract(
      "debt-params-seeder",
      seeder,
      { clarityVersion: ClarityVersion.Clarity3 },
      deployer
    );
    expect(deployed.result.type, "helper deploys").not.toBe(ClarityType.ResponseErr);
    const allowed = simnet.callPublicFn(
      "state-v1",
      "set-allowed-contract",
      [Cl.contractPrincipal(deployer, "debt-params-seeder")],
      deployer
    );
    expect(allowed.result, "helper allowed").toBeOk(Cl.bool(true));
    zeroIr();
    deposit(1_000n, wallet4); // fund the seeder's 3-unit payout

    // Collateral: 1 raw sBTC at $200 -> value 2 units; 50% max LTV -> capacity 1 unit.
    // Market price $0.40: old check values 2 raw STX at ceil(0.8) = 1, which fits;
    // post-share rounding gives 3 raw debt, valued ceil(1.2) = 2, which exceeds capacity.
    set_price_without_scaling(MARKET, 40_000_000n, deployer);
    set_price_without_scaling(SBTC, 20_000_000_000n, deployer);
    mintSbtc(1n, wallet1);
    addCollateral(SBTC, 1n, wallet1);

    // Seed market debt params open-interest 3, total-debt-shares 2 (share price 1.5).
    const seeded = simnet.callPublicFn(
      "debt-params-seeder",
      "seed",
      [Cl.principal(wallet1), Cl.contractPrincipal(deployer, SBTC), Cl.uint(2), Cl.uint(3), Cl.uint(3)],
      deployer
    );
    expect(seeded.result, "debt params seeded").toBeOk(Cl.bool(true));

    // amount 2 mints ceil(2 * 2 / 3) = 2 shares; post state OI 5, shares 4, user shares 2
    // -> actual debt ceil(5 * 2 / 4) = 3, one unit over the capacity of 1.
    const res = tryBorrow(2n, wallet1);
    expect(res.result, "borrow rejected on post-rounding debt (u20002)").toBeErr(Cl.uint(20002));
  });
});
