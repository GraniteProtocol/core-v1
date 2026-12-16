import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  MARKET,
  MARKET_PRICE,
  SBTC,
  SBTC_PRICE,
  SIX_DECIMALS,
  STATE,
  WIDE_CAP,
  accounts,
  addCollateral,
  advance,
  baseSetup,
  borrow,
  borrowableBalance,
  capBucket,
  debtParams,
  deployer,
  deposit,
  freeLiquidity,
  initStaking,
  lpParams,
  lpTokenBalance,
  mintSbtc,
  redeem,
  removeCollateral,
  repay,
  reserveBalance,
  setCaps,
  setFixedPrice,
  stake,
  stxBalance,
  tryBorrow,
  tryDeposit,
  tryRepay,
  tryWithdraw,
  withdraw,
  wallet1,
  wallet2,
  wallet3,
  wallet4,
  wallet5,
  wallet6,
  wallet8,
} from "./helpers.ts";
import {
  MINIMUM_INITIAL_DEPOSIT,
  NULL_ADDRESS,
  initialize_ir,
  initialize_staking_reward,
  set_allowed_contracts,
  set_asset_cap,
  update_supported_collateral,
} from "../tests/utils.ts";
import { init_pyth, set_pyth_time_delta } from "../tests/pyth.ts";

const ONE_12 = 1_000_000_000_000n;
const ONE_8 = 100_000_000n;
const SECONDS_IN_YEAR = 31_536_000n;
const MAX_UTILIZATION = 10_000_000_000_000n;
const MAX_U128 = (1n << 128n) - 1n;
const ONE_STX = SIX_DECIMALS;
const ONE_BTC = 100_000_000n;
const ONE_STX_PRICE = MARKET_PRICE;
const GOVERNOR = wallet6;

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

const ro = (contract: string, fn: string, args: any[] = []) =>
  simnet.callReadOnlyFn(contract, fn, args, deployer).result as any;

const unwrapUint = (r: any): bigint => {
  const value = r?.value;
  if (typeof value === "bigint") return value;
  if (value && typeof value.value === "bigint") return value.value as bigint;
  throw new Error(`unexpected uint result: ${JSON.stringify(r)}`);
};

const tryRedeem = (shares: bigint, user: string) =>
  simnet.callPublicFn(
    "liquidity-provider-v1",
    "redeem",
    [Cl.uint(shares), Cl.principal(user)],
    user
  );

const depositTo = (
  amount: bigint,
  caller: string,
  recipient: string
): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn(
    "liquidity-provider-v1",
    "deposit",
    [Cl.uint(amount), Cl.principal(recipient)],
    caller
  );
  expect(res.result, `deposit ${amount} by ${caller} to ${recipient}`).toBeOk(
    Cl.bool(true)
  );
  return res;
};

const readOpenInterest = () => {
  const v = ro("state-v1", "get-open-interest").value;
  return {
    lp: v["lp-open-interest"].value as bigint,
    staked: v["staked-open-interest"].value as bigint,
    protocol: v["protocol-open-interest"].value as bigint,
  };
};

const totalOpenInterest = () => {
  const oi = readOpenInterest();
  return oi.lp + oi.staked + oi.protocol;
};

const readAccrueParams = () => {
  const raw = ro("state-v1", "get-accrue-interest-params");
  const v = raw.value.value;
  return {
    lastAccrued: v["last-accrued-block-time"].value as bigint,
    lpOpenInterest: v["lp-interest"].value as bigint,
    stakedOpenInterest: v["staked-interest"].value as bigint,
    protocolOpenInterest: v["protocol-interest"].value as bigint,
    protocolReservePercentage: v["protocol-reserve-percentage"].value as bigint,
    totalAssets: v["total-assets"].value as bigint,
  };
};

const readIrParams = () => {
  const v = ro("linear-kinked-ir-v1", "get-ir-params").value;
  return {
    slope1: v["ir-slope-1"].value as bigint,
    slope2: v["ir-slope-2"].value as bigint,
    kink: v["utilization-kink"].value as bigint,
    base: v["base-ir"].value as bigint,
  };
};

const getIrRead = (totalAssets: bigint, openInterest: bigint): bigint =>
  unwrapUint(
    simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "get-ir",
      [Cl.uint(totalAssets), Cl.uint(openInterest)],
      deployer
    ).result
  );

const availableLiquidity = (): bigint =>
  unwrapUint(ro("state-v1", "available-liquidity"));

const stakingRewardPct = (): bigint => {
  const active = unwrapUint(ro("staking-v1", "get-active-staked-lp-tokens"));
  return unwrapUint(
    simnet.callReadOnlyFn(
      "staking-reward-v1",
      "calculate-staking-reward-percentage",
      [Cl.uint(active)],
      deployer
    ).result
  );
};

const debtParamsCV = () => ro("state-v1", "get-debt-params");

const mathUint = (fn: string, args: any[]): bigint => {
  const res = simnet.callReadOnlyFn("math-v1", fn, args, deployer).result;
  return unwrapUint(res);
};

const posRaw = (user: string) =>
  (ro("state-v1", "get-user-position", [Cl.principal(user)]).value.value ?? null) as any;

const posShares = (user: string): bigint => posRaw(user)["debt-shares"].value as bigint;
const posBorrowed = (user: string): bigint => posRaw(user)["borrowed-amount"].value as bigint;
const posCollaterals = (user: string): any[] => posRaw(user)["collaterals"].value as any[];

const totalBorrowedAmount = (user: string): bigint => {
  const v = ro("state-v1", "get-borrow-repay-params", [Cl.principal(user)]).value;
  return v["total-borrowed-amount"].value as bigint;
};

const currentDebtOf = (user: string): bigint =>
  mathUint("convert-to-debt-assets", [
    debtParamsCV(),
    Cl.uint(posShares(user)),
    Cl.bool(true),
  ]);

const handOverGovernance = (to: string = GOVERNOR): void => {
  const res = simnet.callPublicFn(
    "state-v1",
    "update-governance",
    [Cl.principal(to)],
    deployer
  );
  expect(res.result, "hand over governance").toBeOk(Cl.bool(true));
};

const setProtocolReserve = (pct: bigint): void => {
  const res = simnet.callPublicFn(
    "state-v1",
    "set-protocol-reserve-percentage",
    [Cl.uint(pct)],
    deployer
  );
  expect(res.result, "set protocol reserve percentage").toBeOk(Cl.bool(true));
};

const updateIrParams = (
  slope1: bigint,
  slope2: bigint,
  kink: bigint,
  base: bigint,
  caller: string
): void => {
  const res = simnet.callPublicFn(
    "linear-kinked-ir-v1",
    "update-ir-params",
    [Cl.uint(slope1), Cl.uint(slope2), Cl.uint(kink), Cl.uint(base)],
    caller
  );
  expect(res.result, "update-ir-params").toBeOk(Cl.bool(true));
};

const freezeInterestAccrual = (): void => {
  handOverGovernance();
  updateIrParams(0n, 0n, 700_000_000_000n, 0n, GOVERNOR);
};

const findPrint = (res: any, action: string): any =>
  res.events
    .map((e: any) => e.data?.value?.value)
    .find((v: any) => v?.["action"]?.value === action);

const stxTransferEvents = (res: any): any[] =>
  res.events.filter((e: any) => e.event === "stx_transfer_event");

const setupWithoutInitialize = (): void => {
  init_pyth(deployer);
  set_pyth_time_delta(7200, deployer);
  set_allowed_contracts(deployer);
  set_asset_cap(deployer, WIDE_CAP);
  initialize_ir(deployer);
  initialize_staking_reward(deployer);
  update_supported_collateral(
    SBTC,
    50_000_000,
    65_000_000,
    10_000_000,
    8,
    deployer
  );
  setFixedPrice(MARKET, MARKET_PRICE);
  setFixedPrice(SBTC, SBTC_PRICE);
};

// Mirrors linear-kinked-ir-v1 / math-v1 integer arithmetic exactly.
const divideRoundUp = (numerator: bigint, denominator: bigint): bigint => {
  if (numerator % denominator > 0n) return 1n + numerator / denominator;
  return numerator / denominator;
};

const mul12 = (x: bigint, y: bigint): bigint => (x * y) / ONE_12;
const div12 = (x: bigint, y: bigint): bigint => (x * ONE_12 + y / 2n) / y;

const taylor6 = (x: bigint): bigint => {
  const x2 = mul12(x, x);
  const x3 = mul12(x, x2);
  const x4 = mul12(x, x3);
  const x5 = mul12(x, x4);
  const x6 = mul12(x, x5);
  return (
    ONE_12 +
    x +
    div12(x2, 2_000_000_000_000n) +
    div12(x3, 6_000_000_000_000n) +
    div12(x4, 24_000_000_000_000n) +
    div12(x5, 120_000_000_000_000n) +
    div12(x6, 720_000_000_000_000n)
  );
};

type IrParams = { slope1: bigint; slope2: bigint; kink: bigint; base: bigint };
type AccrueParams = ReturnType<typeof readAccrueParams>;
type MirrorAccrual = AccrueParams & {
  elapsed: bigint;
  util: bigint;
  rate: bigint;
  totalInterest: bigint;
  protocolPart: bigint;
  lpInterest: bigint;
  stakedInterest: bigint;
};

const irForUtilization = (ir: IrParams, util: bigint): bigint => {
  if (util === 0n) return 0n;
  if (util >= ir.kink) {
    return (
      (ir.slope2 * (util - ir.kink) + ir.slope1 * ir.kink) / ONE_12 + ir.base
    );
  }
  return (ir.slope1 * util) / ONE_12 + ir.base;
};

const mirrorAccrual = (
  pre: AccrueParams,
  elapsed: bigint,
  ir: IrParams,
  stakePct: bigint
): MirrorAccrual => {
  const open = pre.lpOpenInterest + pre.stakedOpenInterest + pre.protocolOpenInterest;
  let util = pre.totalAssets > 0n ? (open * ONE_12) / pre.totalAssets : 0n;
  if (util > MAX_UTILIZATION) util = MAX_UTILIZATION;
  const rate = irForUtilization(ir, util);
  if (elapsed === 0n) {
    return {
      ...pre,
      elapsed,
      util,
      rate,
      totalInterest: 0n,
      protocolPart: 0n,
      lpInterest: 0n,
      stakedInterest: 0n,
    };
  }
  const rt = (rate * elapsed) / SECONDS_IN_YEAR;
  const compounded = taylor6(rt);
  const factor = compounded - ONE_12;
  const totalInterest = divideRoundUp(open * factor, ONE_12);
  const protocolPart = (totalInterest * pre.protocolReservePercentage) / ONE_8;
  const lpInterest = totalInterest - protocolPart;
  const stakedInterest = (lpInterest * stakePct) / ONE_8;
  return {
    lastAccrued: pre.lastAccrued + elapsed,
    lpOpenInterest: pre.lpOpenInterest + (lpInterest - stakedInterest),
    stakedOpenInterest: pre.stakedOpenInterest + stakedInterest,
    protocolOpenInterest: pre.protocolOpenInterest + protocolPart,
    protocolReservePercentage: pre.protocolReservePercentage,
    totalAssets: pre.totalAssets + lpInterest,
    elapsed,
    util,
    rate,
    totalInterest,
    protocolPart,
    lpInterest,
    stakedInterest,
  };
};

// Accrual as triggered by a successful public call, measured from the stored
// last-accrued timestamps (so no dependence on the absolute block clock).
const expectedAccrualSince = (
  pre: AccrueParams,
  postLastAccrued: bigint,
  ir: IrParams,
  stakePct: bigint
): MirrorAccrual =>
  mirrorAccrual(pre, postLastAccrued - pre.lastAccrued, ir, stakePct);

// ---------------------------------------------------------------------------
// LP
// ---------------------------------------------------------------------------

describe("STX market token: liquidity provider", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("first deposit after initialize mints 1:1 shares, keeps dust shares at NULL, and moves native STX with an stx_transfer_event", () => {
    expect(lpParams(), "initialize seeds total assets and shares equally").toEqual({
      totalAssets: MINIMUM_INITIAL_DEPOSIT,
      totalShares: MINIMUM_INITIAL_DEPOSIT,
    });
    expect(
      lpTokenBalance(NULL_ADDRESS),
      "the initialize dust is burned to NULL"
    ).toBe(MINIMUM_INITIAL_DEPOSIT);
    expect(stxBalance(STATE), "initialize pulled native STX from deployer").toBe(
      MINIMUM_INITIAL_DEPOSIT
    );

    const caller = wallet1;
    const recipient = wallet2;
    const amount = 500_000n * ONE_STX;
    const callerBefore = stxBalance(caller);
    const stateBefore = stxBalance(STATE);

    const res = depositTo(amount, caller, recipient);

    expect(lpTokenBalance(caller), "caller receives no shares when recipient differs").toBe(0n);
    expect(lpTokenBalance(recipient), "recipient receives the minted shares").toBe(amount);
    expect(lpTokenBalance(NULL_ADDRESS), "dust shares stay at NULL").toBe(
      MINIMUM_INITIAL_DEPOSIT
    );
    expect(lpParams(), "first depositor gets 1:1 shares").toEqual({
      totalAssets: MINIMUM_INITIAL_DEPOSIT + amount,
      totalShares: MINIMUM_INITIAL_DEPOSIT + amount,
    });

    expect(stxBalance(caller), "native STX leaves the caller").toBe(callerBefore - amount);
    expect(stxBalance(STATE), "native STX lands in state-v1").toBe(stateBefore + amount);

    const transfers = stxTransferEvents(res);
    expect(transfers.length, "deposit emits one native STX transfer").toBe(1);
    expect(transfers[0].data.sender).toBe(caller);
    expect(transfers[0].data.recipient).toBe(STATE);
    expect(String(transfers[0].data.amount)).toBe(amount.toString());
  });

  it("rejects zero deposit, withdraw and redeem with ERR-INPUT-ZERO", () => {
    expect(tryDeposit(0n, wallet1).result).toBeErr(Cl.uint(10004));
    expect(tryWithdraw(0n, wallet1).result).toBeErr(Cl.uint(10004));
    expect(tryRedeem(0n, wallet1).result).toBeErr(Cl.uint(10004));
    expect(stxBalance(STATE), "failed zero calls move no STX").toBe(
      MINIMUM_INITIAL_DEPOSIT
    );
  });

  it("partial withdraw and full redeem return native STX exactly and leave pool dust", () => {
    const lp = wallet1;
    const amount = 2_000_000n * ONE_STX;
    const start = stxBalance(lp);
    deposit(amount, lp);
    expect(stxBalance(lp)).toBe(start - amount);

    const partial = 750_000n * ONE_STX;
    const stateBeforeWithdraw = stxBalance(STATE);
    const lpBeforeWithdraw = stxBalance(lp);
    withdraw(partial, lp);
    expect(stxBalance(lp), "partial withdraw pays exact STX").toBe(
      lpBeforeWithdraw + partial
    );
    expect(stxBalance(STATE), "state-v1 drops by exact STX").toBe(
      stateBeforeWithdraw - partial
    );
    expect(lpParams(), "partial withdraw burns proportional shares").toEqual({
      totalAssets: MINIMUM_INITIAL_DEPOSIT + amount - partial,
      totalShares: MINIMUM_INITIAL_DEPOSIT + amount - partial,
    });

    const remainingShares = lpTokenBalance(lp);
    expect(remainingShares).toBe(amount - partial);
    const lpBeforeRedeem = stxBalance(lp);
    redeem(remainingShares, lp);
    expect(stxBalance(lp), "full redeem returns the rest").toBe(lpBeforeRedeem + remainingShares);
    expect(lpTokenBalance(lp)).toBe(0n);
    expect(lpParams(), "only the NULL dust remains").toEqual({
      totalAssets: MINIMUM_INITIAL_DEPOSIT,
      totalShares: MINIMUM_INITIAL_DEPOSIT,
    });
    expect(lpTokenBalance(NULL_ADDRESS)).toBe(MINIMUM_INITIAL_DEPOSIT);
    expect(stxBalance(STATE), "pool left with dust only").toBe(MINIMUM_INITIAL_DEPOSIT);
    expect(stxBalance(lp), "LP round-trips its principal").toBe(start);
  });

  it("two LPs hold proportional shares and each redeems its native STX while dust remains", () => {
    const lp1 = wallet1;
    const lp2 = wallet2;
    const d1 = 1_000_000n * ONE_STX;
    const d2 = 400_000n * ONE_STX;
    const s1 = stxBalance(lp1);
    const s2 = stxBalance(lp2);

    deposit(d1, lp1);
    deposit(d2, lp2);

    expect(lpTokenBalance(lp1)).toBe(d1);
    expect(lpTokenBalance(lp2)).toBe(d2);
    expect(lpParams()).toEqual({
      totalAssets: MINIMUM_INITIAL_DEPOSIT + d1 + d2,
      totalShares: MINIMUM_INITIAL_DEPOSIT + d1 + d2,
    });

    redeem(d1, lp1);
    expect(stxBalance(lp1), "LP1 gets exactly its principal").toBe(s1);
    expect(lpParams().totalShares).toBe(MINIMUM_INITIAL_DEPOSIT + d2);

    redeem(d2, lp2);
    expect(stxBalance(lp2), "LP2 gets exactly its principal").toBe(s2);
    expect(lpParams()).toEqual({
      totalAssets: MINIMUM_INITIAL_DEPOSIT,
      totalShares: MINIMUM_INITIAL_DEPOSIT,
    });
    expect(stxBalance(STATE)).toBe(MINIMUM_INITIAL_DEPOSIT);
    expect(lpTokenBalance(NULL_ADDRESS)).toBe(MINIMUM_INITIAL_DEPOSIT);
  });

  it("accrued interest raises share value, a later deposit gets fewer shares, and redeem pays pro-rata with conservation", () => {
    const lp1 = wallet4;
    const lp2 = wallet5;
    const borrower = wallet1;
    const d1 = 100_000n * ONE_STX; // 1e11 raw
    deposit(d1, lp1);

    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    borrow(50_000n * ONE_STX, borrower); // 5e10 raw

    const pre = readAccrueParams();
    expect(pre.lpOpenInterest).toBe(50_000n * ONE_STX);
    expect(pre.totalAssets).toBe(MINIMUM_INITIAL_DEPOSIT + d1);
    const ir = readIrParams();

    advance(13); // 7100s+

    const a2 = 10_000n * ONE_STX; // 1e10 raw
    const sharesBeforeDeposit = lpParams().totalShares;
    deposit(a2, lp2);

    const post = readAccrueParams();
    const expected = expectedAccrualSince(pre, post.lastAccrued, ir, 0n);
    expect(expected.elapsed, "blocks advanced enough to accrue").toBeGreaterThanOrEqual(
      7100n
    );
    expect(expected.totalInterest, "interest accrues on the open debt").toBeGreaterThan(0n);

    expect(post.lpOpenInterest, "deposit does not alter open interest").toBe(
      expected.lpOpenInterest
    );
    expect(post.totalAssets, "deposit adds assets on top of accrued interest").toBe(
      expected.totalAssets + a2
    );
    expect(debtParams().openInterest).toBe(
      50_000n * ONE_STX + expected.totalInterest
    );
    expect(expected.totalInterest).toBe(
      expected.totalAssets - (MINIMUM_INITIAL_DEPOSIT + d1)
    );
    expect(debtParams().totalDebtShares).toBe(50_000n * ONE_STX);

    const afterDeposit = lpParams();
    const sharePrice = (afterDeposit.totalAssets * ONE_12) / afterDeposit.totalShares;
    expect(sharePrice, "share value rises above 1 after interest").toBeGreaterThan(ONE_12);

    const assetsBeforeDeposit = expected.totalAssets;
    const expectedShares2 =
      (a2 * sharesBeforeDeposit) / assetsBeforeDeposit;
    expect(lpTokenBalance(lp2), "later depositor gets fewer shares").toBe(
      expectedShares2
    );
    expect(expectedShares2).toBeLessThan(a2);
    expect(lpTokenBalance(lp1), "existing LP shares are untouched").toBe(d1);

    // Freeze so redeem's own accrual cannot move the snapshot.
    freezeInterestAccrual();
    const snap = lpParams();
    const shares2 = lpTokenBalance(lp2);
    const expectedRedeemAssets = (shares2 * snap.totalAssets) / snap.totalShares;
    const lp2Before = stxBalance(lp2);
    const stateBefore = stxBalance(STATE);

    redeem(shares2, lp2);

    expect(stxBalance(lp2), "redeem pays floor shares*assets/shares").toBe(
      lp2Before + expectedRedeemAssets
    );
    expect(stxBalance(STATE)).toBe(stateBefore - expectedRedeemAssets);
    expect(lpTokenBalance(lp2)).toBe(0n);
    expect(lpParams()).toEqual({
      totalAssets: snap.totalAssets - expectedRedeemAssets,
      totalShares: snap.totalShares - shares2,
    });

    const afterRedeem = lpParams();
    expect(freeLiquidity(), "free liquidity is state-v1's native STX balance").toBe(
      stxBalance(STATE)
    );
    expect(
      afterRedeem.totalAssets,
      "total assets equal free liquidity plus open interest while no protocol reserve exists"
    ).toBe(freeLiquidity() + debtParams().openInterest);
    expect(
      (d1 * afterRedeem.totalAssets) / afterRedeem.totalShares,
      "remaining LP share value still exceeds its deposited principal"
    ).toBeGreaterThan(d1);
  });

  it("rejects an LP withdrawal above free liquidity with u103 and allows withdrawal up to free liquidity", () => {
    const lp = wallet4;
    const borrower = wallet1;
    const d = 10_000n * ONE_STX; // 1e10 raw
    deposit(d, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    const b = 8_000n * ONE_STX; // 8e9 raw
    borrow(b, borrower);

    const free = freeLiquidity();
    expect(free).toBe(MINIMUM_INITIAL_DEPOSIT + d - b);
    expect(freeLiquidity()).toBe(stxBalance(STATE));

    const over = tryWithdraw(free + 1n, lp);
    expect(over.result, "withdraw above free liquidity reverts").toBeErr(Cl.uint(103));
    expect(lpParams().totalAssets, "failed withdraw rolled back").toBe(
      MINIMUM_INITIAL_DEPOSIT + d
    );

    const lpBefore = stxBalance(lp);
    withdraw(free, lp);
    expect(stxBalance(lp)).toBe(lpBefore + free);
    expect(stxBalance(STATE)).toBe(0n);
    expect(freeLiquidity()).toBe(0n);
  });

  it("enforces the 20% LP withdrawal cap with u120002 and allows withdrawal at the capped amount", () => {
    const lp = wallet4;
    const d = 10_000n * ONE_STX; // 1e10 raw
    setCaps({ lp: 20_000_000 }); // 20%
    deposit(d, lp);

    // Past the default decay window (10800s = 18 blocks at 600s).
    advance(20);

    const ceiling =
      (stxBalance(STATE) * 20_000_000n) / 100_000_000n;
    expect(capBucket("get-lp-bucket"), "bucket ceiling is 20% of state-v1's balance")
      .toBeGreaterThanOrEqual(0n);

    const over = tryWithdraw(ceiling + 1n, lp);
    expect(over.result, "above cap rejected").toBeErr(Cl.uint(120002));

    const lpBefore = stxBalance(lp);
    const stateBefore = stxBalance(STATE);
    withdraw(ceiling, lp);
    expect(stxBalance(lp)).toBe(lpBefore + ceiling);
    expect(stxBalance(STATE)).toBe(stateBefore - ceiling);
    expect(capBucket("get-lp-bucket"), "bucket is spent by the withdrawal").toBe(0n);
  });

  it("a 1-unit deposit after interest accrual floors shares to 0 and reverts at ft-mint? u1, leaving state unchanged", () => {
    const lp = wallet4;
    const borrower = wallet1;
    const depositor = wallet3;
    deposit(1_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    borrow(500n * ONE_STX, borrower);
    advance(12);
    // Trigger accrual.
    deposit(1n * ONE_STX, wallet5);
    freezeInterestAccrual();

    const before = lpParams();
    expect(before.totalAssets, "interest makes assets exceed shares").toBeGreaterThan(
      before.totalShares
    );
    const sharesForOne = (1n * before.totalShares) / before.totalAssets;
    expect(sharesForOne).toBe(0n);

    const depositorBefore = stxBalance(depositor);
    const stateBefore = stxBalance(STATE);
    const res = tryDeposit(1n, depositor);

    // Observed behaviour: shares = floor(1 * S / T) = 0, and state-v1's
    // ft-mint? lp-token with a zero amount fails with u1 (Clarity FT zero
    // amount), so the whole deposit reverts. The asset is NOT lost: the
    // depositor keeps the 1 raw unit and the pool state is unchanged.
    expect(res.result, "zero-share deposit is rejected by ft-mint? u1").toBeErr(
      Cl.uint(1)
    );
    expect(lpTokenBalance(depositor)).toBe(0n);
    expect(lpParams()).toEqual(before);
    expect(stxBalance(depositor)).toBe(depositorBefore);
    expect(stxBalance(STATE)).toBe(stateBefore);
  });
});

// ---------------------------------------------------------------------------
// LP initialize ordering (manual setup without initialize)
// ---------------------------------------------------------------------------

describe("STX market token: liquidity provider initialization", () => {
  it("rejects deposit, withdraw and redeem before initialize with u10001", () => {
    setupWithoutInitialize();

    expect(tryDeposit(1_000n, wallet1).result).toBeErr(Cl.uint(10001));
    expect(tryWithdraw(1n, wallet1).result).toBeErr(Cl.uint(10001));
    expect(tryRedeem(1n, wallet1).result).toBeErr(Cl.uint(10001));

    const init = simnet.callPublicFn(
      "liquidity-provider-v1",
      "initialize",
      [],
      deployer
    );
    expect(init.result).toBeOk(Cl.bool(true));
    deposit(1_000n, wallet1);
  });

  it("rejects a second initialize with u10003", () => {
    setupWithoutInitialize();
    const first = simnet.callPublicFn(
      "liquidity-provider-v1",
      "initialize",
      [],
      deployer
    );
    expect(first.result).toBeOk(Cl.bool(true));
    const second = simnet.callPublicFn(
      "liquidity-provider-v1",
      "initialize",
      [],
      deployer
    );
    expect(second.result).toBeErr(Cl.uint(10003));
  });
});

// ---------------------------------------------------------------------------
// Borrow / repay
// ---------------------------------------------------------------------------

describe("STX market token: borrow and repay", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("enforces the exact max-LTV ceiling at STX $0.25 with sBTC collateral: ceiling succeeds, +1 raw unit fails u20002", () => {
    const lp = wallet4;
    const borrower = wallet1;
    deposit(200_000n * ONE_STX, lp);

    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);

    const collateralPrice = SBTC_PRICE;
    const collateralValue = (ONE_BTC * collateralPrice) / ONE_8;
    const toFixed6 = collateralValue / 100n; // 8 -> 6 decimals
    const maxLtvValue = (toFixed6 * 50_000_000n) / ONE_8;
    const ceiling = (maxLtvValue * ONE_8) / ONE_STX_PRICE;
    expect(ceiling, "derived ceiling is 120,000 STX in raw units").toBe(
      120_000n * ONE_STX
    );

    const borrowerBefore = stxBalance(borrower);
    const overInitial = tryBorrow(ceiling + 1n, borrower);
    expect(overInitial.result, "one raw unit over the ceiling fails LTV").toBeErr(
      Cl.uint(20002)
    );
    expect(stxBalance(borrower)).toBe(borrowerBefore);

    borrow(ceiling, borrower);
    expect(posShares(borrower)).toBe(ceiling);
    expect(posBorrowed(borrower)).toBe(ceiling);
    expect(debtParams().openInterest).toBe(ceiling);
    expect(stxBalance(borrower)).toBe(borrowerBefore + ceiling);
    expect(stxBalance(STATE)).toBe(
      MINIMUM_INITIAL_DEPOSIT + 200_000n * ONE_STX - ceiling
    );

    const overAfter = tryBorrow(1n, borrower);
    expect(overAfter.result, "one more unit over the ceiling also fails LTV").toBeErr(
      Cl.uint(20002)
    );
  });

  it("rejects borrowing 0 against an open position with ERR-ZERO-DEBT-SHARES u20011", () => {
    const lp = wallet4;
    const borrower = wallet2;
    deposit(1_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);

    const zeroBeforeDebt = tryBorrow(0n, borrower);
    expect(zeroBeforeDebt.result).toBeErr(Cl.uint(20011));

    borrow(100n * ONE_STX, borrower);
    const zeroAfterDebt = tryBorrow(0n, borrower);
    expect(zeroAfterDebt.result).toBeErr(Cl.uint(20011));
    expect(posShares(borrower)).toBe(100n * ONE_STX);
  });

  it("rejects a borrow above borrowable balance with u20001 and succeeds at the exact balance", () => {
    const lp = wallet4;
    const borrower = wallet1;
    const d = 1_000n * ONE_STX;
    deposit(d, lp);
    mintSbtc(10n * ONE_BTC, borrower);
    addCollateral(SBTC, 10n * ONE_BTC, borrower);

    const available = borrowableBalance();
    expect(available).toBe(MINIMUM_INITIAL_DEPOSIT + d);

    const borrowerBefore = stxBalance(borrower);
    const over = tryBorrow(available + 1n, borrower);
    expect(over.result).toBeErr(Cl.uint(20001));
    expect(stxBalance(borrower)).toBe(borrowerBefore);
    expect(borrowableBalance()).toBe(available);

    borrow(available, borrower);
    expect(debtParams().openInterest).toBe(available);
    expect(borrowableBalance()).toBe(0n);
    expect(stxBalance(borrower)).toBe(borrowerBefore + available);
    expect(stxBalance(STATE)).toBe(0n);
  });

  it("rejects a borrow with no position with ERR-NO-POSITION u20003", () => {
    const stranger = wallet2;
    const before = stxBalance(stranger);
    const res = tryBorrow(1n, stranger);
    expect(res.result).toBeErr(Cl.uint(20003));
    expect(stxBalance(stranger)).toBe(before);
  });

  it("rejects a borrow with no collateral with ERR-MAX-LTV u20002 (max-ltv sum is 0)", () => {
    const user = wallet2;
    deposit(1_000n * ONE_STX, wallet4);
    mintSbtc(1_000_000n, user);
    addCollateral(SBTC, 1_000_000n, user);
    removeCollateral(SBTC, 1_000_000n, user);
    expect(posRaw(user), "the position remains after removing all collateral").not.toBeNull();
    expect(posCollaterals(user).length).toBe(0);

    const res = tryBorrow(1n, user);
    expect(res.result).toBeErr(Cl.uint(20002));
  });

  it("rejects repay with no debt with ERR-NO-DEBT u20009", () => {
    const user = wallet2;
    mintSbtc(1_000_000n, user);
    addCollateral(SBTC, 1_000_000n, user);
    expect(posShares(user)).toBe(0n);
    expect(tryRepay(1n, user).result).toBeErr(Cl.uint(20009));
    expect(tryRepay(0n, user).result).toBeErr(Cl.uint(20009));
  });

  it("after interest accrual a 1-unit borrow mints exactly 1 share while the floor conversion would be 0", () => {
    const lp = wallet4;
    const borrower = wallet1;
    deposit(100_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    borrow(50_000n * ONE_STX, borrower);

    advance(12);
    deposit(1_000_000n, wallet5); // triggers accrual

    const debit = debtParams();
    expect(debit.openInterest, "accrual makes open interest exceed debt shares").toBeGreaterThan(
      debit.totalDebtShares
    );

    freezeInterestAccrual();
    const frozen = debtParams();
    expect(frozen.openInterest).toBeGreaterThan(frozen.totalDebtShares);

    const floorShares = mathUint("convert-to-debt-shares", [
      debtParamsCV(),
      Cl.uint(1n),
      Cl.bool(false),
    ]);
    expect(floorShares, "round-down conversion of 1 unit is 0").toBe(0n);

    const sharesBefore = posShares(borrower);
    const totalSharesBefore = debtParams().totalDebtShares;
    const oiBefore = debtParams().openInterest;
    borrow(1n, borrower);
    expect(posShares(borrower), "borrow rounds shares up to 1").toBe(sharesBefore + 1n);
    expect(debtParams().totalDebtShares).toBe(totalSharesBefore + 1n);
    expect(debtParams().openInterest).toBe(oiBefore + 1n);
  });

  it("refuses a positive borrow against open interest when total debt shares are zero with u20011", () => {
    const lp = wallet4;
    const borrower = wallet1;
    deposit(1_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);

    freezeInterestAccrual();
    const accrual = ro("state-v1", "get-accrue-interest-params");
    const lpParamsRaw = lpParams();
    const setAccrued = simnet.callPublicFn(
      "state-v1",
      "set-accrued-interest",
      [
        Cl.tuple({
          "last-accrued-block-time": Cl.uint(
            accrual.value.value["last-accrued-block-time"].value
          ),
          "lp-open-interest": Cl.uint(1),
          "staked-open-interest": Cl.uint(0),
          "protocol-open-interest": Cl.uint(0),
          "total-assets": Cl.uint(lpParamsRaw.totalAssets),
        }),
      ],
      GOVERNOR
    );
    expect(setAccrued.result).toBeOk(Cl.bool(true));
    expect(debtParams()).toEqual({ openInterest: 1n, totalDebtShares: 0n });

    const before = stxBalance(borrower);
    const res = tryBorrow(1_000_000_000n, borrower);
    expect(res.result, "zero minted debt shares are refused").toBeErr(Cl.uint(20011));
    expect(stxBalance(borrower)).toBe(before);
  });

  it("full repay zeroes shares and open interest, pulls native STX from borrower to state-v1, and frees collateral", () => {
    const lp = wallet4;
    const borrower = wallet1;
    deposit(100_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    const borrowed = 50_000n * ONE_STX;
    borrow(borrowed, borrower);

    advance(12);
    deposit(1_000_000n, wallet5); // trigger accrual
    freezeInterestAccrual();

    const debt = currentDebtOf(borrower);
    expect(debt).toBe(debtParams().openInterest);
    expect(debt).toBeGreaterThan(borrowed);

    const borrowerBefore = stxBalance(borrower);
    const stateBefore = stxBalance(STATE);
    const totalAssetsBefore = lpParams().totalAssets;

    const res = repay(debt, borrower);

    expect(posShares(borrower)).toBe(0n);
    expect(posBorrowed(borrower)).toBe(0n);
    expect(debtParams()).toEqual({ openInterest: 0n, totalDebtShares: 0n });
    expect(totalBorrowedAmount(borrower)).toBe(0n);
    expect(readOpenInterest()).toEqual({ lp: 0n, staked: 0n, protocol: 0n });
    expect(reserveBalance()).toBe(0n);

    expect(stxBalance(borrower), "borrower sends the full debt").toBe(
      borrowerBefore - debt
    );
    expect(stxBalance(STATE), "state-v1 receives the full debt").toBe(
      stateBefore + debt
    );
    expect(lpParams().totalAssets, "repay leaves total assets unchanged").toBe(
      totalAssetsBefore
    );
    const print = findPrint(res, "repay");
    expect(print, "repay emits its print").toBeDefined();
    expect(print["assets"].value).toBe(debt);

    removeCollateral(SBTC, ONE_BTC, borrower);
    expect(posCollaterals(borrower).length).toBe(0);
    expect(
      simnet.callReadOnlyFn(SBTC, "get-balance", [Cl.principal(borrower)], deployer)
        .result
    ).toBeOk(Cl.uint(ONE_BTC));
  });

  it("partial repay burns floor shares and splits principal and interest across buckets and balances", () => {
    const lp = wallet4;
    const borrower = wallet1;
    deposit(100_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    const borrowed = 50_000n * ONE_STX;
    borrow(borrowed, borrower);

    advance(12);
    deposit(1_000_000n, wallet5); // trigger accrual
    freezeInterestAccrual();

    const preOI = readOpenInterest();
    const preDebt = debtParams();
    const prePosShares = posShares(borrower);
    const preBorrowed = posBorrowed(borrower);
    const preTotalBorrowed = totalBorrowedAmount(borrower);
    const preBorrowable = borrowableBalance();
    const preStateBal = stxBalance(STATE);
    const preBorrowerBal = stxBalance(borrower);
    const preTotalAssets = lpParams().totalAssets;
    const currentDebt = currentDebtOf(borrower);
    expect(currentDebt).toBe(preOI.lp);
    expect(prePosShares).toBe(preDebt.totalDebtShares);
    expect(preBorrowed).toBe(borrowed);
    expect(preTotalBorrowed).toBe(borrowed);

    const repayAmount = 1_000_000_000n; // 1,000 STX
    expect(repayAmount).toBeLessThan(currentDebt);

    const effectiveBorrowed =
      currentDebt < preBorrowed ? currentDebt : preBorrowed;
    const interestAccrued = currentDebt - effectiveBorrowed;
    expect(interestAccrued).toBeGreaterThan(0n);
    const interestPart = divideRoundUp(
      interestAccrued * repayAmount,
      currentDebt
    );
    const principalPart = repayAmount - interestPart;
    expect(interestPart).toBeGreaterThan(0n);
    expect(principalPart).toBeGreaterThan(0n);

    const sharesBurned = (repayAmount * preDebt.totalDebtShares) / preDebt.openInterest;
    expect(sharesBurned).toBeGreaterThan(0n);
    expect(sharesBurned).toBeLessThan(prePosShares);

    const res = repay(repayAmount, borrower);

    const print = findPrint(res, "repay");
    expect(print).toBeDefined();
    expect(print["assets"].value).toBe(repayAmount);
    expect(print["repaid-debt-shares"].value).toBe(sharesBurned);
    expect(print["total-user-debt-shares"].value).toBe(prePosShares - sharesBurned);

    expect(posShares(borrower)).toBe(prePosShares - sharesBurned);
    expect(debtParams().totalDebtShares).toBe(
      preDebt.totalDebtShares - sharesBurned
    );
    expect(posBorrowed(borrower)).toBe(preBorrowed - principalPart);
    expect(totalBorrowedAmount(borrower)).toBe(preTotalBorrowed - principalPart);

    // Single lp bucket: lp-part carries principal + interest, so open interest
    // and lp open interest both fall by the full repayment.
    const afterOI = readOpenInterest();
    expect(afterOI.lp).toBe(preOI.lp - repayAmount);
    expect(afterOI.staked).toBe(preOI.staked);
    expect(afterOI.protocol).toBe(preOI.protocol);
    expect(borrowableBalance()).toBe(preBorrowable + repayAmount);
    expect(reserveBalance()).toBe(0n);
    expect(lpParams().totalAssets).toBe(preTotalAssets);
    expect(stxBalance(STATE)).toBe(preStateBal + repayAmount);
    expect(stxBalance(borrower)).toBe(preBorrowerBal - repayAmount);
  });

  it("repay above current debt clamps to current debt and closes the position", () => {
    const lp = wallet4;
    const borrower = wallet1;
    deposit(100_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    borrow(50_000n * ONE_STX, borrower);

    const pre = readAccrueParams();
    const ir = readIrParams();
    advance(12);

    const borrowerBefore = stxBalance(borrower);
    const stateBefore = stxBalance(STATE);
    const res = repay(MAX_U128, borrower);

    const post = readAccrueParams();
    const expected = expectedAccrualSince(pre, post.lastAccrued, ir, 0n);
    const expectedDebt =
      50_000n * ONE_STX + expected.totalInterest;
    expect(expected.totalInterest).toBeGreaterThan(0n);

    const print = findPrint(res, "repay");
    expect(print, "repay print exists").toBeDefined();
    const repaid = print["assets"].value as bigint;
    expect(repaid, "u128 max clamps to the exact current debt").toBe(expectedDebt);
    expect(repaid).toBeLessThan(MAX_U128);

    expect(stxBalance(borrower)).toBe(borrowerBefore - expectedDebt);
    expect(stxBalance(STATE)).toBe(stateBefore + expectedDebt);
    expect(posShares(borrower)).toBe(0n);
    expect(posBorrowed(borrower)).toBe(0n);
    expect(debtParams()).toEqual({ openInterest: 0n, totalDebtShares: 0n });
  });

  it("records repay(0) on an open position: reverts with ERR-TRANSFER-NULL u101 and changes no state", () => {
    const lp = wallet4;
    const borrower = wallet1;
    deposit(100_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    borrow(50_000n * ONE_STX, borrower);

    const beforeOI = readOpenInterest();
    const beforeShares = posShares(borrower);
    const beforeBorrowed = posBorrowed(borrower);
    const beforeBorrowerBal = stxBalance(borrower);
    const beforeStateBal = stxBalance(STATE);

    const res = tryRepay(0n, borrower);
    expect(res.result, "zero repay hits state-v1's transfer-from > 0 guard").toBeErr(
      Cl.uint(101)
    );

    expect(readOpenInterest()).toEqual(beforeOI);
    expect(posShares(borrower)).toBe(beforeShares);
    expect(posBorrowed(borrower)).toBe(beforeBorrowed);
    expect(stxBalance(borrower)).toBe(beforeBorrowerBal);
    expect(stxBalance(STATE)).toBe(beforeStateBal);
  });

  it("allows repay on behalf of a borrower, pulling native STX from the third-party payor", () => {
    const lp = wallet4;
    const borrower = wallet1;
    const payor = wallet3;
    deposit(100_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    borrow(50_000n * ONE_STX, borrower);
    advance(12);

    const payorBefore = stxBalance(payor);
    const borrowerBefore = stxBalance(borrower);
    const stateBefore = stxBalance(STATE);

    const res = repay(MAX_U128, payor, borrower);
    const repaid = stxBalance(STATE) - stateBefore;
    expect(repaid).toBeGreaterThan(50_000n * ONE_STX);

    expect(stxBalance(payor), "payor funds the repayment").toBe(payorBefore - repaid);
    expect(stxBalance(borrower), "borrower's own balance is untouched").toBe(
      borrowerBefore
    );
    expect(posShares(borrower)).toBe(0n);
    expect(posBorrowed(borrower)).toBe(0n);
    expect(debtParams()).toEqual({ openInterest: 0n, totalDebtShares: 0n });

    const print = findPrint(res, "repay");
    expect(print["sender"].value).toBe(payor);
  });

  it("rejects repaying towards a missing position with ERR-NO-POSITION u20003", () => {
    const payor = wallet3;
    const missing = wallet8;
    const before = stxBalance(payor);
    const viaBehalf = tryRepay(1n, payor, missing);
    expect(viaBehalf.result).toBeErr(Cl.uint(20003));
    const direct = tryRepay(1n, missing);
    expect(direct.result).toBeErr(Cl.uint(20003));
    expect(stxBalance(payor)).toBe(before);
  });

  it("two borrowers share debt shares and accrued interest pro-rata", () => {
    const lp = wallet4;
    const b1 = wallet1;
    const b2 = wallet2;
    deposit(200_000n * ONE_STX, lp);

    // Keep accrual at zero while positions are opened so shares map 1:1 to principal.
    handOverGovernance();
    updateIrParams(0n, 0n, 700_000_000_000n, 0n, GOVERNOR);

    mintSbtc(ONE_BTC, b1);
    addCollateral(SBTC, ONE_BTC, b1);
    mintSbtc(ONE_BTC, b2);
    addCollateral(SBTC, ONE_BTC, b2);

    const p1 = 60_000n * ONE_STX; // 2/3 of debt
    const p2 = 30_000n * ONE_STX; // 1/3 of debt
    borrow(p1, b1);
    borrow(p2, b2);
    expect(debtParams()).toEqual({
      openInterest: p1 + p2,
      totalDebtShares: p1 + p2,
    });
    expect(posShares(b1)).toBe(p1);
    expect(posShares(b2)).toBe(p2);

    // Turn the curve back on, let one window accrue, and trigger via a deposit.
    updateIrParams(750_000_000_000n, 1_500_000_000_000n, 700_000_000_000n, 300_000_000_000n, GOVERNOR);
    const pre = readAccrueParams();
    const ir = readIrParams();
    advance(12);
    deposit(1_000_000n, wallet5);

    const post = readAccrueParams();
    const expected = expectedAccrualSince(pre, post.lastAccrued, ir, 0n);
    expect(expected.totalInterest).toBeGreaterThan(0n);
    expect(debtParams().totalDebtShares).toBe(p1 + p2);

    const OI = debtParams().openInterest;
    const S = debtParams().totalDebtShares;
    const totalInterest = OI - (p1 + p2);
    expect(totalInterest).toBe(expected.totalInterest);

    const debt1 = currentDebtOf(b1);
    const debt2 = currentDebtOf(b2);
    expect(debt1).toBe(divideRoundUp(OI * p1, S));
    expect(debt2).toBe(divideRoundUp(OI * p2, S));
    const interest1 = debt1 - p1;
    const interest2 = debt2 - p2;
    expect(interest1).toBe(divideRoundUp(totalInterest * 2n, 3n));
    expect(interest2).toBe(divideRoundUp(totalInterest, 3n));
    expect(interest1 * 3n >= totalInterest * 2n).toBe(true);
    expect(interest1 * 3n <= totalInterest * 2n + 3n).toBe(true);
    expect(interest2 * 3n >= totalInterest).toBe(true);
    expect(interest2 * 3n <= totalInterest + 3n).toBe(true);
    expect(interest1).toBeGreaterThan(interest2);

    // Freeze before settling so the balances are deterministic.
    updateIrParams(0n, 0n, 700_000_000_000n, 0n, GOVERNOR);
    const b1Before = stxBalance(b1);
    repay(debt1, b1);
    expect(stxBalance(b1)).toBe(b1Before - debt1);
    expect(posShares(b1)).toBe(0n);
    expect(debtParams().totalDebtShares).toBe(p2);

    const remainingOI = debtParams().openInterest;
    expect(remainingOI).toBe(OI - debt1);
    expect(currentDebtOf(b2)).toBe(remainingOI);

    const b2Before = stxBalance(b2);
    repay(MAX_U128, b2);
    expect(stxBalance(b2)).toBe(b2Before - remainingOI);
    expect(posShares(b2)).toBe(0n);
    expect(debtParams()).toEqual({ openInterest: 0n, totalDebtShares: 0n });
  });
});

// ---------------------------------------------------------------------------
// Interest rate kink and accrual paths
// ---------------------------------------------------------------------------

const KINK_IR = {
  slope1: 200_000_000_000n,
  slope2: 1_000_000_000_000n,
  kink: 500_000_000_000n,
  base: 100_000_000_000n,
};

describe("STX market token: interest rate kink and accrual paths", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("accrues below the kink at the exact curve rate and mirror amount", () => {
    setProtocolReserve(25_000_000n);
    handOverGovernance();
    updateIrParams(KINK_IR.slope1, KINK_IR.slope2, KINK_IR.kink, KINK_IR.base, GOVERNOR);

    const lp = wallet4;
    const borrower = wallet1;
    deposit(100_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    const borrowed = 25_000n * ONE_STX;
    borrow(borrowed, borrower);

    const totalAssets = lpParams().totalAssets;
    const oi = debtParams().openInterest;
    const util = (oi * ONE_12) / totalAssets;
    expect(util).toBeLessThan(KINK_IR.kink);
    const expectedRate =
      (KINK_IR.slope1 * util) / ONE_12 + KINK_IR.base;
    expect(expectedRate).toBe(149_999_999_500n);
    expect(getIrRead(totalAssets, oi)).toBe(expectedRate);

    const pre = readAccrueParams();
    const ir = readIrParams();
    advance(12);
    deposit(1_000_000n, wallet5);

    const post = readAccrueParams();
    const expected = expectedAccrualSince(pre, post.lastAccrued, ir, 0n);
    expect(expected.util).toBeLessThan(KINK_IR.kink);
    expect(expected.rate).toBe(expectedRate);
    expect(expected.totalInterest).toBeGreaterThan(0n);
    expect(expected.protocolPart).toBeGreaterThan(0n);

    expect(post.lpOpenInterest).toBe(expected.lpOpenInterest);
    expect(post.stakedOpenInterest).toBe(expected.stakedOpenInterest);
    expect(post.protocolOpenInterest).toBe(expected.protocolOpenInterest);
    expect(post.totalAssets).toBe(expected.totalAssets + 1_000_000n);

    const preSum = pre.lpOpenInterest + pre.stakedOpenInterest + pre.protocolOpenInterest;
    const postSum = post.lpOpenInterest + post.stakedOpenInterest + post.protocolOpenInterest;
    expect(postSum - preSum, "total-interest conservation").toBe(expected.totalInterest);
    expect(
      expected.lpInterest + expected.protocolPart,
      "LP plus protocol interest equals total interest"
    ).toBe(expected.totalInterest);
  });

  it("accrues above the kink at the exact curve rate and mirror amount", () => {
    setProtocolReserve(25_000_000n);
    handOverGovernance();
    updateIrParams(KINK_IR.slope1, KINK_IR.slope2, KINK_IR.kink, KINK_IR.base, GOVERNOR);

    const lp = wallet4;
    const borrower = wallet1;
    deposit(100_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    const borrowed = 75_000n * ONE_STX;
    borrow(borrowed, borrower);

    const totalAssets = lpParams().totalAssets;
    const oi = debtParams().openInterest;
    const util = (oi * ONE_12) / totalAssets;
    expect(util).toBeGreaterThanOrEqual(KINK_IR.kink);
    const expectedRate =
      (KINK_IR.slope2 * (util - KINK_IR.kink) + KINK_IR.slope1 * KINK_IR.kink) / ONE_12 +
      KINK_IR.base;
    expect(expectedRate).toBe(449_999_992_500n);
    expect(getIrRead(totalAssets, oi)).toBe(expectedRate);

    const pre = readAccrueParams();
    const ir = readIrParams();
    advance(12);
    deposit(1_000_000n, wallet5);

    const post = readAccrueParams();
    const expected = expectedAccrualSince(pre, post.lastAccrued, ir, 0n);
    expect(expected.util).toBeGreaterThanOrEqual(KINK_IR.kink);
    expect(expected.rate).toBe(expectedRate);
    expect(expected.totalInterest).toBeGreaterThan(0n);

    expect(post.lpOpenInterest).toBe(expected.lpOpenInterest);
    expect(post.stakedOpenInterest).toBe(expected.stakedOpenInterest);
    expect(post.protocolOpenInterest).toBe(expected.protocolOpenInterest);
    expect(post.totalAssets).toBe(expected.totalAssets + 1_000_000n);

    const preSum = pre.lpOpenInterest + pre.stakedOpenInterest + pre.protocolOpenInterest;
    const postSum = post.lpOpenInterest + post.stakedOpenInterest + post.protocolOpenInterest;
    expect(postSum - preSum).toBe(expected.totalInterest);
  });

  // Shared deterministic setup for the three accrual-trigger paths.
  const pathSetup = () => {
    setProtocolReserve(25_000_000n);
    const lp = wallet4;
    const borrower = wallet1;
    const secondBorrower = wallet2;
    deposit(100_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    borrow(50_000n * ONE_STX, borrower);
    mintSbtc(ONE_BTC, secondBorrower);
    addCollateral(SBTC, ONE_BTC, secondBorrower);
    advance(12);
  };

  it("accrues the same total interest when triggered by a borrow", () => {
    pathSetup();
    const pre = readAccrueParams();
    const ir = readIrParams();
    const preSum = pre.lpOpenInterest + pre.stakedOpenInterest + pre.protocolOpenInterest;

    const extra = 1_000_000n;
    borrow(extra, wallet2);

    const post = readAccrueParams();
    const expected = expectedAccrualSince(pre, post.lastAccrued, ir, 0n);
    expect(expected.elapsed).toBe(7000n);
    expect(expected.totalInterest).toBeGreaterThan(0n);

    expect(post.lpOpenInterest).toBe(expected.lpOpenInterest + extra);
    expect(post.stakedOpenInterest).toBe(expected.stakedOpenInterest);
    expect(post.protocolOpenInterest).toBe(expected.protocolOpenInterest);
    expect(post.totalAssets).toBe(expected.totalAssets);

    const postSum = post.lpOpenInterest + post.stakedOpenInterest + post.protocolOpenInterest;
    expect(postSum - preSum - extra).toBe(expected.totalInterest);
    expect(
      (expected.lpOpenInterest - pre.lpOpenInterest) +
        (expected.stakedOpenInterest - pre.stakedOpenInterest) +
        (expected.protocolOpenInterest - pre.protocolOpenInterest)
    ).toBe(expected.totalInterest);
  });

  it("accrues the same total interest when triggered by a repay", () => {
    pathSetup();
    const pre = readAccrueParams();
    const ir = readIrParams();
    const preSum = pre.lpOpenInterest + pre.stakedOpenInterest + pre.protocolOpenInterest;

    const repayAmount = 1_000_000n;
    repay(repayAmount, wallet1);

    const post = readAccrueParams();
    const expected = expectedAccrualSince(pre, post.lastAccrued, ir, 0n);
    expect(expected.elapsed).toBe(7000n);
    expect(expected.totalInterest).toBeGreaterThan(0n);

    expect(post.totalAssets).toBe(expected.totalAssets);
    const postSum = post.lpOpenInterest + post.stakedOpenInterest + post.protocolOpenInterest;
    expect(postSum - preSum + repayAmount).toBe(expected.totalInterest);
  });

  it("accrues the same total interest when triggered by a deposit", () => {
    pathSetup();
    const pre = readAccrueParams();
    const ir = readIrParams();
    const preSum = pre.lpOpenInterest + pre.stakedOpenInterest + pre.protocolOpenInterest;

    const depositAmount = 1_000_000n;
    deposit(depositAmount, wallet5);

    const post = readAccrueParams();
    const expected = expectedAccrualSince(pre, post.lastAccrued, ir, 0n);
    expect(expected.elapsed).toBe(7000n);
    expect(expected.totalInterest).toBeGreaterThan(0n);

    expect(post.lpOpenInterest).toBe(expected.lpOpenInterest);
    expect(post.stakedOpenInterest).toBe(expected.stakedOpenInterest);
    expect(post.protocolOpenInterest).toBe(expected.protocolOpenInterest);
    expect(post.totalAssets).toBe(expected.totalAssets + depositAmount);

    const postSum = post.lpOpenInterest + post.stakedOpenInterest + post.protocolOpenInterest;
    expect(postSum - preSum).toBe(expected.totalInterest);
  });

  it("conserves total interest across LP, staked and protocol buckets", () => {
    setProtocolReserve(25_000_000n);
    initStaking();
    const lp = wallet4;
    const borrower = wallet1;
    deposit(100_000n * ONE_STX, lp);
    stake(50_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    borrow(50_000n * ONE_STX, borrower);

    const stakePct = stakingRewardPct();
    expect(stakePct, "staking reward percentage is active and positive").toBeGreaterThan(0n);

    const pre = readAccrueParams();
    const ir = readIrParams();
    advance(12);
    const depositAmount = 1_000_000n;
    deposit(depositAmount, wallet5);

    const post = readAccrueParams();
    const expected = expectedAccrualSince(pre, post.lastAccrued, ir, stakePct);
    expect(expected.totalInterest).toBeGreaterThan(0n);
    expect(expected.lpInterest).toBeGreaterThan(0n);
    expect(expected.stakedInterest, "staked bucket accrues a positive share").toBeGreaterThan(0n);
    expect(expected.protocolPart, "protocol bucket accrues a positive share").toBeGreaterThan(0n);

    expect(post.lpOpenInterest).toBe(expected.lpOpenInterest);
    expect(post.stakedOpenInterest).toBe(expected.stakedOpenInterest);
    expect(post.protocolOpenInterest).toBe(expected.protocolOpenInterest);
    expect(post.totalAssets).toBe(expected.totalAssets + depositAmount);

    const lpDelta = post.lpOpenInterest - pre.lpOpenInterest;
    const stakedDelta = post.stakedOpenInterest - pre.stakedOpenInterest;
    const protocolDelta = post.protocolOpenInterest - pre.protocolOpenInterest;
    expect(lpDelta).toBe(expected.lpInterest - expected.stakedInterest);
    expect(stakedDelta).toBe(expected.stakedInterest);
    expect(protocolDelta).toBe(expected.protocolPart);
    expect(lpDelta + stakedDelta + protocolDelta, "bucket sum equals total interest").toBe(
      expected.totalInterest
    );
    expect(expected.lpInterest + expected.protocolPart).toBe(expected.totalInterest);
    expect(post.totalAssets - depositAmount - pre.totalAssets, "total assets rises by LP-side interest").toBe(
      expected.lpInterest
    );
  });
});

// ---------------------------------------------------------------------------
// Protocol reserve flows
// ---------------------------------------------------------------------------

describe("STX market token: protocol reserve", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("routes 25% protocol interest into reserve-balance on full repay and excludes reserve from available liquidity", () => {
    setProtocolReserve(25_000_000n);
    const lp = wallet4;
    const borrower = wallet1;
    deposit(100_000n * ONE_STX, lp);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    const principal = 50_000n * ONE_STX;
    borrow(principal, borrower);

    const pre = readAccrueParams();
    const ir = readIrParams();
    advance(12);
    const borrowerBefore = stxBalance(borrower);
    const stateBefore = stxBalance(STATE);
    repay(MAX_U128, borrower);

    const post = readAccrueParams();
    const expected = expectedAccrualSince(pre, post.lastAccrued, ir, 0n);
    expect(expected.totalInterest).toBeGreaterThan(0n);
    expect(expected.protocolPart).toBeGreaterThan(0n);

    const repaid = stxBalance(STATE) - stateBefore;
    expect(repaid).toBeGreaterThan(principal);
    expect(stxBalance(borrower)).toBe(borrowerBefore - repaid);
    expect(repaid).toBe(principal + expected.totalInterest);

    expect(posShares(borrower)).toBe(0n);
    expect(debtParams()).toEqual({ openInterest: 0n, totalDebtShares: 0n });
    expect(readOpenInterest()).toEqual({ lp: 0n, staked: 0n, protocol: 0n });

    expect(reserveBalance(), "protocol part lands in reserve").toBe(
      expected.protocolPart
    );
    expect(lpParams().totalAssets).toBe(expected.totalAssets);
    expect(freeLiquidity(), "raw balance includes the reserve").toBe(
      expected.totalAssets + expected.protocolPart
    );
    expect(availableLiquidity()).toBe(freeLiquidity() - reserveBalance());
    expect(availableLiquidity()).toBe(expected.totalAssets);
    expect(borrowableBalance()).toBe(expected.totalAssets);
  });

  it("withdraw-from-reserve pays native STX to governance and rejects non-governance with u100", () => {
    const amount = 5_000n * ONE_STX;
    const depositRes = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(amount)],
      deployer
    );
    expect(depositRes.result).toBeOk(Cl.bool(true));
    expect(reserveBalance()).toBe(amount);

    const deployerBefore = stxBalance(deployer);
    const stateBefore = stxBalance(STATE);
    const payout = 2_000n * ONE_STX;
    const res = simnet.callPublicFn(
      "state-v1",
      "withdraw-from-reserve",
      [Cl.uint(payout)],
      deployer
    );
    expect(res.result).toBeOk(Cl.bool(true));
    expect(stxBalance(deployer)).toBe(deployerBefore + payout);
    expect(stxBalance(STATE)).toBe(stateBefore - payout);
    expect(reserveBalance()).toBe(amount - payout);

    const intruder = wallet1;
    const intruderBefore = stxBalance(intruder);
    const stateBeforeReject = stxBalance(STATE);
    const rejected = simnet.callPublicFn(
      "state-v1",
      "withdraw-from-reserve",
      [Cl.uint(1n)],
      intruder
    );
    expect(rejected.result).toBeErr(Cl.uint(100));
    expect(stxBalance(intruder)).toBe(intruderBefore);
    expect(stxBalance(STATE)).toBe(stateBeforeReject);
    expect(reserveBalance()).toBe(amount - payout);
  });

  it("deposit-to-reserve pulls native STX from the governance caller and rejects non-governance with u100", () => {
    const amount = 1_000n * ONE_STX;
    const deployerBefore = stxBalance(deployer);
    const stateBefore = stxBalance(STATE);

    const res = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(amount)],
      deployer
    );
    expect(res.result).toBeOk(Cl.bool(true));
    expect(stxBalance(deployer)).toBe(deployerBefore - amount);
    expect(stxBalance(STATE)).toBe(stateBefore + amount);
    expect(reserveBalance()).toBe(amount);

    const intruder = wallet1;
    const intruderBefore = stxBalance(intruder);
    const rejected = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(100n)],
      intruder
    );
    expect(rejected.result).toBeErr(Cl.uint(100));
    expect(stxBalance(intruder)).toBe(intruderBefore);
    expect(reserveBalance()).toBe(amount);

    const zero = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(0)],
      deployer
    );
    expect(zero.result).toBeErr(Cl.uint(101));
    expect(reserveBalance()).toBe(amount);
  });

  it("available-liquidity is free-liquidity minus reserve and borrowing cannot consume the reserve", () => {
    const lp = wallet4;
    const borrower = wallet1;
    const d = 1_000n * ONE_STX;
    deposit(d, lp);
    const reserve = 400n * ONE_STX;
    const dep = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(reserve)],
      deployer
    );
    expect(dep.result).toBeOk(Cl.bool(true));

    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);

    const available = availableLiquidity();
    expect(available).toBe(freeLiquidity() - reserveBalance());
    expect(available).toBe(MINIMUM_INITIAL_DEPOSIT + d);
    expect(borrowableBalance()).toBe(available);
    expect(freeLiquidity(), "raw balance still contains the reserve").toBe(
      available + reserve
    );

    const tooMuch = tryBorrow(available + 1n, borrower);
    expect(tooMuch.result, "cannot borrow the reserve").toBeErr(Cl.uint(20001));

    borrow(available, borrower);
    expect(freeLiquidity(), "only the reserve remains in state-v1").toBe(reserve);
    expect(reserveBalance()).toBe(reserve);
    expect(availableLiquidity()).toBe(0n);
    expect(borrowableBalance()).toBe(0n);
  });
});

// ---------------------------------------------------------------------------
// Asset cap
// ---------------------------------------------------------------------------

describe("STX market token: asset cap", () => {
  beforeEach(() => {
    baseSetup({ assetCap: 10_000_000n });
  });

  it("allows a deposit that lands exactly on the cap and rejects one raw unit over with ERR-ASSET-CAP u116", () => {
    const cap = 10_000_000n;
    const remaining = cap - lpParams().totalAssets;
    expect(lpParams().totalAssets).toBe(MINIMUM_INITIAL_DEPOSIT);

    const over = tryDeposit(remaining + 1n, wallet1);
    expect(over.result).toBeErr(Cl.uint(116));
    expect(lpParams().totalAssets).toBe(MINIMUM_INITIAL_DEPOSIT);

    deposit(remaining, wallet1);
    expect(lpParams().totalAssets).toBe(cap);

    const afterCap = tryDeposit(1n, wallet1);
    expect(afterCap.result).toBeErr(Cl.uint(116));
    expect(lpParams().totalAssets).toBe(cap);
  });

  it("update-asset-cap requires governance (u100) and updates the cap", () => {
    const intruder = wallet1;
    const rejected = simnet.callPublicFn(
      "state-v1",
      "update-asset-cap",
      [Cl.uint(20_000_000n)],
      intruder
    );
    expect(rejected.result).toBeErr(Cl.uint(100));

    const accepted = simnet.callPublicFn(
      "state-v1",
      "update-asset-cap",
      [Cl.uint(20_000_000n)],
      deployer
    );
    expect(accepted.result).toBeOk(Cl.bool(true));
    expect(unwrapUint(ro("state-v1", "get-asset-cap"))).toBe(20_000_000n);
  });
});

// ---------------------------------------------------------------------------
// Pause flags
// ---------------------------------------------------------------------------

describe("STX market token: pause flags", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("deposit flag false rejects deposit with u102 and restore works", () => {
    const off = simnet.callPublicFn(
      "state-v1",
      "set-deposit-asset-flag",
      [Cl.bool(false)],
      deployer
    );
    expect(off.result).toBeOk(Cl.bool(true));

    const paused = tryDeposit(1_000_000n, wallet1);
    expect(paused.result).toBeErr(Cl.uint(102));

    const on = simnet.callPublicFn(
      "state-v1",
      "set-deposit-asset-flag",
      [Cl.bool(true)],
      deployer
    );
    expect(on.result).toBeOk(Cl.bool(true));
    deposit(1_000_000n, wallet1);
  });

  it("withdraw flag false rejects withdraw and redeem with u102 and restore works", () => {
    const lp = wallet1;
    deposit(1_000_000n, lp);
    const off = simnet.callPublicFn(
      "state-v1",
      "set-withdraw-asset-flag",
      [Cl.bool(false)],
      deployer
    );
    expect(off.result).toBeOk(Cl.bool(true));

    expect(tryWithdraw(100_000n, lp).result).toBeErr(Cl.uint(102));
    expect(tryRedeem(100_000n, lp).result).toBeErr(Cl.uint(102));

    const on = simnet.callPublicFn(
      "state-v1",
      "set-withdraw-asset-flag",
      [Cl.bool(true)],
      deployer
    );
    expect(on.result).toBeOk(Cl.bool(true));
    withdraw(100_000n, lp);
  });

  it("borrow flag false rejects borrow with u102 and restore works", () => {
    const borrower = wallet1;
    deposit(1_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);

    const off = simnet.callPublicFn(
      "state-v1",
      "set-borrow-flag",
      [Cl.bool(false)],
      deployer
    );
    expect(off.result).toBeOk(Cl.bool(true));

    expect(tryBorrow(100n * ONE_STX, borrower).result).toBeErr(Cl.uint(102));

    const on = simnet.callPublicFn(
      "state-v1",
      "set-borrow-flag",
      [Cl.bool(true)],
      deployer
    );
    expect(on.result).toBeOk(Cl.bool(true));
    borrow(100n * ONE_STX, borrower);
  });

  it("repay flag false rejects repay with u102 and restore works", () => {
    const borrower = wallet1;
    deposit(100_000n * ONE_STX, wallet4);
    mintSbtc(ONE_BTC, borrower);
    addCollateral(SBTC, ONE_BTC, borrower);
    borrow(50_000n * ONE_STX, borrower);

    // Disabling repay requires liquidation already disabled.
    const liqOff = simnet.callPublicFn(
      "state-v1",
      "set-liquidation-flag",
      [Cl.bool(false), Cl.uint(0)],
      deployer
    );
    expect(liqOff.result).toBeOk(Cl.bool(true));
    const off = simnet.callPublicFn(
      "state-v1",
      "set-repay-flag",
      [Cl.bool(false)],
      deployer
    );
    expect(off.result).toBeOk(Cl.bool(true));

    expect(tryRepay(1_000_000n, borrower).result).toBeErr(Cl.uint(102));

    const on = simnet.callPublicFn(
      "state-v1",
      "set-repay-flag",
      [Cl.bool(true)],
      deployer
    );
    expect(on.result).toBeOk(Cl.bool(true));
    repay(1_000_000n, borrower);
  });

  it("pause flag setters reject non-governance callers with u100", () => {
    const intruder = wallet2;
    const calls: Array<[string, any[]]> = [
      ["set-deposit-asset-flag", [Cl.bool(false)]],
      ["set-withdraw-asset-flag", [Cl.bool(false)]],
      ["set-borrow-flag", [Cl.bool(false)]],
      ["set-repay-flag", [Cl.bool(false)]],
    ];
    for (const [fn, args] of calls) {
      const res = simnet.callPublicFn("state-v1", fn, args, intruder);
      expect(res.result, `${fn} non-governance`).toBeErr(Cl.uint(100));
    }
  });
});
