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
});
