import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import { build_price_update, set_price } from "../tests/pyth.ts";
import {
  ETH,
  SBTC,
  STATE,
  WIDE_CAP,
  addCollateral,
  advance,
  allowFlashCallback,
  baseSetup,
  borrow,
  borrowableBalance,
  capBucket,
  debtParams,
  deposit,
  deployer,
  finalizeUnstake,
  flashLoan,
  lpParams,
  lpTokenBalance,
  mintSbtc,
  removeCollateral,
  repay,
  reserveBalance,
  setCaps,
  setFlashCallbackResult,
  stake,
  stakedLpBalance,
  stxBalance,
  tokenBalance,
  tryBorrow,
  tryDeposit,
  tryRemoveCollateral,
  tryWithdraw,
  userCollateralOf,
  wallet1,
  wallet2,
  wallet3,
  wallet4,
  wallet5,
  wallet6,
  withdraw,
} from "./helpers.ts";

const STAKING = `${deployer}.staking-v1`;
const FLASH_CALLBACK = "mock-flash-loan-callback";
const FLASH_LIQUIDATOR = "mock-liquidator-with-flash-loan";

const ro = (contract: string, fn: string, args: any[] = []) =>
  simnet.callReadOnlyFn(contract, fn, args, deployer).result as any;

const bareUint = (contract: string, fn: string, args: any[] = []): bigint =>
  ro(contract, fn, args).value as bigint;

const okUint = (contract: string, fn: string, args: any[] = []): bigint =>
  ro(contract, fn, args).value.value as bigint;

const boolOf = (contract: string, fn: string, args: any[] = []): boolean => {
  const r = ro(contract, fn, args);
  if (r.type === "true") return true;
  if (r.type === "false") return false;
  throw new Error(`unexpected bool value: ${JSON.stringify(r)}`);
};

const prints = (res: any): any[] =>
  res.events
    .map((e: any) => e.data?.value?.value)
    .filter((v: any) => v !== undefined && v !== null);

const printByAction = (res: any, action: string): any =>
  prints(res).find((v: any) => v?.["action"]?.value === action);

const lpBucketStored = (): bigint => capBucket("get-lp-bucket");
const debtBucketStored = (): bigint => capBucket("get-debt-bucket");
const collateralBucketStored = (token = SBTC): bigint =>
  capBucket("get-collateral-bucket", token);

const unpackCaps = (t: any) => ({
  capFactor: t.value["cap-factor"].value as bigint,
  oldBucket: t.value["old-bucket"].value as bigint,
  newBucket: t.value["new-bucket"].value as bigint,
  maxBucket: t.value["max-bucket"].value as bigint,
});

const marketCaps = (inflow = 0n) => {
  const v = ro("utility", "get-market-withdrawal-caps", [Cl.uint(inflow)]).value
    .value;
  return { lp: unpackCaps(v.lp), debt: unpackCaps(v.debt) };
};

const collateralCapsRead = (
  token: string,
  totalLiquidity: bigint,
  inflow: bigint
) =>
  ro("utility", "get-collateral-withdrawal-caps", [
    Cl.contractPrincipal(deployer, token),
    Cl.uint(totalLiquidity),
    Cl.uint(inflow),
  ]);

const marketState = (): any =>
  ro("utility", "get-market-state").value.value;

const setInterestAccrual = (enabled: boolean): void => {
  const r = simnet.callPublicFn(
    "state-v1",
    "set-interest-accrual-flag",
    [Cl.bool(enabled)],
    deployer
  );
  expect(r.result).toBeOk(Cl.bool(true));
};

const setStakingRewardParams = (
  slope1: bigint,
  slope2: bigint,
  kink: bigint,
  base: bigint
): void => {
  const gov = wallet6;
  const give = simnet.callPublicFn(
    "state-v1",
    "update-governance",
    [Cl.principal(gov)],
    deployer
  );
  expect(give.result).toBeOk(Cl.bool(true));
  const upd = simnet.callPublicFn(
    "staking-reward-v1",
    "update-reward-params",
    [Cl.int(slope1), Cl.int(slope2), Cl.uint(kink), Cl.uint(base)],
    gov
  );
  expect(upd.result).toBeOk(Cl.bool(true));
  const restore = simnet.callPublicFn(
    "state-v1",
    "update-governance",
    [Cl.principal(deployer)],
    gov
  );
  expect(restore.result).toBeOk(Cl.bool(true));
};

const setStakingEnabled = (enabled: boolean): void => {
  const r = simnet.callPublicFn(
    "state-v1",
    "set-staking-flag",
    [Cl.bool(enabled)],
    deployer
  );
  expect(r.result).toBeOk(Cl.bool(true));
};

const allowPrincipal = (who: string): void => {
  const r = simnet.callPublicFn(
    "state-v1",
    "set-allowed-contract",
    [Cl.standardPrincipal(who)],
    deployer
  );
  expect(r.result).toBeOk(Cl.bool(true));
};

const slash = (amount: bigint, harness: string): void => {
  const r = simnet.callPublicFn(
    "staking-v1",
    "slash-total-staked-lp-tokens",
    [Cl.uint(amount)],
    harness
  );
  expect(r.result).toBeOk(Cl.bool(true));
};

const withdrawalOf = (user: string, index: number): any => {
  const res = ro("staking-v1", "get-withdrawal", [
    Cl.principal(user),
    Cl.uint(index),
  ]);
  return res.type === "some" ? res.value : null;
};

const effectiveStakedLp = (): bigint =>
  bareUint("staking-v1", "get-effective-lp-tokens-staked");

const stakedSupply = (): bigint => okUint("staking-v1", "get-total-supply");

const activeStaked = (): bigint =>
  bareUint("staking-v1", "get-active-staked-lp-tokens");

const totalStakedLp = (): bigint =>
  bareUint("staking-v1", "get-total-staked-lp-tokens");

const openInterest = (): any =>
  ro("state-v1", "get-open-interest").value;

const ceilFee = (amount: bigint, fee = 10_000n): bigint =>
  (amount * fee + 100_000_000n - 1n) / 100_000_000n;

describe("withdrawal caps: LP, debt and collateral buckets", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("LP bucket: sizes from tracked total-assets, blocks above 20% with u120002, and allows the exact boundary", () => {
    const LP = wallet1;
    setCaps({ lp: 20_000_000, refill: 1200, decay: 600 });

    // Pre-deposit tracked total-assets is the 1,000-unit init dust; the deposit's
    // sync sizes the ceiling from that pre-deposit total-assets and adds the deposit as inflow.
    const DEP = 1_000_000_000n; // 1,000 STX
    const depRes = deposit(DEP, LP);
    expect(lpBucketStored()).toBe(1_000_000_200n); // 200 (20% of 1000) + DEP
    const depSync = printByAction(depRes, "sync-lp-bucket");
    expect(depSync["max-lp-bucket"].value).toBe(200n);
    expect(depSync["inflow"].value).toBe(DEP);
    expect(depSync["new-lp-bucket-value"].value).toBe(1_000_000_200n);

    expect(stxBalance(STATE)).toBe(1_000_001_000n);
    expect(lpParams().totalAssets).toBe(1_000_001_000n);
    const max = (lpParams().totalAssets * 20_000_000n) / 100_000_000n;
    expect(max).toBe(200_000_200n);

    // After the decay window the stored bucket lands on the new ceiling, and
    // the utility read computes the same ceiling from tracked total-assets.
    // Simnet advances 10s per block in this environment, so 600s is 60 blocks.
    advance(60);
    const capRead = marketCaps(0n).lp;
    expect(capRead.maxBucket).toBe(max);
    expect(capRead.oldBucket).toBe(1_000_000_200n);
    expect(capRead.newBucket).toBe(max);
    expect(lpBucketStored()).toBe(1_000_000_200n); // read-only does not store

    // One unit over the ceiling is rejected.
    expect(tryWithdraw(max + 1n, LP).result).toBeErr(Cl.uint(120002));

    // The exact boundary succeeds and zeroes the bucket.
    withdraw(max, LP);
    expect(lpBucketStored()).toBe(0n);
    expect(stxBalance(STATE)).toBe(1_000_001_000n - max);

    // After a full refill window the new ceiling is withdrawable, and a
    // withdrawal strictly inside it succeeds leaving the remainder in the bucket.
    advance(120); // 1,200s at 10s per block
    const refilledMax = (lpParams().totalAssets * 20_000_000n) / 100_000_000n;
    expect(refilledMax).toBe(160_000_160n);
    withdraw(refilledMax - 1_000n, LP);
    expect(lpBucketStored()).toBe(1_000n);
  });

  it("debt bucket: sizes from borrowable-balance, blocks above 20% with u120003, and allows the exact boundary", () => {
    const LP = wallet1;
    const BORROWER = wallet2;
    deposit(1_000_000_000n, LP);
    mintSbtc(10_000_000n, BORROWER); // 0.1 BTC
    addCollateral(SBTC, 10_000_000n, BORROWER);

    setCaps({ debt: 20_000_000, refill: 1200, decay: 600 });
    const max = (borrowableBalance() * 20_000_000n) / 100_000_000n;
    expect(max).toBe(200_000_200n);

    expect(tryBorrow(max + 1n, BORROWER).result).toBeErr(Cl.uint(120003));

    const res = borrow(max, BORROWER);
    expect(debtBucketStored()).toBe(0n);
    const sync = printByAction(res, "sync-debt-bucket");
    expect(sync["old-debt-bucket-value"].value).toBe(0n);
    expect(sync["new-debt-bucket-value"].value).toBe(max);
    expect(sync["inflow"].value).toBe(0n);
    expect(debtParams().openInterest).toBe(max);
    expect(borrowableBalance()).toBe(1_000_001_000n - max);
  });

  it("collateral bucket: sizes from state-v1 sBTC, blocks above 20% with u120004, and allows the exact boundary", () => {
    const BORROWER = wallet2;
    setCaps({ collateral: { [SBTC]: 20_000_000 }, refill: 1200, decay: 600 });
    mintSbtc(100_000_000n, BORROWER); // 1 BTC

    const addRes = addCollateral(SBTC, 100_000_000n, BORROWER);
    // Pre-deposit sBTC balance is 0, so the ceiling is 0 and the whole deposit is inflow.
    expect(collateralBucketStored()).toBe(100_000_000n);
    const sync = printByAction(addRes, "sync-collateral-bucket");
    expect(sync["inflow"].value).toBe(100_000_000n);
    expect(sync["new-collateral-bucket-value"].value).toBe(100_000_000n);

    expect(tokenBalance(SBTC, STATE)).toBe(100_000_000n);
    const max = (tokenBalance(SBTC, STATE) * 20_000_000n) / 100_000_000n;
    expect(max).toBe(20_000_000n);

    advance(60); // elapsed 600s reaches the 600s decay window (10s per block)
    expect(tryRemoveCollateral(SBTC, max + 1n, BORROWER).result).toBeErr(
      Cl.uint(120004)
    );

    removeCollateral(SBTC, max, BORROWER);
    expect(collateralBucketStored()).toBe(0n);
    expect(userCollateralOf(BORROWER, SBTC)).toBe(80_000_000n);
  });

  it("set-* validation: factor above 1e8 is u120005, non-governance caller is u120006", () => {
    const call = (fn: string, args: any[], sender: string) =>
      simnet.callPublicFn("withdrawal-caps-v1", fn, args, sender);

    // Factor > 1e8 rejected on every factor setter.
    expect(call("set-lp-cap", [Cl.uint(100_000_001n)], deployer).result).toBeErr(
      Cl.uint(120005)
    );
    expect(call("set-debt-cap", [Cl.uint(100_000_001n)], deployer).result).toBeErr(
      Cl.uint(120005)
    );
    expect(
      call(
        "set-collateral-cap",
        [Cl.contractPrincipal(deployer, SBTC), Cl.uint(100_000_001n)],
        deployer
      ).result
    ).toBeErr(Cl.uint(120005));

    // Non-governance rejected on all five setters.
    expect(call("set-lp-cap", [Cl.uint(1n)], wallet1).result).toBeErr(Cl.uint(120006));
    expect(call("set-debt-cap", [Cl.uint(1n)], wallet1).result).toBeErr(Cl.uint(120006));
    expect(
      call(
        "set-collateral-cap",
        [Cl.contractPrincipal(deployer, SBTC), Cl.uint(1n)],
        wallet1
      ).result
    ).toBeErr(Cl.uint(120006));
    expect(call("set-refill-time-window", [Cl.uint(600n)], wallet1).result).toBeErr(
      Cl.uint(120006)
    );
    expect(call("set-decay-time-window", [Cl.uint(600n)], wallet1).result).toBeErr(
      Cl.uint(120006)
    );

    // Boundary 1e8 is accepted for each factor setter.
    expect(call("set-lp-cap", [Cl.uint(100_000_000n)], deployer).result).toBeOk(
      Cl.bool(true)
    );
    expect(call("set-debt-cap", [Cl.uint(100_000_000n)], deployer).result).toBeOk(
      Cl.bool(true)
    );
    expect(
      call(
        "set-collateral-cap",
        [Cl.contractPrincipal(deployer, SBTC), Cl.uint(100_000_000n)],
        deployer
      ).result
    ).toBeOk(Cl.bool(true));
  });

  it("zero cap factor is a bypass on all three buckets, not a block", () => {
    const LP = wallet1;
    const BORROWER = wallet2;
    const BORROWER2 = wallet3;

    // Defaults: all three cap factors are zero.
    expect(bareUint("withdrawal-caps-v1", "get-lp-cap-factor")).toBe(0n);
    expect(bareUint("withdrawal-caps-v1", "get-debt-cap-factor")).toBe(0n);
    expect(
      bareUint("withdrawal-caps-v1", "get-collateral-cap-factor", [
        Cl.contractPrincipal(deployer, SBTC),
      ])
    ).toBe(0n);
    expect(collateralBucketStored()).toBe(0n);

    // LP: full deposit and full withdrawal succeed with no stored bucket.
    const DEP = 1_000_000_000n;
    deposit(DEP, LP);
    expect(lpBucketStored()).toBe(0n);
    withdraw(DEP, LP);
    expect(lpBucketStored()).toBe(0n);
    expect(lpTokenBalance(LP)).toBe(0n);

    // Collateral: full add and full remove succeed with no stored bucket.
    mintSbtc(10_000_000n, BORROWER2);
    addCollateral(SBTC, 10_000_000n, BORROWER2);
    expect(collateralBucketStored()).toBe(0n);
    removeCollateral(SBTC, 10_000_000n, BORROWER2);
    expect(collateralBucketStored()).toBe(0n);
    expect(userCollateralOf(BORROWER2, SBTC)).toBeNull();

    // Debt: borrow the entire borrowable balance with no stored debt bucket.
    deposit(DEP, LP);
    mintSbtc(10_000_000n, BORROWER);
    addCollateral(SBTC, 10_000_000n, BORROWER);
    const fullBorrowable = borrowableBalance();
    expect(fullBorrowable).toBe(1_000_001_000n);
    borrow(fullBorrowable, BORROWER);
    expect(debtBucketStored()).toBe(0n);
    expect(borrowableBalance()).toBe(0n);
    expect(debtParams().openInterest).toBe(fullBorrowable);
  });
});

describe("withdrawal caps: refill, decay and transient sync", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("LP bucket refills partially over one block and fully after the refill window", () => {
    const LP = wallet1;
    // Simnet advances 10s per block: 10s decay window is one block and 20s
    // refill window is two blocks, so partial/full refill are exercised per block.
    setCaps({ lp: 50_000_000, refill: 20, decay: 10 });
    const DEP = 1_000_000_000n;
    deposit(DEP, LP);

    // One 10s block reaches the 10s decay window -> bucket lands on the ceiling.
    advance(1);
    let cap = marketCaps(0n).lp;
    expect(cap.maxBucket).toBe(500_000_500n);
    expect(cap.newBucket).toBe(500_000_500n);

    // Withdraw 490 STX so the bucket is far below the new ceiling.
    withdraw(490_000_000n, LP);
    expect(lpBucketStored()).toBe(10_000_500n);
    expect(stxBalance(STATE)).toBe(510_001_000n);

    const max = (stxBalance(STATE) * 50_000_000n) / 100_000_000n;
    expect(max).toBe(255_000_500n);

    // One block (10s of a 20s window): half the ceiling is refilled.
    advance(1);
    const partial = marketCaps(0n).lp;
    const halfRefill = (max * 10n) / 20n;
    expect(partial.maxBucket).toBe(max);
    expect(partial.oldBucket).toBe(10_000_500n);
    expect(partial.newBucket).toBe(10_000_500n + halfRefill);
    expect(partial.newBucket).toBe(137_500_750n);
    expect(lpBucketStored()).toBe(10_000_500n);

    // Two blocks: elapsed reaches the window, so refill is the full ceiling.
    advance(1);
    const full = marketCaps(0n).lp;
    expect(full.oldBucket).toBe(10_000_500n);
    expect(full.newBucket).toBe(max);
    expect(lpBucketStored()).toBe(10_000_500n);

    // A real deposit of 1 raw unit syncs and stores ceiling + inflow.
    deposit(1n, LP);
    expect(lpBucketStored()).toBe(max + 1n);
    expect(stxBalance(STATE)).toBe(510_001_001n);
  });

  it("bucket above max decays across blocks with the exact decay formula", () => {
    const LP = wallet1;
    setCaps({ lp: 50_000_000, refill: 20, decay: 20 });
    const DEP = 1_000_000_000n;
    deposit(DEP, LP);

    // Deposit inflow left bucket = 500 + 1e9 > ceiling 500_000_500.
    const stored = 1_000_000_500n;
    const max = 500_000_500n;
    const extra = stored - max; // 500_000_000
    expect(lpBucketStored()).toBe(stored);

    // One block (10s of a 20s decay window): half the excess decays.
    advance(1);
    const c1 = marketCaps(0n).lp;
    expect(c1.oldBucket).toBe(stored);
    expect(c1.maxBucket).toBe(max);
    expect(c1.newBucket).toBe(stored - (extra * 10n) / 20n);
    expect(c1.newBucket).toBe(750_000_500n);
    expect(lpBucketStored()).toBe(stored);

    // Two blocks: the window elapsed, so the excess has fully decayed to max.
    advance(1);
    const c2 = marketCaps(0n).lp;
    expect(c2.newBucket).toBe(max);
    expect(lpBucketStored()).toBe(stored);

    // Sync through a tiny withdraw and confirm the stored value.
    withdraw(1n, LP);
    expect(lpBucketStored()).toBe(max - 1n);
    expect(stxBalance(STATE)).toBe(1_000_000_999n);
  });

  it("repay syncs the LP bucket against tracked total-assets and credits the debt bucket with inflow, LP inflow zero", () => {
    const LP = wallet1;
    const BORROWER = wallet2;
    deposit(1_000_000_000n, LP);
    mintSbtc(10_000_000n, BORROWER);
    addCollateral(SBTC, 10_000_000n, BORROWER);
    const BORROW_AMT = 100_000_000n;
    borrow(BORROW_AMT, BORROWER);
    setInterestAccrual(false); // exact principal-only repay

    expect(stxBalance(STATE)).toBe(1_000_001_000n - BORROW_AMT); // 900_001_000
    expect(borrowableBalance()).toBe(900_001_000n);
    expect(lpParams().totalAssets).toBe(1_000_001_000n); // borrow does not change total-assets

    setCaps({ lp: 50_000_000, debt: 50_000_000, refill: 1200, decay: 600 });
    const res = repay(BORROW_AMT, BORROWER);

    // LP ceiling is 50% of tracked total-assets (1,000,001,000 -> 500,000,500), not
    // 50% of the post-borrow STX balance (900,001,000 -> 450,000,500).
    const lpCeiling = (lpParams().totalAssets * 50_000_000n) / 100_000_000n;
    expect(lpCeiling).toBe(500_000_500n);
    expect(lpBucketStored()).toBe(lpCeiling);
    const lpSync = printByAction(res, "sync-lp-bucket");
    expect(lpSync["max-lp-bucket"].value).toBe(lpCeiling);
    expect(lpSync["inflow"].value).toBe(0n);
    expect(lpSync["new-lp-bucket-value"].value).toBe(lpCeiling);

    // Debt bucket is the pre-repay borrowable ceiling (50% of 900,001,000 = 450,000,500)
    // plus the repay inflow as credit.
    const preRepayDebtCeiling = (900_001_000n * 50_000_000n) / 100_000_000n;
    expect(preRepayDebtCeiling).toBe(450_000_500n);
    const debtSync = printByAction(res, "sync-debt-bucket");
    expect(debtSync["old-debt-bucket-value"].value).toBe(0n);
    expect(debtSync["inflow"].value).toBe(BORROW_AMT);
    expect(debtSync["new-debt-bucket-value"].value).toBe(
      preRepayDebtCeiling + BORROW_AMT
    );
    expect(debtBucketStored()).toBe(550_000_500n);

    // Post-repay state reflects the transfer and the cleared debt.
    expect(stxBalance(STATE)).toBe(1_000_001_000n);
    expect(borrowableBalance()).toBe(1_000_001_000n);
    expect(debtParams().openInterest).toBe(0n);
  });

  it("lp-deposit syncs the debt bucket against pre-deposit borrowable while adding the deposit as LP inflow", () => {
    const LP = wallet1;
    // 20s refill window = 2 blocks at 10s/block, so one block is a half refill.
    setCaps({ lp: 50_000_000, debt: 50_000_000, refill: 20, decay: 10 });
    const X = 1_000_000_000n;
    const res = deposit(X, LP);

    // Pre-deposit borrowable is the 1,000-unit init dust -> debt ceiling 500.
    expect(debtBucketStored()).toBe(500n);
    const debtSync = printByAction(res, "sync-debt-bucket");
    expect(debtSync["old-debt-bucket-value"].value).toBe(0n);
    expect(debtSync["new-debt-bucket-value"].value).toBe(500n);
    expect(debtSync["inflow"].value).toBe(0n);

    // Pre-deposit total-assets is 1,000 -> LP ceiling 500, plus deposit inflow.
    expect(lpBucketStored()).toBe(1_000_000_500n);
    const lpSync = printByAction(res, "sync-lp-bucket");
    expect(lpSync["max-lp-bucket"].value).toBe(500n);
    expect(lpSync["inflow"].value).toBe(X);
    expect(lpSync["new-lp-bucket-value"].value).toBe(1_000_000_500n);

    expect(borrowableBalance()).toBe(1_000_001_000n);
    expect(stxBalance(STATE)).toBe(1_000_001_000n);

    // One block later the debt ceiling reflects the post-deposit borrowable balance
    // and partially refills: min(500 + 500_000_500 * 10/20, 500_000_500).
    advance(1);
    const c = marketCaps(0n).debt;
    expect(c.maxBucket).toBe(500_000_500n);
    expect(c.newBucket).toBe(500n + (500_000_500n * 10n) / 20n);
    expect(c.newBucket).toBe(250_000_750n);
  });
});

describe("withdrawal caps: utility read semantics and asset cap", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("utility cap getters add inflow to the refilled/decayed bucket and leave stored state untouched", () => {
    const LP = wallet1;
    // 10s decay window (one block) and 20s refill window (two blocks).
    setCaps({ lp: 50_000_000, debt: 50_000_000, refill: 20, decay: 10 });
    const X = 1_000_000_000n;
    deposit(X, LP);

    const lastLp = bareUint("withdrawal-caps-v1", "get-last-lp-bucket-update");
    const lastDebt = bareUint("withdrawal-caps-v1", "get-last-debt-bucket-update");
    expect(lastLp).toBeGreaterThan(0n);
    expect(lastDebt).toBe(lastLp);

    // One block later: lp bucket decays fully to max; debt bucket refills halfway.
    advance(1);
    const lpZero = marketCaps(0n).lp;
    expect(lpZero.capFactor).toBe(50_000_000n);
    expect(lpZero.oldBucket).toBe(1_000_000_500n);
    expect(lpZero.maxBucket).toBe(500_000_500n);
    expect(lpZero.newBucket).toBe(500_000_500n);

    const lpInflow = marketCaps(12_345n).lp;
    expect(lpInflow.oldBucket).toBe(1_000_000_500n);
    expect(lpInflow.newBucket).toBe(500_000_500n + 12_345n);

    const debtZero = marketCaps(0n).debt;
    expect(debtZero.capFactor).toBe(50_000_000n);
    expect(debtZero.oldBucket).toBe(500n);
    expect(debtZero.maxBucket).toBe(500_000_500n);
    expect(debtZero.newBucket).toBe(250_000_750n);

    const debtInflow = marketCaps(777n).debt;
    expect(debtInflow.newBucket).toBe(250_000_750n + 777n);

    // Neither read mutated the stored buckets or their timestamps.
    expect(lpBucketStored()).toBe(1_000_000_500n);
    expect(debtBucketStored()).toBe(500n);
    expect(bareUint("withdrawal-caps-v1", "get-last-lp-bucket-update")).toBe(
      lastLp
    );
    expect(bareUint("withdrawal-caps-v1", "get-last-debt-bucket-update")).toBe(
      lastDebt
    );
  });

  it("get-collateral-withdrawal-caps applies total-liquidity and inflow without mutating state; unsupported collateral is u120004", () => {
    const BORROWER = wallet2;
    setCaps({ collateral: { [SBTC]: 20_000_000 }, refill: 20, decay: 10 });
    mintSbtc(100_000_000n, BORROWER);
    addCollateral(SBTC, 100_000_000n, BORROWER);

    advance(1); // 10s reaches the 10s decay window
    const base = collateralCapsRead(SBTC, 100_000_000n, 0n);
    expect(base.type).toBe("ok");
    expect(base.value.value["cap-factor"].value).toBe(20_000_000n);
    expect(base.value.value["old-bucket"].value).toBe(100_000_000n);
    expect(base.value.value["max-bucket"].value).toBe(20_000_000n);
    expect(base.value.value["new-bucket"].value).toBe(20_000_000n);

    const withInflow = collateralCapsRead(SBTC, 100_000_000n, 5_000n);
    expect(withInflow.value.value["new-bucket"].value).toBe(20_005_000n);

    // The caller-supplied total-liquidity drives the ceiling.
    const doubledLiquidity = collateralCapsRead(SBTC, 200_000_000n, 0n);
    expect(doubledLiquidity.value.value["max-bucket"].value).toBe(40_000_000n);
    expect(doubledLiquidity.value.value["new-bucket"].value).toBe(40_000_000n);

    expect(collateralBucketStored()).toBe(100_000_000n);

    // mock-eth is deployed but not a supported collateral in baseSetup.
    const unsupported = collateralCapsRead(ETH, 100_000_000n, 0n);
    expect(unsupported).toBeErr(Cl.uint(120004));
  });

  it("get-market-state reflects STX market-token balance, sBTC balance, cap, debt and staking totals", () => {
    const LP = wallet1;
    const BORROWER = wallet2;
    deposit(1_000_000_000n, LP);
    mintSbtc(10_000_000n, BORROWER);
    addCollateral(SBTC, 10_000_000n, BORROWER);
    borrow(100_000_000n, BORROWER);
    setInterestAccrual(false);
    simnet.callPublicFn("staking-v1", "update-withdrawal-finalization-period", [Cl.uint(4)], deployer);
    const init = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(init.result).toBeOk(Cl.bool(true));
    stake(400_000_000n, LP);

    const s = marketState();
    expect(s["market-token-balance"].value).toBe(stxBalance(STATE));
    expect(s["market-token-balance"].value).toBe(900_001_000n);
    expect(s["sbtc-balance"].value).toBe(tokenBalance(SBTC, STATE));
    expect(s["sbtc-balance"].value).toBe(10_000_000n);
    expect(s["reserve-balance"].value).toBe(reserveBalance());
    expect(s["reserve-balance"].value).toBe(0n);
    expect(s["asset-cap"].value).toBe(WIDE_CAP);
    expect(s["borrowable-balance"].value).toBe(borrowableBalance());
    expect(s["borrowable-balance"].value).toBe(900_001_000n);
    expect(s["total-lp-shares"].value).toBe(
      okUint("state-v1", "get-total-supply")
    );
    expect(s["total-assets"].value).toBe(lpParams().totalAssets);
    expect(s["total-assets"].value).toBe(1_000_001_000n);
    expect(s["on-chain-accrue-params"].value["total-assets"].value).toBe(
      lpParams().totalAssets
    );
    expect(s["total-debt-shares"].value).toBe(debtParams().totalDebtShares);
    expect(s["total-debt-shares"].value).toBe(100_000_000n);
    expect(s["lp-open-interest"].value).toBe(100_000_000n);
    expect(s["staked-open-interest"].value).toBe(0n);
    expect(s["protocol-open-interest"].value).toBe(0n);
    expect(s["staking"].value["total-staked-tokens"].value).toBe(
      okUint("staking-v1", "get-total-supply")
    );
    expect(s["staking"].value["active-staked-lp-tokens"].value).toBe(
      activeStaked()
    );
    expect(s["staking"].value["total-staked-lp-tokens"].value).toBe(
      totalStakedLp()
    );
    expect(s["staking"].value["total-staked-tokens"].value).toBe(400_000_000n);
    expect(s["staking"].value["active-staked-lp-tokens"].value).toBe(
      400_000_000n
    );
    expect(s["staking"].value["total-staked-lp-tokens"].value).toBe(
      400_000_000n
    );
  });

  it("asset cap counts total-assets separately; a direct STX transfer raises free-liquidity but the LP ceiling stays 50% of total-assets", () => {
    const capRes = simnet.callPublicFn(
      "state-v1",
      "update-asset-cap",
      [Cl.uint(1_001_000n)],
      deployer
    );
    expect(capRes.result).toBeOk(Cl.bool(true));
    const LP = wallet1;
    expect(lpParams().totalAssets).toBe(1000n);
    expect(stxBalance(STATE)).toBe(1000n);

    deposit(1_000_000n, LP);
    expect(lpParams().totalAssets).toBe(1_001_000n);
    expect(tryDeposit(1n, LP).result).toBeErr(Cl.uint(116)); // ERR-ASSET-CAP
    expect(tryDeposit(1_000_000n, LP).result).toBeErr(Cl.uint(116));

    // Withdrawal caps are independent of the asset cap.
    setCaps({ lp: 50_000_000, refill: 1200, decay: 600 });
    expect(lpBucketStored()).toBe(0n);

    // Direct native STX transfer to state-v1.
    const T = 500_000n;
    simnet.transferSTX(T, STATE, wallet2);
    expect(stxBalance(STATE)).toBe(1_501_000n);
    expect(lpParams().totalAssets).toBe(1_001_000n); // total-assets unchanged

    // Ceiling uses tracked total-assets, not the donation-inflated STX balance.
    const cap = marketCaps(0n).lp;
    const expectedMax = (1_001_000n * 50_000_000n) / 100_000_000n;
    expect(expectedMax).toBe(500_500n);
    expect(cap.maxBucket).toBe(500_500n);
    expect(cap.maxBucket).not.toBe(
      (1_501_000n * 50_000_000n) / 100_000_000n
    );
    expect(cap.oldBucket).toBe(0n);
    expect(cap.newBucket).toBe(500_500n);

    // Sync through a 1-unit withdraw and confirm the stored bucket and balances.
    withdraw(1n, LP);
    expect(lpBucketStored()).toBe(500_499n);
    expect(stxBalance(STATE)).toBe(1_500_999n);
    expect(lpParams().totalAssets).toBe(1_000_999n);
  });
});

describe("flash loans", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("callback gating: non-allowed u110000, governance-only setters u110001, invalid fee u110002, allow-any flag admits any callback", () => {
    const call = (fn: string, args: any[], sender: string) =>
      simnet.callPublicFn("flash-loan-v1", fn, args, sender);

    // Default: callback not allowed.
    expect(flashLoan(1_000_000n, wallet1, FLASH_CALLBACK).result).toBeErr(
      Cl.uint(110000)
    );

    // Non-governance setters.
    expect(
      call(
        "set-allowed-contract",
        [Cl.contractPrincipal(deployer, FLASH_CALLBACK)],
        wallet1
      ).result
    ).toBeErr(Cl.uint(110001));
    expect(
      call(
        "remove-allowed-contract",
        [Cl.contractPrincipal(deployer, FLASH_CALLBACK)],
        wallet1
      ).result
    ).toBeErr(Cl.uint(110001));
    expect(call("update-fee", [Cl.uint(1n)], wallet1).result).toBeErr(
      Cl.uint(110001)
    );
    expect(
      call("update-allow-any-contract", [Cl.bool(true)], wallet1).result
    ).toBeErr(Cl.uint(110001));

    // Fee above max-fee (1e8).
    expect(call("update-fee", [Cl.uint(100_000_001n)], deployer).result).toBeErr(
      Cl.uint(110002)
    );
    expect(call("update-fee", [Cl.uint(100_000_000n)], deployer).result).toBeOk(
      Cl.bool(true)
    );
    expect(call("update-fee", [Cl.uint(10_000n)], deployer).result).toBeOk(
      Cl.bool(true)
    );

    deposit(1_000_000_000n, wallet1);

    // allow-any flag makes the unlisted callback pass.
    expect(
      call("update-allow-any-contract", [Cl.bool(true)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(boolOf("flash-loan-v1", "is-contract-allowed", [Cl.contractPrincipal(deployer, FLASH_CALLBACK)])).toBe(
      true
    );
    expect(flashLoan(1_000_000n, wallet2, FLASH_CALLBACK).result).toBeOk(
      Cl.bool(true)
    );

    // Turning allow-any off restores gating.
    expect(
      call("update-allow-any-contract", [Cl.bool(false)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(boolOf("flash-loan-v1", "is-contract-allowed", [Cl.contractPrincipal(deployer, FLASH_CALLBACK)])).toBe(
      false
    );
    expect(flashLoan(1_000_000n, wallet2, FLASH_CALLBACK).result).toBeErr(
      Cl.uint(110000)
    );

    // Explicit allow and remove.
    expect(
      call(
        "set-allowed-contract",
        [Cl.contractPrincipal(deployer, FLASH_CALLBACK)],
        deployer
      ).result
    ).toBeOk(Cl.bool(true));
    expect(boolOf("flash-loan-v1", "is-contract-allowed", [Cl.contractPrincipal(deployer, FLASH_CALLBACK)])).toBe(
      true
    );
    expect(
      call(
        "remove-allowed-contract",
        [Cl.contractPrincipal(deployer, FLASH_CALLBACK)],
        deployer
      ).result
    ).toBeOk(Cl.bool(true));
    expect(flashLoan(1_000_000n, wallet2, FLASH_CALLBACK).result).toBeErr(
      Cl.uint(110000)
    );
  });

  it("native STX flash loan moves STX both ways and pays the fee to governance; state-v1 balance returns to pre-loan", () => {
    const LP = wallet1;
    const CALLER = wallet2;
    allowFlashCallback();
    deposit(1_000_000_000n, LP);

    const state0 = stxBalance(STATE);
    expect(state0).toBe(1_000_001_000n);
    const gov0 = stxBalance(deployer);
    const caller0 = stxBalance(CALLER);

    const amount = 100_000_000n; // 100 STX
    const fee = ceilFee(amount);
    expect(fee).toBe(10_000n);

    const res = flashLoan(amount, CALLER, FLASH_CALLBACK);
    expect(res.result).toBeOk(Cl.bool(true));

    // Principal returned; fee went to governance (deployer), not state-v1.
    expect(stxBalance(STATE)).toBe(state0);
    expect(stxBalance(deployer)).toBe(gov0 + fee);
    expect(stxBalance(CALLER)).toBe(caller0 - fee);

    const loan = printByAction(res, "flash-loan");
    expect(loan["amount"].value).toBe(amount);
    expect(loan["fee"].value).toBe(fee);
    expect(loan["caller"].value).toBe(CALLER);
    expect(loan["contract"].value).toBe(`${deployer}.${FLASH_CALLBACK}`);

    // During the callback the caller already holds the loan amount.
    const cb = printByAction(res, "flash-loan-callback");
    expect(cb["amount"].value).toBe(amount);
    expect(cb["fee"].value).toBe(fee);
    expect(cb["caller"].value).toBe(CALLER);
    expect(cb["user-balance"].value.value).toBe(caller0 + amount);
  });

  it("flash loan fee rounds up to the exact one-unit ceil", () => {
    const LP = wallet1;
    const CALLER = wallet2;
    allowFlashCallback();
    deposit(1_000_000_000n, LP);

    const cases: Array<{ amount: bigint; fee: bigint }> = [
      { amount: 10_000n, fee: 1n }, // 10000 * 10000 / 1e8 = 1 exact
      { amount: 1n, fee: 1n }, // ceil(1 * 10000 / 1e8) = 1
      { amount: 10_001n, fee: 2n }, // ceil(1.0001) = 2
      { amount: 999_999n, fee: 100n }, // ceil(99.9999) = 100
    ];

    for (const c of cases) {
      const state0 = stxBalance(STATE);
      const gov0 = stxBalance(deployer);
      const caller0 = stxBalance(CALLER);
      const res = flashLoan(c.amount, CALLER, FLASH_CALLBACK);
      expect(res.result, `flash loan ${c.amount}`).toBeOk(Cl.bool(true));
      expect(stxBalance(STATE), `state balance for ${c.amount}`).toBe(state0);
      expect(stxBalance(deployer), `fee for ${c.amount}`).toBe(gov0 + c.fee);
      expect(stxBalance(CALLER), `caller balance for ${c.amount}`).toBe(
        caller0 - c.fee
      );
      expect(printByAction(res, "flash-loan")["fee"].value).toBe(c.fee);
    }
  });

  it("update-fee to zero charges no fee and moves no STX", () => {
    const LP = wallet1;
    const CALLER = wallet2;
    allowFlashCallback();
    deposit(1_000_000_000n, LP);

    const setZero = simnet.callPublicFn(
      "flash-loan-v1",
      "update-fee",
      [Cl.uint(0)],
      deployer
    );
    expect(setZero.result).toBeOk(Cl.bool(true));

    const state0 = stxBalance(STATE);
    const gov0 = stxBalance(deployer);
    const caller0 = stxBalance(CALLER);
    const res = flashLoan(100_000_000n, CALLER, FLASH_CALLBACK);
    expect(res.result).toBeOk(Cl.bool(true));
    expect(printByAction(res, "flash-loan")["fee"].value).toBe(0n);
    expect(stxBalance(STATE)).toBe(state0);
    expect(stxBalance(deployer)).toBe(gov0);
    expect(stxBalance(CALLER)).toBe(caller0);
  });

  it("flash loan with insufficient state-v1 STX aborts with u1", () => {
    allowFlashCallback();
    const stateBal = stxBalance(STATE);
    expect(stateBal).toBe(1000n); // init dust only
    const res = flashLoan(stateBal + 1n, wallet1, FLASH_CALLBACK);
    expect(res.result).toBeErr(Cl.uint(1));
    expect(stxBalance(STATE)).toBe(stateBal);
  });

  it("a failed callback returns its error and rolls back all STX movement", () => {
    const LP = wallet1;
    const CALLER = wallet2;
    allowFlashCallback();
    deposit(1_000_000_000n, LP);
    setFlashCallbackResult(Cl.error(Cl.uint(2000)));

    const state0 = stxBalance(STATE);
    const gov0 = stxBalance(deployer);
    const caller0 = stxBalance(CALLER);
    const res = flashLoan(100_000_000n, CALLER, FLASH_CALLBACK);
    expect(res.result).toBeErr(Cl.uint(2000));
    expect(stxBalance(STATE)).toBe(state0);
    expect(stxBalance(deployer)).toBe(gov0);
    expect(stxBalance(CALLER)).toBe(caller0);
  });

  it("a caller with no STX to pay the fee fails the fee transfer with u1 and rolls back", () => {
    const LP = wallet1;
    const CALLER = wallet3;
    allowFlashCallback();
    deposit(1_000_000_000n, LP);

    // Drain the caller's full STX balance to another account.
    const bal = stxBalance(CALLER);
    const drain = simnet.callPublicFn(
      "stx-sip010",
      "transfer",
      [Cl.uint(bal), Cl.principal(CALLER), Cl.principal(wallet1), Cl.none()],
      CALLER
    );
    expect(drain.result).toBeOk(Cl.bool(true));
    expect(stxBalance(CALLER)).toBe(0n);

    const state0 = stxBalance(STATE);
    const gov0 = stxBalance(deployer);
    // Loan 10,000 raw STX: fee is 1; after borrow + repay the caller has 0.
    const res = flashLoan(10_000n, CALLER, FLASH_CALLBACK);
    expect(res.result).toBeErr(Cl.uint(1));
    expect(stxBalance(CALLER)).toBe(0n);
    expect(stxBalance(STATE)).toBe(state0);
    expect(stxBalance(deployer)).toBe(gov0);
  });

  it("flash-loan liquidation: mock-liquidator-with-flash-loan liquidates an unhealthy sBTC position with STX liquidity", async () => {
    const LP = wallet4;
    const BORROWER = wallet1;
    const HARNESS = wallet5;

    deposit(100_000_000_000n, LP); // 100,000 STX
    setInterestAccrual(false);
    mintSbtc(10_000_000n, BORROWER); // 0.1 BTC = $6,000
    addCollateral(SBTC, 10_000_000n, BORROWER);
    const BORROW_AMT = 10_000_000_000n; // 10,000 STX = $2,500
    borrow(BORROW_AMT, BORROWER);

    const stateBefore = stxBalance(STATE);
    expect(stateBefore).toBe(100_000_001_000n - BORROW_AMT);

    // Drop sBTC to $30,000 so the position is unhealthy and has bad debt.
    await set_price(SBTC, 30_000n, deployer);

    const allowed = simnet.callPublicFn(
      "flash-loan-v1",
      "set-allowed-contract",
      [Cl.contractPrincipal(deployer, FLASH_LIQUIDATOR)],
      deployer
    );
    expect(allowed.result).toBeOk(Cl.bool(true));

    advance(6); // MINIMUM_LIQUIDATION-BLOCK-GAP

    const REQ = 10_000_000_000n;
    const liqData = simnet.callReadOnlyFn(
      "liquidator-v1",
      "get-liquidation-data",
      [
        Cl.principal(BORROWER),
        Cl.contractPrincipal(deployer, SBTC),
        Cl.uint(REQ),
        Cl.uint(25_000_000n), // STX $0.25
        Cl.list([Cl.uint(3_000_000_000_000n)]), // sBTC $30,000
      ],
      deployer
    ).result as any;
    expect(liqData.type).toBe("ok");
    const repayTokens = liqData.value.value["repay-amount-tokens"].value as bigint;
    expect(repayTokens).toBe(7_719_298_244n);

    const flashFee = ceilFee(repayTokens);
    expect(flashFee).toBe(771_930n);

    // The mock liquidator is funded with what liquidation will pull plus the flash fee;
    // the flash loan principal is transferred to it, spent by liquidation, and must still
    // be returned from the liquidator contract's own STX.
    const liquidatorContract = `${deployer}.${FLASH_LIQUIDATOR}`;
    const prefund = repayTokens + flashFee;
    expect(prefund).toBe(7_720_070_174n);
    simnet.transferSTX(prefund, liquidatorContract, deployer);

    const stateBeforeLiq = stxBalance(STATE);
    const govBefore = stxBalance(deployer);
    const sbtcBefore = tokenBalance(SBTC, STATE);

    const res = simnet.callPublicFn(
      FLASH_LIQUIDATOR,
      "liquidate-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.principal(BORROWER),
        Cl.uint(REQ),
        Cl.uint(repayTokens),
        Cl.uint(1n),
        Cl.contractPrincipal(deployer, FLASH_LIQUIDATOR),
      ],
      HARNESS
    );
    expect(res.result).toBeOk(Cl.bool(true));

    // Liquidation brought repayTokens into state-v1; flash loan principal returned,
    // fee moved to governance, and the mock contract ends at zero STX.
    expect(stxBalance(STATE)).toBe(stateBeforeLiq + repayTokens);
    expect(stxBalance(deployer)).toBe(govBefore + flashFee);
    expect(stxBalance(liquidatorContract)).toBe(0n);

    const seized = sbtcBefore - tokenBalance(SBTC, STATE);
    expect(seized).toBeGreaterThan(0n);
    expect(tokenBalance(SBTC, liquidatorContract)).toBe(seized);
    expect(tokenBalance(SBTC, STATE)).toBe(sbtcBefore - seized);

    const flashEv = printByAction(res, "flash-loan");
    expect(flashEv["amount"].value).toBe(repayTokens);
    expect(flashEv["amount"].value).toBe(7_719_298_244n);
    expect(flashEv["fee"].value).toBe(flashFee);
    expect(flashEv["fee"].value).toBe(771_930n);
    expect(flashEv["caller"].value).toBe(liquidatorContract);
  });
});

describe("staking: lifecycle and validation", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("initialize(min-stake 0) and stake LP tokens earned from a STX deposit", () => {
    const LP = wallet1;
    const DEP = 1_000_000_000n;
    deposit(DEP, LP);
    expect(lpTokenBalance(LP)).toBe(DEP);

    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const init = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(init.result).toBeOk(Cl.bool(true));
    expect(okUint("staking-v1", "get-total-supply")).toBe(0n);

    stake(400_000_000n, LP);
    expect(stakedLpBalance(LP)).toBe(400_000_000n);
    expect(okUint("staking-v1", "get-total-supply")).toBe(400_000_000n);
    expect(activeStaked()).toBe(400_000_000n);
    expect(totalStakedLp()).toBe(400_000_000n);
    expect(lpTokenBalance(LP)).toBe(600_000_000n);
    expect(lpTokenBalance(STAKING)).toBe(400_000_000n);

    // A second stake adds to the same accounting.
    stake(100_000_000n, LP);
    expect(stakedLpBalance(LP)).toBe(500_000_000n);
    expect(activeStaked()).toBe(500_000_000n);
    expect(lpTokenBalance(LP)).toBe(500_000_000n);
    expect(lpTokenBalance(STAKING)).toBe(500_000_000n);
  });

  it("initialize guards: non-deployer is u60013 and double initialize is u60011", () => {
    const nonDeployer = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      wallet1
    );
    expect(nonDeployer.result).toBeErr(Cl.uint(60013));

    const first = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(first.result).toBeOk(Cl.bool(true));

    const second = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(second.result).toBeErr(Cl.uint(60011));
  });

  it("stake validation: uninitialized u60012, zero u60005, disabled u60009, over-balance fails", () => {
    const LP = wallet1;
    const DEP = 1_000_000_000n;
    deposit(DEP, LP);

    // Not initialized yet (staking-v1 initialize was never called).
    const uninit = simnet.callPublicFn(
      "staking-v1",
      "stake",
      [Cl.uint(100n)],
      LP
    );
    expect(uninit.result).toBeErr(Cl.uint(60012));

    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const init = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(init.result).toBeOk(Cl.bool(true));

    const zero = simnet.callPublicFn(
      "staking-v1",
      "stake",
      [Cl.uint(0)],
      LP
    );
    expect(zero.result).toBeErr(Cl.uint(60005));

    setStakingEnabled(false);
    const disabled = simnet.callPublicFn(
      "staking-v1",
      "stake",
      [Cl.uint(100n)],
      LP
    );
    expect(disabled.result).toBeErr(Cl.uint(60009));

    setStakingEnabled(true);
    const over = simnet.callPublicFn(
      "staking-v1",
      "stake",
      [Cl.uint(DEP + 1n)],
      LP
    );
    expect(over.result).toBeErr(Cl.uint(1));
    expect(stakedLpBalance(LP)).toBe(0n);
  });

  it("initiate-unstake creates index 0, honors the finalization period, and finalize returns LP tokens", () => {
    const LP = wallet1;
    deposit(1_000_000_000n, LP);
    const period = simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    expect(period.result).toBeOk(Cl.bool(true));
    const init = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(init.result).toBeOk(Cl.bool(true));
    stake(400_000_000n, LP);

    const initTx = simnet.callPublicFn(
      "staking-v1",
      "initiate-unstake",
      [Cl.uint(400_000_000n)],
      LP
    );
    expect(initTx.result).toBeOk(Cl.uint(0));
    expect(lpTokenBalance(LP)).toBe(600_000_000n);
    expect(stakedLpBalance(LP)).toBe(0n);
    expect(activeStaked()).toBe(0n);
    expect(totalStakedLp()).toBe(400_000_000n);

    const w = withdrawalOf(LP, 0);
    expect(w).not.toBeNull();
    expect(w.value["withdrawal-shares"]).toEqual(Cl.uint(400_000_000n));
    const finalizationAt = w.value["finalization-at"].value as bigint;
    expect(finalizationAt).toBe(BigInt(simnet.stacksBlockHeight) + 4n);

    // Early finalize fails with u60004.
    const early = simnet.callPublicFn(
      "staking-v1",
      "finalize-unstake",
      [Cl.uint(0)],
      LP
    );
    expect(early.result).toBeErr(Cl.uint(60004));

    // Advance so the finalize tx lands exactly on the finalization block.
    const now = BigInt(simnet.stacksBlockHeight);
    const blocks = Number(finalizationAt - now - 1n);
    expect(blocks).toBeGreaterThanOrEqual(0);
    advance(blocks);
    finalizeUnstake(0, LP);

    expect(lpTokenBalance(LP)).toBe(1_000_000_000n);
    expect(lpTokenBalance(STAKING)).toBe(0n);
    expect(activeStaked()).toBe(0n);
    expect(totalStakedLp()).toBe(0n);
    expect(withdrawalOf(LP, 0)).toBeNull();
  });

  it("unstake validation: zero u60006, over-balance u60002, missing withdrawal u60003", () => {
    const LP = wallet1;
    deposit(1_000_000_000n, LP);
    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const init = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(init.result).toBeOk(Cl.bool(true));
    stake(400_000_000n, LP);

    const zero = simnet.callPublicFn(
      "staking-v1",
      "initiate-unstake",
      [Cl.uint(0)],
      LP
    );
    expect(zero.result).toBeErr(Cl.uint(60006));

    const over = simnet.callPublicFn(
      "staking-v1",
      "initiate-unstake",
      [Cl.uint(400_000_001n)],
      LP
    );
    expect(over.result).toBeErr(Cl.uint(60002));

    const missing = simnet.callPublicFn(
      "staking-v1",
      "finalize-unstake",
      [Cl.uint(0)],
      LP
    );
    expect(missing.result).toBeErr(Cl.uint(60003));

    // After one valid withdrawal at index 0, index 1 is still missing.
    const ok0 = simnet.callPublicFn(
      "staking-v1",
      "initiate-unstake",
      [Cl.uint(100_000_000n)],
      LP
    );
    expect(ok0.result).toBeOk(Cl.uint(0));
    const missing1 = simnet.callPublicFn(
      "staking-v1",
      "finalize-unstake",
      [Cl.uint(1)],
      LP
    );
    expect(missing1.result).toBeErr(Cl.uint(60003));
  });
});

describe("staking: interest routing, exit pricing and slashing", () => {
  beforeEach(() => {
    baseSetup({ protocolReservePercentage: 25_000_000n });
  });

  it("repay routes interest to staked and protocol parts, mints LP to staking, and increases active accounting", () => {
    const LP = wallet1;
    const BORROWER = wallet2;
    const DEP = 10_000_000_000n; // 10,000 STX
    const STAKE = 5_000_000_000n;
    const BORROW = 5_000_000_000n;

    // Configure the staking reward curve explicitly: 40% base reward with
    // negative slopes, so the staker share is materially non-zero at ~50% staked.
    setStakingRewardParams(-40_000_000n, -60_000_000n, 70_000_000n, 40_000_000n);
    const rewardParams = ro("staking-reward-v1", "get-reward-params").value;
    expect(rewardParams["slope-1"].value).toBe(-40_000_000n);
    expect(rewardParams["slope-2"].value).toBe(-60_000_000n);
    expect(rewardParams["staked-kink"].value).toBe(70_000_000n);
    expect(rewardParams["base-reward"].value).toBe(40_000_000n);

    deposit(DEP, LP);
    const init = simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    expect(init.result).toBeOk(Cl.bool(true));
    const stInit = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(stInit.result).toBeOk(Cl.bool(true));
    stake(STAKE, LP);

    mintSbtc(100_000_000n, BORROWER); // 1 BTC
    addCollateral(SBTC, 100_000_000n, BORROWER);
    borrow(BORROW, BORROWER);

    const lpBefore = lpParams();
    expect(lpBefore.totalAssets).toBe(10_000_001_000n);
    expect(lpBefore.totalShares).toBe(10_000_001_000n);
    const stakingLpBefore = lpTokenBalance(STAKING);
    expect(stakingLpBefore).toBe(STAKE);
    const borrowableBefore = borrowableBalance();
    expect(borrowableBefore).toBe(5_000_001_000n);
    const reserveBefore = reserveBalance();
    expect(reserveBefore).toBe(0n);
    const rewardPct = okUint(
      "staking-reward-v1",
      "calculate-staking-reward-percentage",
      [Cl.uint(activeStaked())]
    );
    expect(rewardPct).toBeGreaterThan(10_000_000n);

    advance(100);
    const repayRes = repay(10_000_000_000n, BORROWER);

    // The accrue-interest helper is read-only, so its print is not emitted in the
    // tx receipt; the repay event carries the total repaid, and the protocol reserve
    // delta carries the protocol slice.
    const repayEv = printByAction(repayRes, "repay");
    const totalRepaid = repayEv["assets"].value as bigint;
    const totalInterest = totalRepaid - BORROW;
    expect(totalInterest).toBeGreaterThan(0n);
    const protocolInterest = reserveBalance() - reserveBefore;
    expect(protocolInterest).toBe((totalInterest * 25_000_000n) / 100_000_000n);
    const lpInterest = totalInterest - protocolInterest;
    const stakedInterest = (lpInterest * rewardPct) / 100_000_000n;
    expect(stakedInterest).toBeGreaterThan(0n);

    // Expected LP minted to staking uses the post-accrual asset params.
    const sharesAfter = lpBefore.totalShares;
    const assetsAfterAccrual = lpBefore.totalAssets + lpInterest;
    const expectedMinted = (stakedInterest * sharesAfter) / assetsAfterAccrual;
    expect(expectedMinted).toBeGreaterThan(0n);

    const incEv = printByAction(repayRes, "increase-lp-staked-balance");
    expect(incEv).toBeDefined();
    expect(incEv["amount"].value).toBe(expectedMinted);

    // LP tokens minted to staking-v1 and accounting moved together.
    const stakingLpAfter = lpTokenBalance(STAKING);
    expect(stakingLpAfter - stakingLpBefore).toBe(expectedMinted);
    expect(activeStaked()).toBe(STAKE + expectedMinted);
    expect(totalStakedLp()).toBe(STAKE + expectedMinted);

    // Open interest buckets cleared; protocol reserve got the protocol part.
    const oi = openInterest();
    expect(oi["staked-open-interest"].value).toBe(0n);
    expect(oi["lp-open-interest"].value).toBe(0n);
    expect(oi["protocol-open-interest"].value).toBe(0n);
    expect(reserveBalance() - reserveBefore).toBe(protocolInterest);

    // Conservation: total-assets grew by lpInterest; STX grew by totalInterest;
    // borrowable grew by principal + lpInterest.
    const lpAfter = lpParams();
    expect(lpAfter.totalAssets).toBe(lpBefore.totalAssets + lpInterest);
    expect(lpAfter.totalShares).toBe(lpBefore.totalShares + expectedMinted);
    expect(stxBalance(STATE)).toBe(10_000_001_000n + totalInterest);
    expect(borrowableBalance()).toBe(borrowableBefore + BORROW + lpInterest);
  });

  it("materialized exit pricing: initiate-unstake pays only materialized backing, not unmaterialized staked interest", () => {
    const LP = wallet1;
    const BORROWER = wallet2;
    const DEP = 10_000_000_000n;
    const STAKE = 5_000_000_000n;

    deposit(DEP, LP);
    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const stInit = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(stInit.result).toBeOk(Cl.bool(true));
    stake(STAKE, LP);

    mintSbtc(100_000_000n, BORROWER);
    addCollateral(SBTC, 100_000_000n, BORROWER);
    borrow(5_000_000_000n, BORROWER);

    advance(100);
    const rec = simnet.callPublicFn(
      "staking-v1",
      "reconcile-lp-token-balance",
      [],
      deployer
    );
    expect(rec.result).toBeOk(Cl.bool(true));
    setInterestAccrual(false);

    const pendingStaked = openInterest()["staked-open-interest"].value as bigint;
    expect(pendingStaked).toBeGreaterThan(0n);
    const active = activeStaked();
    expect(active).toBe(STAKE);
    const effective = effectiveStakedLp();
    expect(effective).toBeGreaterThan(active);

    // Materialized conversion floors: active == supply, so stake shares map to stake LP.
    expect(
      bareUint("staking-v1", "convert-to-lp-tokens", [Cl.uint(STAKE), Cl.bool(false)])
    ).toBe(STAKE);

    const effClaim = (STAKE * effective) / stakedSupply();
    expect(effClaim).toBeGreaterThan(STAKE);

    const initTx = simnet.callPublicFn(
      "staking-v1",
      "initiate-unstake",
      [Cl.uint(STAKE)],
      LP
    );
    expect(initTx.result).toBeOk(Cl.uint(0));
    const w = withdrawalOf(LP, 0);
    expect(w.value["withdrawal-shares"]).toEqual(Cl.uint(STAKE));
    expect(lpTokenBalance(LP)).toBe(DEP - STAKE);
    expect(activeStaked()).toBe(0n);
    expect(totalStakedLp()).toBe(STAKE);

    // Advance to finalization and pay out materialized backing only.
    const finalizationAt = w.value["finalization-at"].value as bigint;
    advance(
      Math.max(0, Number(finalizationAt - BigInt(simnet.stacksBlockHeight) - 1n))
    );
    finalizeUnstake(0, LP);
    expect(lpTokenBalance(LP)).toBe(DEP);
    expect(lpTokenBalance(STAKING)).toBe(0n);
    // The unmaterialized staked interest remains in open interest, unpaid.
    expect(openInterest()["staked-open-interest"].value).toBe(pendingStaked);
  });

  it("convert-to-lp-tokens floors pro-rata and never pays more than materialized backing", () => {
    const ALICE = wallet1;
    const BOB = wallet2;
    const HARNESS = wallet5;
    allowPrincipal(HARNESS);
    deposit(2n, ALICE);
    deposit(1n, BOB);
    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const stInit = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(stInit.result).toBeOk(Cl.bool(true));
    stake(2n, ALICE);
    stake(1n, BOB);
    expect(activeStaked()).toBe(3n);
    expect(stakedSupply()).toBe(3n);

    slash(1n, HARNESS);
    expect(activeStaked()).toBe(2n);
    expect(stakedSupply()).toBe(3n);

    expect(
      bareUint("staking-v1", "convert-to-lp-tokens", [Cl.uint(1n), Cl.bool(false)])
    ).toBe(0n);
    expect(
      bareUint("staking-v1", "convert-to-lp-tokens", [Cl.uint(2n), Cl.bool(false)])
    ).toBe(1n);
    expect(
      bareUint("staking-v1", "convert-to-lp-tokens", [Cl.uint(3n), Cl.bool(false)])
    ).toBe(2n);

    // Exiting 1 share floors to 0 LP tokens and leaves active backing untouched.
    const res = simnet.callPublicFn(
      "staking-v1",
      "initiate-unstake",
      [Cl.uint(1n)],
      ALICE
    );
    expect(res.result).toBeOk(Cl.uint(0));
    expect(totalStakedLp()).toBe(2n);
    expect(activeStaked()).toBe(2n);
  });

  it("slash floors the queue's share, active absorbs the remainder, and round-down bias never overcharges the queue", () => {
    const ALICE = wallet1;
    const BOB = wallet2;
    const HARNESS = wallet5;
    allowPrincipal(HARNESS);
    deposit(3n, ALICE);
    deposit(7n, BOB);
    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const stInit = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(stInit.result).toBeOk(Cl.bool(true));
    stake(3n, ALICE);
    stake(7n, BOB);
    expect(activeStaked()).toBe(10n);
    expect(stakedSupply()).toBe(10n);

    const init = simnet.callPublicFn(
      "staking-v1",
      "initiate-unstake",
      [Cl.uint(3n)],
      ALICE
    );
    expect(init.result).toBeOk(Cl.uint(0));
    expect(activeStaked()).toBe(7n);
    expect(totalStakedLp()).toBe(10n);

    slash(5n, HARNESS);
    // floor(5 * 3 / 10) = 1 from the queue; active takes 4.
    expect(totalStakedLp()).toBe(5n);
    expect(activeStaked()).toBe(3n);
    // Queue is total - active = 2.
    expect(totalStakedLp() - activeStaked()).toBe(2n);

    slash(1n, HARNESS);
    // floor(1 * 2 / 5) = 0 from the queue; active takes the whole unit.
    expect(totalStakedLp()).toBe(4n);
    expect(activeStaked()).toBe(2n);
    expect(totalStakedLp() - activeStaked()).toBe(2n);
  });

  it("wipe-out latch requires both active and queue zero (97356); after wipe increase-lp-staked-balance is skipped", () => {
    const LP = wallet1;
    const OTHER = wallet6;
    const HARNESS = wallet5;
    allowPrincipal(HARNESS);
    deposit(1_000n, LP);
    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const stInit = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(stInit.result).toBeOk(Cl.bool(true));
    stake(1_000n, LP);
    const init = simnet.callPublicFn(
      "staking-v1",
      "initiate-unstake",
      [Cl.uint(400n)],
      LP
    );
    expect(init.result).toBeOk(Cl.uint(0));
    expect(activeStaked()).toBe(600n);
    expect(totalStakedLp()).toBe(1_000n);

    // Slash 999: floor(999 * 400 / 1000) = 399 from queue, 600 from active.
    // Active hits zero while the queue still holds 1, so the latch must not fire.
    slash(999n, HARNESS);
    expect(activeStaked()).toBe(0n);
    expect(totalStakedLp()).toBe(1n);
    expect(totalStakedLp() - activeStaked()).toBe(1n);
    expect(boolOf("staking-v1", "is-staking-wiped-out")).toBe(false);

    // Stake stays shut while active is zero but others hold shares/queue.
    const stakeBlocked = simnet.callPublicFn(
      "staking-v1",
      "stake",
      [Cl.uint(1n)],
      OTHER
    );
    expect(stakeBlocked.result).toBeErr(Cl.uint(60010));

    // Slash the last queued unit: both buckets zero -> latch fires.
    slash(1n, HARNESS);
    expect(activeStaked()).toBe(0n);
    expect(totalStakedLp()).toBe(0n);
    expect(boolOf("staking-v1", "is-staking-wiped-out")).toBe(true);

    // increase-lp-staked-balance is accepted but skipped after a wipe.
    const lpBefore = lpTokenBalance(STAKING);
    const inc = simnet.callPublicFn(
      "staking-v1",
      "increase-lp-staked-balance",
      [Cl.uint(123n)],
      HARNESS
    );
    expect(inc.result).toBeOk(Cl.bool(true));
    expect(printByAction(inc, "increase-lp-staked-balance-skipped-wiped")).toBeDefined();
    expect(activeStaked()).toBe(0n);
    expect(totalStakedLp()).toBe(0n);
    expect(lpTokenBalance(STAKING)).toBe(lpBefore);
  });

  it("slash above the accounted total clamps to total and latches on a full drain", () => {
    const LP = wallet1;
    const HARNESS = wallet5;
    allowPrincipal(HARNESS);
    deposit(1_000n, LP);
    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const stInit = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(stInit.result).toBeOk(Cl.bool(true));
    stake(1_000n, LP);
    expect(totalStakedLp()).toBe(1_000n);

    slash(2_000n, HARNESS);
    expect(activeStaked()).toBe(0n);
    expect(totalStakedLp()).toBe(0n);
    expect(boolOf("staking-v1", "is-staking-wiped-out")).toBe(true);
  });

  it("slash above the accounted total with a queued claim clamps to total, not active", () => {
    const LP = wallet1;
    const HARNESS = wallet5;
    allowPrincipal(HARNESS);
    deposit(1_500n, LP);
    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const stInit = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(stInit.result).toBeOk(Cl.bool(true));
    stake(1_500n, LP);
    const init = simnet.callPublicFn(
      "staking-v1",
      "initiate-unstake",
      [Cl.uint(500n)],
      LP
    );
    expect(init.result).toBeOk(Cl.uint(0));
    expect(activeStaked()).toBe(1_000n);
    expect(totalStakedLp()).toBe(1_500n);

    // A clamp to active (1,000) would leave residue; clamping to total (1,500)
    // drains floor(1500*500/1500)=500 from the queue and 1,000 from active.
    slash(2_500n, HARNESS);
    expect(activeStaked()).toBe(0n);
    expect(totalStakedLp()).toBe(0n);
    expect(boolOf("staking-v1", "is-staking-wiped-out")).toBe(true);
  });

  it("a pre-wipe withdrawal finalizes at zero and succeeds after a wipe (queue aggregate is zeroed)", () => {
    const LP = wallet1;
    const HARNESS = wallet5;
    allowPrincipal(HARNESS);
    deposit(1_000_000n, LP);
    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const stInit = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(stInit.result).toBeOk(Cl.bool(true));
    stake(1_000_000n, LP);
    const init = simnet.callPublicFn(
      "staking-v1",
      "initiate-unstake",
      [Cl.uint(999_000n)],
      LP
    );
    expect(init.result).toBeOk(Cl.uint(0));
    const w = withdrawalOf(LP, 0);
    expect(w).not.toBeNull();
    const finalizationAt = w.value["finalization-at"].value as bigint;

    slash(1_000_000n, HARNESS);
    expect(activeStaked()).toBe(0n);
    expect(totalStakedLp()).toBe(0n);
    expect(boolOf("staking-v1", "is-staking-wiped-out")).toBe(true);

    // The withdrawal record still exists, but the wipe zeroed the aggregate queue,
    // so finalize takes the wiped branch (empty queue asserts hold) and pays zero.
    expect(totalStakedLp()).toBe(0n);
    const lpBefore = lpTokenBalance(LP);
    advance(
      Math.max(0, Number(finalizationAt - BigInt(simnet.stacksBlockHeight) - 1n))
    );
    finalizeUnstake(0, LP);
    expect(lpTokenBalance(LP)).toBe(lpBefore);
    expect(withdrawalOf(LP, 0)).toBeNull();
    expect(boolOf("staking-v1", "is-staking-wiped-out")).toBe(true);
  });

  it("bad-debt liquidation slashes staked LP and reaches a full wipe on the STX market", async () => {
    const LP = wallet1;
    const BORROWER = wallet2;
    const LIQ = wallet3;

    // protocolReservePercentage is 25% from the describe setup.
    const DEP = 100_000_000_000n; // 100,000 STX
    const STAKE = 50_000_000_000n;
    const BORROW = 90_000_000_000n; // 90,000 STX = $22,500 at $0.25

    deposit(DEP, LP);
    simnet.callPublicFn(
      "staking-v1",
      "update-withdrawal-finalization-period",
      [Cl.uint(4)],
      deployer
    );
    const stInit = simnet.callPublicFn(
      "staking-v1",
      "initialize",
      [Cl.some(Cl.uint(0))],
      deployer
    );
    expect(stInit.result).toBeOk(Cl.bool(true));
    stake(STAKE, LP);
    expect(activeStaked()).toBe(STAKE);

    setInterestAccrual(false);
    mintSbtc(100_000_000n, BORROWER); // 1 BTC = $60,000
    addCollateral(SBTC, 100_000_000n, BORROWER);
    borrow(BORROW, BORROWER);

    // Crash sBTC to $1,000 -> collateral value $1,000 vs $22,500 debt: bad debt.
    await set_price(SBTC, 1_000n, deployer);
    advance(6); // MINIMUM_LIQUIDATION-BLOCK-GAP

    const REQ = 100_000_000_000n;
    const stateBefore = stxBalance(STATE);
    const res = simnet.callPublicFn(
      "liquidator-v1",
      "liquidate-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.contractPrincipal(deployer, SBTC),
        Cl.principal(BORROWER),
        Cl.uint(REQ),
        Cl.uint(0),
      ],
      LIQ
    );
    expect(res.result).toBeOk(Cl.bool(true));

    const socialized = printByAction(res, "socialized-bad-debt");
    expect(socialized).toBeDefined();
    const burned = socialized["burned-staking-lp-tokens"].value as bigint;
    expect(burned).toBe(STAKE);

    expect(activeStaked()).toBe(0n);
    expect(totalStakedLp()).toBe(0n);
    expect(boolOf("staking-v1", "is-staking-wiped-out")).toBe(true);
    expect(boolOf("state-v1", "is-staking-enabled")).toBe(false);
    expect(lpTokenBalance(STAKING)).toBe(0n);
    expect(lpTokenBalance(LP)).toBe(DEP - STAKE); // unstaked half untouched

    // The liquidation pulled repayment from the liquidator into state-v1.
    expect(stxBalance(STATE)).toBeGreaterThan(stateBefore);
  });
});
