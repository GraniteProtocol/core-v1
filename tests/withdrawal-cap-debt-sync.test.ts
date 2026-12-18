// check-withdrawal-lp-cap syncs the debt bucket before state-v1 lowers the borrowable balance for
// the withdrawal. Without the sync, the deposit that follows on the same LP round trip syncs the
// debt bucket against the reduced borrowable balance and writes the borrowing ceiling down by the
// cap factor times the withdrawn amount.

import { tx } from "@stacks/clarinet-sdk";
import { Cl, ClarityValue } from "@stacks/transactions";
import { beforeEach, describe, expect, it } from "vitest";
import {
  build_price_update,
  init_pyth,
  set_initial_price,
  set_pyth_time_delta,
} from "./pyth";
import {
  add_collateral,
  borrow,
  deposit,
  initialize_lp,
  minedResult,
  mint_token,
  set_allowed_contracts,
  set_asset_cap,
  update_supported_collateral,
} from "./utils";

const accounts = simnet.getAccounts();
const deployer = accounts.get("deployer")!;
const lp = accounts.get("wallet_1")!;
const borrower = accounts.get("wallet_2")!;
const lpAttacker = accounts.get("wallet_4")!;
const borrowerB = accounts.get("wallet_5")!;

const SCALING = 100_000_000n;
const USDC = 100_000_000n; // simnet mock-usdc has 8 decimals
const BTC = 100_000_000n;

const LP_CAP = 20_000_000n; // 20%
const DEBT_CAP = 20_000_000n; // 20%
const COLLATERAL_CAP = 20_000_000n; // 20%
const REFILL = 36_000n; // seconds
const DECAY = 10_800n; // seconds
// simnet advances 600 s per mined empty block.
const FULL_WINDOW_BLOCKS = Number(REFILL / 600n) + 1;

const LP_DEPOSIT = 1_000_000n * USDC;
const HONEST_BORROW = 90_000n * USDC;
const LP_ROUND_TRIP = 150_000n * USDC;
const VICTIM_BORROW = 200_000n * USDC;

const ok = (r: { result: ClarityValue }) =>
  expect(r.result).toBeOk(Cl.bool(true));
const call = (
  contract: string,
  fn: string,
  args: ClarityValue[],
  sender: string
) => simnet.callPublicFn(contract, fn, args, sender);
const ro = (contract: string, fn: string, args: ClarityValue[] = []): any =>
  simnet.callReadOnlyFn(contract, fn, args, deployer).result;

const borrowable = (): bigint => ro("state-v1", "get-borrowable-balance").value;
const debtBucket = (): bigint => ro("withdrawal-caps-v1", "get-debt-bucket").value;
const lastDebtSync = (): bigint =>
  ro("withdrawal-caps-v1", "get-last-debt-bucket-update").value;

const borrowNow = (amount: bigint, who: string) =>
  call(
    "borrower-v1",
    "borrow",
    [Cl.buffer(build_price_update()), Cl.uint(amount), Cl.none()],
    who
  );
const withdrawTx = (amount: bigint, who: string) =>
  tx.callPublicFn(
    "liquidity-provider-v1",
    "withdraw",
    [Cl.uint(amount), Cl.principal(who)],
    who
  );
const depositTx = (amount: bigint, who: string) =>
  tx.callPublicFn(
    "liquidity-provider-v1",
    "deposit",
    [Cl.uint(amount), Cl.principal(who)],
    who
  );

const setupMarket = async () => {
  init_pyth(deployer);
  set_pyth_time_delta(7200, deployer);
  set_allowed_contracts(deployer);
  set_asset_cap(deployer, 2n ** 128n - 1n);
  // Live interest-rate curve: slope-1 4%, slope-2 310%, kink 85%, base 0.5%.
  ok(
    call(
      "linear-kinked-ir-v1",
      "update-ir-params",
      [
        Cl.uint(40_000_000_000n),
        Cl.uint(3_100_000_000_000n),
        Cl.uint(850_000_000_000n),
        Cl.uint(5_000_000_000n),
      ],
      deployer
    )
  );
  // Live staking reward curve (0% to stakers).
  ok(
    call(
      "staking-reward-v1",
      "update-reward-params",
      [Cl.int(0), Cl.int(-1), Cl.uint(99_999_999), Cl.uint(0)],
      deployer
    )
  );
  initialize_lp(deployer);
  ok(
    call(
      "state-v1",
      "set-protocol-reserve-percentage",
      [Cl.uint(25_000_000)],
      deployer
    )
  );
  await set_initial_price("mock-usdc", 1n, deployer);
  await set_initial_price("mock-btc", 100_000n, deployer);
  // Live sBTC risk parameters: 50% max LTV, 65% liquidation LTV, 10% premium.
  update_supported_collateral(
    "mock-btc",
    50_000_000,
    65_000_000,
    10_000_000,
    8,
    deployer
  );
  for (const [fn, value] of [
    ["set-lp-cap", LP_CAP],
    ["set-debt-cap", DEBT_CAP],
    ["set-refill-time-window", REFILL],
    ["set-decay-time-window", DECAY],
  ] as const) {
    ok(call("withdrawal-caps-v1", fn, [Cl.uint(value)], deployer));
  }
  ok(
    call(
      "withdrawal-caps-v1",
      "set-collateral-cap",
      [Cl.contractPrincipal(deployer, "mock-btc"), Cl.uint(COLLATERAL_CAP)],
      deployer
    )
  );

  mint_token("mock-usdc", Number(LP_DEPOSIT), lp);
  deposit(Number(LP_DEPOSIT), lp);

  mint_token("mock-btc", Number(2n * BTC), borrower);
  add_collateral("mock-btc", Number(2n * BTC), deployer, borrower);
  // lp-deposit synced the debt bucket against the empty pre-deposit pool; let it refill.
  simnet.mineEmptyBlocks(FULL_WINDOW_BLOCKS);
  borrow(Number(HONEST_BORROW), borrower);
};

describe("LP withdrawal keeps the debt ceiling sized on the pre-withdrawal balance", () => {
  beforeEach(async () => {
    await setupMarket();
    // The round-tripping LP holds 150,000 USDC of LP shares and no collateral.
    mint_token("mock-usdc", Number(LP_ROUND_TRIP), lpAttacker);
    deposit(Number(LP_ROUND_TRIP), lpAttacker);
    // Borrower B has collateral for the 200,000 USDC borrow.
    mint_token("mock-btc", Number(5n * BTC), borrowerB);
    add_collateral("mock-btc", Number(5n * BTC), deployer, borrowerB);
    // Settle the debt bucket on its ceiling, then idle past the decay window.
    simnet.mineEmptyBlocks(FULL_WINDOW_BLOCKS);
    ok(borrowNow(USDC, borrowerB));
    simnet.mineEmptyBlocks(FULL_WINDOW_BLOCKS);
  });

  it("same-block withdraw and deposit leaves the debt bucket at the pre-withdraw ceiling", () => {
    const borrowableBefore = borrowable();
    const honestCeiling = (borrowableBefore * DEBT_CAP) / SCALING;

    const block = simnet.mineBlock([
      withdrawTx(LP_ROUND_TRIP, lpAttacker),
      depositTx(LP_ROUND_TRIP, lpAttacker),
    ]);
    expect(minedResult(block[0])).toBeOk(Cl.bool(true));
    expect(minedResult(block[1])).toBeOk(Cl.bool(true));

    expect(debtBucket()).toBe(honestCeiling);

    // 200,000 USDC is above the written-down ceiling and below the honest one.
    ok(borrowNow(VICTIM_BORROW, borrowerB));
  });

  it("a deposit after the decay window keeps the debt bucket at its ceiling", () => {
    const borrowableBefore = borrowable();
    const honestCeiling = (borrowableBefore * DEBT_CAP) / SCALING;

    const withdrawBlock = simnet.mineBlock([
      withdrawTx(LP_ROUND_TRIP, lpAttacker),
    ]);
    expect(minedResult(withdrawBlock[0])).toBeOk(Cl.bool(true));
    expect(debtBucket()).toBe(honestCeiling);
    const lastDebtSyncBefore = lastDebtSync();

    simnet.mineEmptyBlocks(FULL_WINDOW_BLOCKS);

    const depositBlock = simnet.mineBlock([
      depositTx(LP_ROUND_TRIP, lpAttacker),
    ]);
    expect(minedResult(depositBlock[0])).toBeOk(Cl.bool(true));
    const lastDebtSyncAfter = lastDebtSync();
    const elapsed = lastDebtSyncAfter - lastDebtSyncBefore;
    expect(elapsed).toBeGreaterThanOrEqual(DECAY);

    expect(debtBucket()).toBe(honestCeiling);

    ok(borrowNow(VICTIM_BORROW, borrowerB));
  });

  it("keeps the debt sync when the LP cap is disabled", () => {
    ok(call("withdrawal-caps-v1", "set-lp-cap", [Cl.uint(0n)], deployer));
    const borrowableBefore = borrowable();
    const honestCeiling = (borrowableBefore * DEBT_CAP) / SCALING;

    const withdrawBlock = simnet.mineBlock([
      withdrawTx(LP_ROUND_TRIP, lpAttacker),
    ]);
    expect(minedResult(withdrawBlock[0])).toBeOk(Cl.bool(true));
    expect(debtBucket()).toBe(honestCeiling);

    const syncAfterWithdraw = lastDebtSync();
    simnet.mineEmptyBlocks(1);
    const depositBlock = simnet.mineBlock([
      depositTx(LP_ROUND_TRIP, lpAttacker),
    ]);
    expect(minedResult(depositBlock[0])).toBeOk(Cl.bool(true));
    expect(lastDebtSync()).toBeGreaterThan(syncAfterWithdraw);
    expect(debtBucket()).toBe(honestCeiling);

    ok(borrowNow(VICTIM_BORROW, borrowerB));
  });

  it("a partial redeposit raises the debt bucket to the post-deposit ceiling", () => {
    const withdrawBlock = simnet.mineBlock([
      withdrawTx(LP_ROUND_TRIP, lpAttacker),
    ]);
    expect(minedResult(withdrawBlock[0])).toBeOk(Cl.bool(true));
    const writtenDown = (borrowable() * DEBT_CAP) / SCALING;

    simnet.mineEmptyBlocks(FULL_WINDOW_BLOCKS);

    const depositBlock = simnet.mineBlock([
      depositTx(100_000n * USDC, lpAttacker),
    ]);
    expect(minedResult(depositBlock[0])).toBeOk(Cl.bool(true));

    const postCeiling = (borrowable() * DEBT_CAP) / SCALING;
    expect(postCeiling).toBeGreaterThan(writtenDown);
    expect(debtBucket()).toBe(postCeiling);

    ok(borrowNow(writtenDown + USDC, borrowerB));
  });

  it("a net deposit after a withdrawal leaves the debt bucket at the pre-withdrawal ceiling", () => {
    const honestCeiling = (borrowable() * DEBT_CAP) / SCALING;
    mint_token("mock-usdc", Number(50_000n * USDC), lpAttacker);

    const withdrawBlock = simnet.mineBlock([
      withdrawTx(LP_ROUND_TRIP, lpAttacker),
    ]);
    const depositBlock = simnet.mineBlock([
      depositTx(200_000n * USDC, lpAttacker),
    ]);
    expect(minedResult(withdrawBlock[0])).toBeOk(Cl.bool(true));
    expect(minedResult(depositBlock[0])).toBeOk(Cl.bool(true));

    const newCeiling = (borrowable() * DEBT_CAP) / SCALING;
    expect(newCeiling).toBeGreaterThan(honestCeiling);
    expect(debtBucket()).toBe(honestCeiling);

    ok(borrowNow(VICTIM_BORROW, borrowerB));
  });

  it("skips the debt sync when the debt cap is disabled", () => {
    ok(call("withdrawal-caps-v1", "set-debt-cap", [Cl.uint(0n)], deployer));
    const bucketBefore = debtBucket();
    const lastDebtSyncBefore = lastDebtSync();

    const block = simnet.mineBlock([
      withdrawTx(LP_ROUND_TRIP, lpAttacker),
      depositTx(LP_ROUND_TRIP, lpAttacker),
    ]);
    expect(minedResult(block[0])).toBeOk(Cl.bool(true));
    expect(minedResult(block[1])).toBeOk(Cl.bool(true));

    expect(debtBucket()).toBe(bucketBefore);
    expect(lastDebtSync()).toBe(lastDebtSyncBefore);
  });
});
