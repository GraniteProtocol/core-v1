// The mock liquidator's zero-quote branch must seize as the mock contract, so a liquidation
// whose computed repay is positive can be paid from the contract's own market-token balance.
import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import { build_price_update, set_price_without_scaling } from "../tests/pyth.ts";
import {
  EIGHT_DECIMALS,
  MARKET,
  SBTC,
  addCollateral,
  advance,
  baseSetup,
  borrow,
  deployer,
  deposit,
  mintSbtc,
  positionOf,
  wallet1,
  wallet4,
  wallet5,
} from "./helpers.ts";

const ONE_BTC = EIGHT_DECIMALS;

describe("mock liquidator zero-quote branch identity", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("pays a positive computed repay from the mock contract's own token balance", () => {
    deposit(100_000_000n, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(30_000_000n, wallet1);

    // Unhealthy but solvent: collateral value $9 against $7.50 debt plus 10% reward $0.75.
    set_price_without_scaling(SBTC, 900_000_000n, deployer);
    advance(5);

    const mock = "mock-liquidator-with-flash-loan";
    const fund = simnet.callPublicFn(
      MARKET,
      "transfer",
      [Cl.uint(50_000_000n), Cl.principal(wallet4), Cl.contractPrincipal(deployer, mock), Cl.none()],
      wallet4
    );
    expect(fund.result, "mock funded with market tokens").toBeOk(Cl.bool(true));

    const beforeMock = (
      simnet.callReadOnlyFn(
        MARKET,
        "get-balance",
        [Cl.contractPrincipal(deployer, mock)],
        deployer
      ).result as any
    ).value.value as bigint;
    const beforeShares = positionOf(wallet1)["debt-shares"].value as bigint;

    const res = simnet.callPublicFn(
      mock,
      "liquidate-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.principal(wallet1),
        Cl.uint(30_000_000n),
        Cl.uint(0),
        Cl.uint(0),
        Cl.contractPrincipal(deployer, "mock-flash-loan-callback"),
      ],
      wallet5
    );
    expect(res.result, "zero-quote branch seizes as the mock contract").toBeOk(Cl.bool(true));
    const event = res.events
      .map((e: any) => e.data?.value?.value)
      .find((v: any) => v?.["action"]?.value === "liquidate-collateral");
    expect(event, "liquidation print emitted").toBeDefined();
    expect(event["repaid-amount"].value as bigint, "computed repay is positive").toBeGreaterThan(0n);
    expect(
      event["liquidated-collateral-amount"].value as bigint,
      "collateral was seized"
    ).toBeGreaterThan(0n);
    const afterMock = (
      simnet.callReadOnlyFn(
        MARKET,
        "get-balance",
        [Cl.contractPrincipal(deployer, mock)],
        deployer
      ).result as any
    ).value.value as bigint;
    expect(afterMock, "repay came from the mock's own balance").toBeLessThan(beforeMock);
    expect(
      positionOf(wallet1)["debt-shares"].value as bigint,
      "borrower debt shares were reduced"
    ).toBeLessThan(beforeShares);
  });
});
