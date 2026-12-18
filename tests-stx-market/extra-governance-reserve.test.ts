import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  SBTC,
  SIX_DECIMALS,
  STATE,
  baseSetup,
  deployer,
  reserveBalance,
  stxBalance,
  wallet1,
  wallet2,
  wallet3,
  wallet4,
} from "./helpers.ts";
import { initialize_governance, state_set_governance_contract } from "../tests/utils.ts";

const extractProposalId = (res: any): string =>
  (res.result as any).value.value as string;

describe("STX market token: governance reserve and transfer-funds with native STX", () => {
  beforeEach(() => {
    baseSetup();
    initialize_governance(wallet1, wallet2, deployer);
    const setGov = state_set_governance_contract(deployer);
    expect(setGov).toBeUndefined();
  });

  it("deposits to reserve, withdraws to governance-v1, and transfers funds in native STX", () => {
    const govContract = `${deployer}.governance-v1`;
    // Fund governance-v1 with native STX through the STX facade.
    const fund = simnet.callPublicFn(
      "stx-sip010",
      "transfer",
      [
        Cl.uint(10_000n * SIX_DECIMALS),
        Cl.principal(wallet4),
        Cl.contractPrincipal(deployer, "governance-v1"),
        Cl.none(),
      ],
      wallet4
    );
    expect(fund.result, "fund governance-v1 with native STX").toBeOk(Cl.bool(true));
    expect(stxBalance(govContract)).toBe(10_000n * SIX_DECIMALS);

    // Action 12: deposit to reserve executes immediately.
    const deposit = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-for-reserve-balance",
      [Cl.uint(12), Cl.uint(5_000n * SIX_DECIMALS), Cl.uint(10)],
      wallet1
    );
    expect((deposit.result as any).type, "reserve deposit proposal").toBe("ok");
    expect(reserveBalance(), "reserve increased").toBe(5_000n * SIX_DECIMALS);
    expect(stxBalance(govContract), "governance-v1 STX decreased").toBe(5_000n * SIX_DECIMALS);
    expect(stxBalance(STATE), "state-v1 STX increased").toBe(5_000n * SIX_DECIMALS + 1000n);

    // Action 13: withdraw from reserve is time-locked and pays governance-v1.
    const withdraw = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-for-reserve-balance",
      [Cl.uint(13), Cl.uint(2_000n * SIX_DECIMALS), Cl.uint(10)],
      wallet1
    );
    expect((withdraw.result as any).type, "reserve withdraw proposal").toBe("ok");
    const wId = extractProposalId(withdraw);
    simnet.mineEmptyBlocks(21600);
    const exec = simnet.callPublicFn(
      "governance-v1",
      "execute",
      [Cl.bufferFromHex(wId)],
      wallet1
    );
    expect(exec.result, "execute reserve withdraw").toBeOk(Cl.bool(true));
    expect(reserveBalance(), "reserve decreased").toBe(3_000n * SIX_DECIMALS);
    expect(stxBalance(STATE), "state-v1 STX decreased by the withdrawal").toBe(
      3_000n * SIX_DECIMALS + 1000n
    );
    expect(stxBalance(govContract), "governance-v1 received withdrawn STX").toBe(
      7_000n * SIX_DECIMALS
    );

    // Action 21: transfer funds from governance-v1 to a recipient.
    const recipient = wallet3;
    const recipientBefore = stxBalance(recipient);
    const transfer = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-transfer-funds",
      [Cl.principal(recipient), Cl.uint(2_000n * SIX_DECIMALS), Cl.uint(10)],
      wallet1
    );
    expect((transfer.result as any).type, "transfer funds proposal").toBe("ok");
    expect(stxBalance(recipient), "recipient received governance native STX").toBe(
      recipientBefore + 2_000n * SIX_DECIMALS
    );
    expect(stxBalance(govContract), "governance-v1 STX decreased by transfer").toBe(
      5_000n * SIX_DECIMALS
    );
  });
});
