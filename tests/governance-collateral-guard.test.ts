// The market-token-as-collateral guard runs after the proposal authorization checks, and
// governance-test mirrors governance-v1 so the devnet profile exercises the same guard.
import { describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";

const accounts = simnet.getAccounts();
const deployer = accounts.get("deployer")!;
const gov = accounts.get("wallet_1")!;
const guardian = accounts.get("wallet_2")!;
const outsider = accounts.get("wallet_3")!;

const collateralArgs = (): any[] => [
  Cl.contractPrincipal(deployer, "mock-usdc"),
  Cl.uint(50_000_000),
  Cl.uint(65_000_000),
  Cl.uint(10_000_000),
  Cl.uint(10),
];

const initGovernance = (contract: string): void => {
  const guardians = [
    Cl.some(Cl.principal(guardian)),
    Cl.none(),
    Cl.none(),
    Cl.none(),
    Cl.none(),
  ];
  const res = simnet.callPublicFn(contract, "initialize-governance", [Cl.list(guardians)], deployer);
  expect(res.result, `${contract} initialized`).toBeOk(Cl.bool(true));
};

const initMeta = (): void => {
  const members = [Cl.some(Cl.principal(gov)), Cl.none(), Cl.none(), Cl.none(), Cl.none()];
  const res = simnet.callPublicFn(
    "meta-governance-v1",
    "initialize-governance",
    [Cl.list(members)],
    deployer
  );
  expect(res.result, "meta governance initialized").toBeOk(Cl.bool(true));
};

describe("governance collateral guard precedence and mirror", () => {
  it("pre-init market-token proposals return not-initialized (u40006) on both governance contracts", () => {
    initMeta();
    for (const contract of ["governance-v1", "governance-test"]) {
      const res = simnet.callPublicFn(
        contract,
        "initiate-proposal-to-update-collateral-settings",
        collateralArgs(),
        gov
      );
      expect(res.result, `${contract} pre-init precedence`).toBeErr(Cl.uint(40006));
    }
  });

  it("initialized governance checks membership before the market-token guard, in both copies", () => {
    initMeta();
    initGovernance("governance-v1");
    initGovernance("governance-test");
    for (const contract of ["governance-v1", "governance-test"]) {
      const outsiderRes = simnet.callPublicFn(
        contract,
        "initiate-proposal-to-update-collateral-settings",
        collateralArgs(),
        outsider
      );
      expect(outsiderRes.result, `${contract} non-member rejected by membership first`).toBeErr(
        Cl.uint(50000)
      );
    }
    for (const contract of ["governance-v1", "governance-test"]) {
      const memberRes = simnet.callPublicFn(
        contract,
        "initiate-proposal-to-update-collateral-settings",
        collateralArgs(),
        gov
      );
      expect(memberRes.result, `${contract} member market-token proposal rejected`).toBeErr(
        Cl.uint(40021)
      );
    }
  });
});
