import { describe, expect, it } from "vitest";
import { Cl, ClarityType, ClarityVersion } from "@stacks/transactions";
import { readFileSync } from "node:fs";
import { deployer, wallet1 } from "./helpers.ts";

const traitSource = readFileSync("contracts/traits/trait-sip-010.clar", "utf8");
const facadeSource = readFileSync("contracts/stx-sip010.clar", "utf8");

describe("STX market token: fresh-deployer reference and publish-order checks", () => {
  it("a contract under a fresh deployer can read a facade published at another principal at publish time", () => {
    // Publish trait + facade under wallet1 as the fresh deployer.
    const trait = simnet.deployContract(
      "trait-sip-010",
      traitSource,
      { clarityVersion: ClarityVersion.Clarity3 },
      wallet1
    );
    expect(trait.result.type, "trait deploys under wallet1").not.toBe(ClarityType.ResponseErr);
    const facade = simnet.deployContract(
      "stx-sip010",
      facadeSource,
      { clarityVersion: ClarityVersion.Clarity3 },
      wallet1
    );
    expect(facade.result.type, "facade deploys under wallet1").not.toBe(ClarityType.ResponseErr);

    const crossDeployer = `(define-constant DECIMALS (unwrap-panic (contract-call? '${wallet1}.stx-sip010 get-decimals)))
(define-read-only (decimals) DECIMALS)
`;
    const probe = simnet.deployContract(
      "cross-deployer-probe",
      crossDeployer,
      { clarityVersion: ClarityVersion.Clarity3 },
      deployer
    );
    expect(probe.result.type, "cross-deployer define-constant deploys").not.toBe(
      ClarityType.ResponseErr
    );
    const read = simnet.callReadOnlyFn("cross-deployer-probe", "decimals", [], deployer);
    expect(read.result).toStrictEqual(Cl.uint(6));
  });

  it("a contract that reads an unpublished facade in a define-constant fails to publish", () => {
    const missing = `(define-constant DECIMALS (unwrap-panic (contract-call? '${wallet1}.not-yet-published get-decimals)))
(define-read-only (decimals) DECIMALS)
`;
    expect(
      () =>
        simnet.deployContract(
          "missing-dependency-probe",
          missing,
          { clarityVersion: ClarityVersion.Clarity3 },
          deployer
        ),
      "define-constant calling an unpublished contract must fail"
    ).toThrow(/unresolved contract/);
  });

  it("a contract can compare a principal argument against the relative market-token contract literal", () => {
    const source = `(define-read-only (is-market-token (token principal))
  (is-eq token .stx-sip010)
)`;
    const probe = simnet.deployContract(
      "market-token-equality-probe",
      source,
      { clarityVersion: ClarityVersion.Clarity3 },
      deployer
    );
    expect(probe.result.type, "equality probe deploys").not.toBe(ClarityType.ResponseErr);
    const market = simnet.callReadOnlyFn(
      "market-token-equality-probe",
      "is-market-token",
      [Cl.contractPrincipal(deployer, "stx-sip010")],
      deployer
    );
    expect(market.result).toStrictEqual(Cl.bool(true));
    const other = simnet.callReadOnlyFn(
      "market-token-equality-probe",
      "is-market-token",
      [Cl.contractPrincipal(deployer, "mock-btc")],
      deployer
    );
    expect(other.result).toStrictEqual(Cl.bool(false));
  });

  it("a public function can read state-v1 market-token and trait collateral balances with contract-principal literals", () => {
    const source = `(use-trait token-trait .trait-sip-010.sip-010-trait)
(define-public (state-market-balance)
  (ok (unwrap-panic (contract-call? .stx-sip010 get-balance .state-v1))))
(define-public (state-collateral-balance (collateral <token-trait>))
  (ok (unwrap-panic (contract-call? collateral get-balance .state-v1))))
(define-public (state-native-balance)
  (ok (stx-get-balance .state-v1)))
`;
    const probe = simnet.deployContract(
      "balance-probe",
      source,
      { clarityVersion: ClarityVersion.Clarity3 },
      deployer
    );
    expect(probe.result.type, "balance probe deploys").not.toBe(ClarityType.ResponseErr);
    expect(
      simnet.callPublicFn("balance-probe", "state-market-balance", [], deployer).result
    ).toBeOk(Cl.uint(0));
    expect(
      simnet.callPublicFn(
        "balance-probe",
        "state-collateral-balance",
        [Cl.contractPrincipal(deployer, "mock-btc")],
        deployer
      ).result
    ).toBeOk(Cl.uint(0));
    expect(
      simnet.callPublicFn("balance-probe", "state-native-balance", [], deployer).result
    ).toBeOk(Cl.uint(0));
  });
});
