import { beforeEach, describe, expect, it } from "vitest";
import { Cl, ClarityType, ClarityVersion } from "@stacks/transactions";
import {
  EIGHT_DECIMALS,
  SBTC,
  SIX_DECIMALS,
  STATE,
  addCollateral,
  advance,
  baseSetup,
  borrow,
  deposit,
  deployer,
  flashLoan,
  initStaking,
  liquidate,
  lpParams,
  mintSbtc,
  positionOf,
  reserveBalance,
  stxBalance,
  wallet1,
  wallet3,
  wallet4,
  wallet5,
  wallet8,
} from "./helpers.ts";
import { set_price_without_scaling } from "../tests/pyth.ts";

const ONE_STX = SIX_DECIMALS;
const ONE_BTC = EIGHT_DECIMALS;

const setPrice = (token: string, fixed8: bigint): void => {
  void set_price_without_scaling(token, fixed8, deployer);
};

// update-ir-params can only be called by the deployer once, then only by governance.
const zeroIr = (governor: string = wallet8): void => {
  const gov = simnet.callPublicFn(
    "state-v1",
    "update-governance",
    [Cl.principal(governor)],
    deployer
  );
  expect(gov.result, "hand governance to the temporary IR governor").toBeOk(Cl.bool(true));
  const ir = simnet.callPublicFn(
    "linear-kinked-ir-v1",
    "update-ir-params",
    [Cl.uint(0), Cl.uint(0), Cl.uint(700_000_000_000), Cl.uint(0)],
    governor
  );
  expect(ir.result, "zero all interest-rate parameters").toBeOk(Cl.bool(true));
};

const depositToReserve = (amount: bigint): void => {
  const res = simnet.callPublicFn("state-v1", "deposit-to-reserve", [Cl.uint(amount)], deployer);
  expect(res.result, "deposit-to-reserve").toBeOk(Cl.bool(true));
};

const uintRead = (contract: string, fn: string): bigint => {
  const res = simnet.callReadOnlyFn(contract, fn, [], deployer).result as any;
  if (res.type === "uint") return res.value as bigint;
  throw new Error(`${contract}.${fn} did not return uint: ${JSON.stringify(res)}`);
};

const stakingWipedOut = (): boolean => {
  const res = simnet.callReadOnlyFn("staking-v1", "is-staking-wiped-out", [], deployer).result as any;
  if (res.type === "bool" || res.type === "true" || res.type === "false") {
    return typeof res.value === "boolean" ? res.value : res.type === "true";
  }
  throw new Error(`unexpected bool response: ${JSON.stringify(res)}`);
};

const actionPrints = (res: any, action: string): any[] =>
  res.events
    .filter((e: any) => e.event === "print_event")
    .map((e: any) => e.data?.value?.value)
    .filter((v: any) => v && typeof v === "object" && v.action?.value === action);

const valueOf = (cv: any): bigint => {
  if (typeof cv === "bigint") return cv;
  if (typeof cv?.value === "bigint") return cv.value;
  if (cv?.type === "ok" || cv?.type === "some") return valueOf(cv.value);
  throw new Error(`not an integer: ${JSON.stringify(cv)}`);
};

const SPENDING_CALLBACK = "spending-callback";

const spendingCallbackSource = (sink: string): string => `;; SPDX-License-Identifier: BUSL-1.1
(impl-trait .trait-flash-loan-v1.flash-loan)

;; Spends the caller's whole native STX balance during the flash-loan callback, so the loan
;; principal is gone before flash-loan-v1 pulls it back.
(define-public (on-granite-flash-loan (amount uint) (fee uint) (data (optional (buff 20480))))
  (begin
    (try! (stx-transfer? (stx-get-balance tx-sender) tx-sender '${sink}))
    (ok true)
  )
)
`;

describe("STX market token review follow-ups", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("bad-debt socialization slashes staked LP before the reserve when the loss is smaller than the staked bucket", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    initStaking();
    stakeStxLp(5_000n * ONE_STX);
    depositToReserve(4_000n * ONE_STX);
    zeroIr();

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(20_000n * ONE_STX, wallet1); // $5,000 at STX $0.25
    // 1 BTC at $4,400: collateral value $4,400 < $5,000 debt + $440 reward -> bad debt.
    // repay-allowed = $4,400 / 1.1 = $4,000 = 16,000 STX; socialized loss = 4,000 STX.
    setPrice(SBTC, 4_400n * EIGHT_DECIMALS);
    advance(6);

    const totalAssetsBefore = lpParams().totalAssets;
    const reserveBefore = reserveBalance();
    expect(reserveBefore, "reserve starts funded").toBe(4_000n * ONE_STX);

    const res = liquidate(SBTC, wallet1, 100_000n * ONE_STX, 0n, wallet5);
    const ev = actionPrints(res, "liquidate-collateral");
    expect(ev[0]["bad-debt"].type, "liquidation is flagged bad-debt").toBe("true");
    const soc = actionPrints(res, "socialized-bad-debt");
    expect(soc).toHaveLength(1);
    const loss = valueOf(soc[0]["amount"]);
    expect(loss, "socialized loss is below the 5,000 STX staked bucket").toBeLessThan(
      5_000n * ONE_STX
    );
    expect(loss, "socialized loss is the expected 4,000 STX").toBe(4_000n * ONE_STX);

    const burned = valueOf(soc[0]["burned-staking-lp-tokens"]);
    expect(burned, "the staked bucket absorbed the whole loss").toBe(loss);
    expect(
      uintRead("staking-v1", "get-active-staked-lp-tokens"),
      "staked accounting keeps the remainder"
    ).toBe(5_000n * ONE_STX - loss);
    expect(reserveBalance(), "the reserve is untouched because staked LP covered the loss").toBe(
      reserveBefore
    );
    expect(lpParams().totalAssets, "total-assets absorbs the slashed staked value").toBe(
      totalAssetsBefore - loss
    );
    expect(stakingWipedOut(), "staking is not wiped while active remains").toBe(false);
    expect(positionOf(wallet1)["debt-shares"].value, "bad debt clears the position").toBe(0n);
  });

  it("bad-debt socialization uses only the reserve and leaves total-assets untouched when the reserve covers the loss", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    depositToReserve(10_000n * ONE_STX);
    zeroIr();

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(20_000n * ONE_STX, wallet1);
    setPrice(SBTC, 4_400n * EIGHT_DECIMALS);
    advance(6);

    const totalAssetsBefore = lpParams().totalAssets;
    const stakedBefore = uintRead("staking-v1", "get-total-staked-lp-tokens");
    const reserveBefore = reserveBalance();

    const res = liquidate(SBTC, wallet1, 100_000n * ONE_STX, 0n, wallet5);
    const ev = actionPrints(res, "liquidate-collateral");
    expect(ev[0]["bad-debt"].type, "liquidation is flagged bad-debt").toBe("true");
    const soc = actionPrints(res, "socialized-bad-debt");
    expect(soc).toHaveLength(1);
    const loss = valueOf(soc[0]["amount"]);
    expect(loss).toBe(4_000n * ONE_STX);

    expect(valueOf(soc[0]["burned-staking-lp-tokens"]), "no staked LP is burned").toBe(0n);
    expect(uintRead("staking-v1", "get-total-staked-lp-tokens"), "staked bucket untouched").toBe(
      stakedBefore
    );
    expect(reserveBalance(), "reserve absorbs the full loss").toBe(reserveBefore - loss);
    expect(lpParams().totalAssets, "total-assets is untouched when the reserve covers the loss").toBe(
      totalAssetsBefore
    );
    expect(positionOf(wallet1)["debt-shares"].value, "bad debt clears the position").toBe(0n);
  });

  it("a flash-loan callback that spends the principal fails repayment u1 and rolls back all STX", () => {
    allowSpendingCallback();
    deposit(1_000_000n * ONE_STX, wallet4);
    const amount = 1_000n * ONE_STX;

    const stateBefore = stxBalance(STATE);
    const callerBefore = stxBalance(wallet1);
    const sinkBefore = stxBalance(wallet3);
    const feeBefore = stxBalance(deployer);

    const res = flashLoan(amount, wallet1, SPENDING_CALLBACK);
    expect(res.result, "spent principal makes repayment fail u1").toBeErr(Cl.uint(1));

    expect(stxBalance(STATE), "state-v1 balance rolled back").toBe(stateBefore);
    expect(stxBalance(wallet1), "caller balance rolled back").toBe(callerBefore);
    expect(stxBalance(wallet3), "third party received nothing after rollback").toBe(sinkBefore);
    expect(stxBalance(deployer), "no fee was paid").toBe(feeBefore);
  });
});

function stakeStxLp(amount: bigint): void {
  const res = simnet.callPublicFn("staking-v1", "stake", [Cl.uint(amount)], wallet4);
  expect(res.result, "stake LP tokens").toBeOk(Cl.bool(true));
}

function allowSpendingCallback(): void {
  const deployed = simnet.deployContract(
    SPENDING_CALLBACK,
    spendingCallbackSource(wallet3),
    { clarityVersion: ClarityVersion.Clarity3 },
    deployer
  );
  expect(deployed.result.type, "spending callback deploys").not.toBe(ClarityType.ResponseErr);
  const allow = simnet.callPublicFn(
    "flash-loan-v1",
    "set-allowed-contract",
    [Cl.contractPrincipal(deployer, SPENDING_CALLBACK)],
    deployer
  );
  expect(allow.result, "spending callback is allowed").toBeOk(Cl.bool(true));
}
