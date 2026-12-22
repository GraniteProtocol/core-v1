import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  MARKET,
  MARKET_PRICE,
  SBTC,
  SIX_DECIMALS,
  EIGHT_DECIMALS,
  STATE,
  accounts,
  advance,
  baseSetup,
  borrowableBalance,
  capBucket,
  debtParams,
  deposit,
  deployer,
  freeLiquidity,
  healthOf,
  initStaking,
  liquidationData,
  lpParams,
  mintSbtc,
  positionOf,
  reserveBalance,
  setCaps,
  stxBalance,
  supplyOf,
  tokenBalance,
  tryAddCollateral,
  tryBatchLiquidate,
  tryBorrow,
  tryDeposit,
  tryLiquidate,
  tryRemoveCollateral,
  tryRepay,
  tryWithdraw,
  userCollateralOf,
  wallet1,
  wallet2,
  wallet3,
  wallet4,
  wallet5,
  wallet6,
  wallet7,
  wallet8,
} from "./helpers.ts";
import { converted_price, set_price_without_scaling } from "../tests/pyth.ts";
import { NULL_ADDRESS } from "../tests/utils.ts";

// ---------------------------------------------------------------------------
// Constants and deterministic fuzz generator (mirrors e2e/fuzz.ts budget).
// ---------------------------------------------------------------------------

const STX_UNIT = SIX_DECIMALS; // 1 STX in raw market-token units (6 decimals)
const SBTC_UNIT = EIGHT_DECIMALS; // 1 sBTC in raw collateral units (8 decimals)

const FUZZ_SEQUENCES = 10;
const FUZZ_MIN_OPS = 20;
const FUZZ_MAX_OPS = 40;
const DEFAULT_SEED = 20_261_023;

const BASE_LP_CAP = 20_000_000n; // 20% (production-like cap factor)
const BASE_DEBT_CAP = 20_000_000n;
const BASE_COLLATERAL_CAP = 20_000_000n;
const CAP_FACTOR_DENOM = 100_000_000n;

const MIN_SUCCESS_RATIO = 0.5;
const MIN_OP_RATIO = 0.05;
const MIN_OP_ATTEMPTS = 5;
const MIN_OP_WEIGHT_RATIO = 0.05;
const ROUNDING_TOLERANCE = 2n;
const LIQUIDATION_HEALTH_BUFFER = 102_000_000n;

const SANE_SBTC_PRICE_MIN = 20_000; // dollars
const SANE_SBTC_PRICE_MAX = 100_000; // dollars

const LP_INITIAL = 3_000_000n * STX_UNIT; // 3,000,000 STX deposited by lp
const STAKER_INITIAL = 1_000_000n * STX_UNIT; // 1,000,000 STX deposited by staker
const SBTC_PER_BORROWER = 1_000n * SBTC_UNIT; // 1,000 sBTC minted to each borrower

const ACTORS = {
  lp: wallet1,
  safe: wallet2,
  max: wallet3,
  near: wallet4,
  under: wallet5,
  liquidator: wallet6,
  staker: wallet7,
} as const;

type ActorName = keyof typeof ACTORS;
const BORROWERS: ActorName[] = ["safe", "max", "near", "under"];
const FUNDED_ACTORS: ActorName[] = ["lp", "staker", "liquidator"];

const actorAddress = (name: string): string => {
  const address = (ACTORS as Record<string, string>)[name];
  if (!address) throw new Error(`unknown actor ${name}`);
  return address;
};

const GENESIS_ADDRESSES = Array.from(
  new Set([
    ...Array.from(accounts.values()),
    deployer,
    wallet1,
    wallet2,
    wallet3,
    wallet4,
    wallet5,
    wallet6,
    wallet7,
    wallet8,
    accounts.get("faucet") ?? "",
  ].filter((a) => a.length > 0)),
);

const STAKING_PRINCIPAL = `${deployer}.staking-v1`;

// Other system contracts that could plausibly hold native STX. state-v1 is tracked separately
// as the pool custodian; these should stay at zero, and including them makes the conservation
// check cover the whole system rather than only user wallets.
const OTHER_TRACKED_CONTRACTS = [
  `${deployer}.liquidity-provider-v1`,
  `${deployer}.borrower-v1`,
  `${deployer}.liquidator-v1`,
  `${deployer}.staking-v1`,
  `${deployer}.flash-loan-v1`,
  `${deployer}.governance-v1`,
  `${deployer}.test-gifter`,
  `${deployer}.mock-flash-loan-callback`,
  `${deployer}.mock-liquidator-with-flash-loan`,
];

type Op = { actor: string; op: string; args: Record<string, number> };

const OPERATIONS: Array<{ op: string; weight: number }> = [
  { op: "deposit", weight: 10 },
  { op: "withdraw", weight: 8 },
  { op: "addCollateral", weight: 12 },
  { op: "removeCollateral", weight: 6 },
  { op: "borrow", weight: 12 },
  { op: "repay", weight: 10 },
  { op: "liquidate", weight: 4 },
  { op: "stake", weight: 6 },
  { op: "unstake", weight: 4 },
  { op: "setPrice", weight: 8 },
  { op: "governance", weight: 2 },
  { op: "redeem", weight: 4 },
  { op: "repayOnBehalf", weight: 3 },
];
const TOTAL_WEIGHT = OPERATIONS.reduce((sum, entry) => sum + entry.weight, 0);
const DEBT_OPS = new Set(["borrow", "repay", "repayOnBehalf", "liquidate"]);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const amountWithin = (random: () => number, max: number): number => 1 + Math.floor(random() * max);

function pickOperation(random: () => number): string {
  let roll = random() * TOTAL_WEIGHT;
  for (const entry of OPERATIONS) {
    roll -= entry.weight;
    if (roll <= 0) return entry.op;
  }
  return OPERATIONS[OPERATIONS.length - 1].op;
}

function generate(seed: number, length: number): Op[] {
  const random = mulberry32(seed);
  const ops: Op[] = [];
  for (let i = 0; i < length; i++) {
    const op = pickOperation(random);
    switch (op) {
      case "deposit":
        ops.push({
          actor: FUNDED_ACTORS[Math.floor(random() * FUNDED_ACTORS.length)],
          op,
          args: { amount: amountWithin(random, 50_000) },
        });
        break;
      case "withdraw":
        ops.push({ actor: "lp", op, args: { amount: amountWithin(random, 20_000) } });
        break;
      case "addCollateral":
        ops.push({
          actor: BORROWERS[Math.floor(random() * BORROWERS.length)],
          op,
          args: { amount: amountWithin(random, 5) },
        });
        break;
      case "removeCollateral":
        ops.push({
          actor: BORROWERS[Math.floor(random() * BORROWERS.length)],
          op,
          args: { amount: amountWithin(random, 2) },
        });
        break;
      case "borrow":
        ops.push({
          actor: BORROWERS[Math.floor(random() * BORROWERS.length)],
          op,
          args: { amount: amountWithin(random, 20_000) },
        });
        break;
      case "repay":
        ops.push({
          actor: BORROWERS[Math.floor(random() * BORROWERS.length)],
          op,
          args: { amount: amountWithin(random, 10_000) },
        });
        break;
      case "redeem":
        ops.push({ actor: "lp", op, args: { amount: amountWithin(random, 20_000) } });
        break;
      case "repayOnBehalf":
        ops.push({
          actor: FUNDED_ACTORS[Math.floor(random() * FUNDED_ACTORS.length)],
          op,
          args: { target: Math.floor(random() * BORROWERS.length), amount: amountWithin(random, 10_000) },
        });
        break;
      case "liquidate":
        ops.push({
          actor: "liquidator",
          op,
          args: { target: Math.floor(random() * BORROWERS.length), amount: amountWithin(random, 20_000) },
        });
        break;
      case "stake":
        ops.push({ actor: "staker", op, args: { amount: amountWithin(random, 20_000) } });
        break;
      case "unstake":
        ops.push({ actor: "staker", op, args: { amount: amountWithin(random, 10_000) } });
        break;
      case "setPrice":
        ops.push({
          actor: "deployer",
          op,
          args: {
            price:
              SANE_SBTC_PRICE_MIN +
              Math.floor(random() * (SANE_SBTC_PRICE_MAX - SANE_SBTC_PRICE_MIN + 1)),
          },
        });
        break;
      case "governance":
        ops.push({ actor: "deployer", op, args: { action: Math.floor(random() * 3) } });
        break;
      default:
        throw new Error(`unhandled op ${op}`);
    }
  }
  return ops;
}

// ---------------------------------------------------------------------------
// Small Clarity parsing helpers.
// ---------------------------------------------------------------------------

type Cv = { type: string; value?: any };
type Fields = Record<string, Cv>;

const printFields = (res: any, action: string): Fields | null => {
  if (!res || !Array.isArray(res.events)) return null;
  for (const ev of res.events as any[]) {
    if (ev.event !== "print_event") continue;
    const fields = ev.data?.value?.value as Fields | undefined;
    if (fields && fields["action"]?.value === action) return fields;
  }
  return null;
};

const borrowRepayParams = (user: string): Fields => {
  const res = simnet.callReadOnlyFn(
    "state-v1",
    "get-borrow-repay-params",
    [Cl.principal(user)],
    deployer
  ).result as any;
  if (res.type !== "tuple") throw new Error(`get-borrow-repay-params returned ${res.type}`);
  return res.value as Fields;
};

const openInterestFields = (): Fields => {
  const res = simnet.callReadOnlyFn("state-v1", "get-open-interest", [], deployer).result as any;
  if (res.type !== "tuple") throw new Error(`get-open-interest returned ${res.type}`);
  return res.value as Fields;
};

const totalBorrowedAmount = (): bigint =>
  borrowRepayParams(deployer)["total-borrowed-amount"].value as bigint;

const positionBorrowed = (user: string): bigint => {
  const pos = positionOf(user);
  if (!pos) return 0n;
  return pos["borrowed-amount"].value as bigint;
};

const positionDebtShares = (user: string): bigint => {
  const pos = positionOf(user);
  if (!pos) return 0n;
  return pos["debt-shares"].value as bigint;
};

const positionCollateralNames = (user: string): string[] => {
  const pos = positionOf(user);
  if (!pos) return [];
  const list = (pos.collaterals?.value ?? []) as any[];
  return list.map((c: any) => String(c.value).split(".").pop() ?? String(c.value));
};

const readCollateralSettings = (
  token: string
): { maxLtv: bigint; liquidationLtv: bigint; liquidationPremium: bigint; decimals: bigint } | null => {
  const res = simnet.callReadOnlyFn(
    "state-v1",
    "get-collateral",
    [Cl.contractPrincipal(deployer, token)],
    deployer
  ).result as any;
  if (!res || res.type !== "some") return null;
  const fields = res.value.value as Fields;
  return {
    maxLtv: fields["max-ltv"].value as bigint,
    liquidationLtv: fields["liquidation-ltv"].value as bigint,
    liquidationPremium: fields["liquidation-premium"].value as bigint,
    decimals: fields.decimals.value as bigint,
  };
};

const healthFieldsOf = (user: string): Fields | null => {
  const res = healthOf(user) as any;
  if (!res || res.type !== "ok") return null;
  return res.value.value as Fields;
};

const divUp = (numerator: bigint, denominator: bigint): bigint => {
  if (denominator === 0n) throw new Error("division by zero in divUp");
  return (numerator + denominator - 1n) / denominator;
};

const toFixed = (amount: bigint, fromDecimals: bigint, toDecimals: bigint): bigint => {
  if (fromDecimals > toDecimals) return amount / 10n ** (fromDecimals - toDecimals);
  return amount * 10n ** (toDecimals - fromDecimals);
};

/** Mirrors borrower-v1's max-LTV check for `user`. */
function maxLtvStateOf(user: string): { debtAdjusted: bigint; totalMaxLtv: bigint } | null {
  const pos = positionOf(user);
  if (!pos) return null;
  const debtShares = pos["debt-shares"].value as bigint;
  const collaterals = (pos.collaterals?.value ?? []) as any[];
  const params = debtParams();
  const currentDebt =
    params.totalDebtShares === 0n
      ? debtShares
      : divUp(params.openInterest * debtShares, params.totalDebtShares);
  const marketPrice = converted_price(MARKET);
  const debtAdjusted = divUp(currentDebt * marketPrice, 100_000_000n);
  let totalMaxLtv = 0n;
  for (const cv of collaterals) {
    const token = String(cv.value).split(".").pop() as string;
    const amount = userCollateralOf(user, token) ?? 0n;
    const price = converted_price(token);
    const rawValue = (amount * price) / 100_000_000n;
    const settings = readCollateralSettings(token);
    if (!settings) continue;
    const value = toFixed(rawValue, settings.decimals, 6n);
    totalMaxLtv += (value * settings.maxLtv) / 100_000_000n;
  }
  return { debtAdjusted, totalMaxLtv };
}

// ---------------------------------------------------------------------------
// Setup and invariant checks.
// ---------------------------------------------------------------------------

function setupMarket(): void {
  baseSetup();
  initStaking(4);
  for (const name of BORROWERS) {
    mintSbtc(SBTC_PER_BORROWER, actorAddress(name));
  }
  deposit(LP_INITIAL, ACTORS.lp);
  deposit(STAKER_INITIAL, ACTORS.staker);
  setCaps({
    lp: Number(BASE_LP_CAP),
    debt: Number(BASE_DEBT_CAP),
    collateral: { [SBTC]: Number(BASE_COLLATERAL_CAP) },
    refill: 36_000,
    decay: 10_800,
  });
}

type PendingUnstake = { index: bigint; finalizationAt: bigint };

type PerOpStat = { attempts: number; succeeded: number; aborted: number };

type RunState = {
  lastSurplus: bigint | undefined;
  debtOps: number;
  initialSupply: bigint;
  initialTrackedStx: bigint;
  pendingUnstakes: PendingUnstake[];
  perOp: Record<string, PerOpStat>;
  subStats: { initiateUnstake: number; finalizeUnstake: number };
  abortCodes: Record<string, number>;
};

function createRunState(): RunState {
  const tracked =
    GENESIS_ADDRESSES.reduce((sum, addr) => sum + stxBalance(addr), 0n) +
    stxBalance(STATE) +
    OTHER_TRACKED_CONTRACTS.reduce((sum, contract) => sum + stxBalance(contract), 0n);
  const state: RunState = {
    lastSurplus: undefined,
    debtOps: 0,
    initialSupply: supplyOf(MARKET),
    initialTrackedStx: tracked,
    pendingUnstakes: [],
    perOp: {},
    subStats: { initiateUnstake: 0, finalizeUnstake: 0 },
    abortCodes: {},
  };
  // Verify the baseline state itself satisfies every invariant; lastSurplus is seeded here.
  verifyInvariants(state, "non-debt", false, "baseline after setup");
  return state;
}

function verifyInvariants(
  state: RunState,
  kind: "debt" | "non-debt",
  applied: boolean,
  label: string
): void {
  const problems: string[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    if (!ok) problems.push(`${name}: ${detail}`);
  };

  // --- Native STX conservation across the tracked system ---
  const stateStx = stxBalance(STATE);
  const free = freeLiquidity();
  check("free-liquidity-matches-state-balance", stateStx === free, `state=${stateStx} free=${free}`);
  const supply = supplyOf(MARKET);
  check(
    "stx-supply-constant",
    supply === state.initialSupply,
    `initial=${state.initialSupply} now=${supply}`
  );
  const balances: Array<{ addr: string; bal: bigint }> = [];
  let trackedSum = stateStx;
  for (const addr of GENESIS_ADDRESSES) {
    const bal = stxBalance(addr);
    balances.push({ addr, bal });
    check("stx-balance-nonnegative", bal >= 0n, `${addr}=${bal}`);
    trackedSum += bal;
  }
  for (const contract of OTHER_TRACKED_CONTRACTS) {
    const bal = stxBalance(contract);
    check("stx-contract-balance-nonnegative", bal >= 0n, `${contract}=${bal}`);
    trackedSum += bal;
  }
  check(
    "stx-tracked-sum-within-supply",
    trackedSum <= supply,
    `tracked=${trackedSum} supply=${supply}`
  );
  check(
    "stx-tracked-sum-does-not-grow",
    trackedSum <= state.initialTrackedStx,
    `initial=${state.initialTrackedStx} now=${trackedSum}`
  );
  check("market-price-fixed", converted_price(MARKET) === MARKET_PRICE, `price=${converted_price(MARKET)}`);

  // --- LP token supply vs holders ---
  const lp = lpParams();
  const lpSupplyResponse = simnet.callReadOnlyFn("state-v1", "get-total-supply", [], deployer)
    .result as any;
  const lpSupplyState =
    lpSupplyResponse?.type === "ok" ? (lpSupplyResponse.value.value as bigint) : -1n;
  const lpSupplyToken = supplyOf(STATE);
  check(
    "lp-supply-consistency",
    lpSupplyState === lpSupplyToken && lpSupplyToken === lp.totalShares,
    `state=${lpSupplyState} token=${lpSupplyToken} lp-params=${lp.totalShares}`
  );
  const lpHolders = [...GENESIS_ADDRESSES, STAKING_PRINCIPAL, NULL_ADDRESS];
  let lpSum = 0n;
  for (const holder of lpHolders) {
    const bal = tokenBalance(STATE, holder);
    check("lp-balance-nonnegative", bal >= 0n, `${holder}=${bal}`);
    lpSum += bal;
  }
  check(
    "lp-holdings-equal-supply",
    lpSum === lpSupplyState,
    `holders=${lpSum} supply=${lpSupplyState}`
  );

  // --- Accounting (e2e invariants.ts) ---
  const oi = openInterestFields();
  const lpOI = oi["lp-open-interest"].value as bigint;
  const stakedOI = oi["staked-open-interest"].value as bigint;
  const protocolOI = oi["protocol-open-interest"].value as bigint;
  check(
    "open-interest-buckets-nonnegative",
    lpOI >= 0n && stakedOI >= 0n && protocolOI >= 0n,
    `lp=${lpOI} staked=${stakedOI} protocol=${protocolOI}`
  );
  const openInterest = lpOI + stakedOI + protocolOI;
  const dp = debtParams();
  check(
    "open-interest-sum",
    openInterest === dp.openInterest,
    `buckets=${openInterest} debt-params=${dp.openInterest}`
  );
  const totalAssets = lp.totalAssets;
  const reserve = reserveBalance();
  const borrowable = borrowableBalance();
  const cash = stateStx;
  const surplus = cash + openInterest - protocolOI - reserve - totalAssets;
  if (state.lastSurplus === undefined) {
    check("accounting-baseline", surplus === 0n, `surplus=${surplus}`);
    state.lastSurplus = surplus;
  } else {
    const delta = surplus - state.lastSurplus;
    state.lastSurplus = surplus;
    const isDebt = kind === "debt" && applied;
    if (isDebt) state.debtOps += 1;
    const allowed = isDebt ? ROUNDING_TOLERANCE : 0n;
    check(
      "accounting-step-drift",
      delta >= 0n && delta <= allowed,
      `kind=${kind} applied=${applied} delta=${delta} surplus=${surplus} allowed=0..${allowed}`
    );
  }
  const maxDrift = ROUNDING_TOLERANCE * BigInt(Math.max(state.debtOps, 1));
  check(
    "accounting-surplus",
    surplus >= 0n && surplus <= maxDrift,
    `assets=${totalAssets} cash=${cash} debt=${openInterest} protocol=${protocolOI} reserve=${reserve} surplus=${surplus} max=${maxDrift}`
  );
  check(
    "accounting-no-underflow",
    totalAssets <= cash + openInterest && openInterest >= 0n && reserve >= 0n,
    `assets=${totalAssets} cash+debt=${cash + openInterest}`
  );

  // --- Reserve / borrowable relationships ---
  check("reserve-lte-free-liquidity", reserve <= free, `reserve=${reserve} free=${free}`);
  check("borrowable-lte-free-liquidity", borrowable <= free, `borrowable=${borrowable} free=${free}`);
  check(
    "borrowable-lte-total-assets",
    borrowable <= totalAssets,
    `borrowable=${borrowable} total-assets=${totalAssets}`
  );
  // With the protocol-reserve term, borrowable tracks total-assets - open-interest + protocol-interest.
  const expectedBorrowable = totalAssets - openInterest + protocolOI;
  check(
    "borrowable-total-assets-relationship",
    expectedBorrowable >= 0n && borrowable === expectedBorrowable,
    `borrowable=${borrowable} total-assets=${totalAssets} open-interest=${openInterest} protocol=${protocolOI} expected=${expectedBorrowable}`
  );

  // --- Global principal vs sum of positions (#99 / #93038) ---
  const totalBorrowed = totalBorrowedAmount();
  let sumPositions = 0n;
  const posParts: string[] = [];
  for (const addr of GENESIS_ADDRESSES) {
    const borrowed = positionBorrowed(addr);
    check("position-principal-nonnegative", borrowed >= 0n, `${addr}=${borrowed}`);
    sumPositions += borrowed;
    const shares = positionDebtShares(addr);
    if (borrowed > 0n || shares > 0n) posParts.push(`${addr}:${borrowed}/${shares}`);
  }
  check(
    "principal-equals-sum-of-positions",
    totalBorrowed === sumPositions,
    `global=${totalBorrowed} sum=${sumPositions} positions=[${posParts.join(",")}]`
  );
  check(
    "open-interest-covers-principal",
    openInterest >= totalBorrowed,
    `open-interest=${openInterest} total-borrowed=${totalBorrowed}`
  );

  // --- Collateral accounting ---
  let sumCollateral = 0n;
  for (const addr of GENESIS_ADDRESSES) {
    const amount = userCollateralOf(addr, SBTC) ?? 0n;
    check("user-collateral-nonnegative", amount >= 0n, `${addr}=${amount}`);
    sumCollateral += amount;
  }
  const stateSbtc = tokenBalance(SBTC, STATE);
  check(
    "collateral-accounting",
    sumCollateral === stateSbtc,
    `user-collaterals=${sumCollateral} state-balance=${stateSbtc}`
  );

  // --- Caps buckets never negative ---
  const lpBucket = capBucket("get-lp-bucket");
  const debtBucket = capBucket("get-debt-bucket");
  const collBucket = capBucket("get-collateral-bucket", SBTC);
  check(
    "cap-buckets-nonnegative",
    lpBucket >= 0n && debtBucket >= 0n && collBucket >= 0n,
    `lp=${lpBucket} debt=${debtBucket} collateral=${collBucket}`
  );

  if (problems.length > 0) {
    throw new Error(`invariant failure after ${label}:\n  ${problems.join("\n  ")}`);
  }
}

// ---------------------------------------------------------------------------
// Post-op checks (max LTV, liquidation health, cap event bounds).
// ---------------------------------------------------------------------------

function postOpChecks(op: Op, outcome: OpOutcome, state: RunState, label: string): void {
  if (!outcome.ok) return;
  const problems: string[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    if (!ok) problems.push(`${name}: ${detail}`);
  };
  const res = outcome.res;

  if (op.op === "borrow" || op.op === "removeCollateral") {
    const actor = actorAddress(op.actor);
    const ltv = maxLtvStateOf(actor);
    if (ltv) {
      check(
        "max-ltv-after-successful-borrow-or-remove",
        ltv.debtAdjusted <= ltv.totalMaxLtv,
        `actor=${actor} debt=${ltv.debtAdjusted} max=${ltv.totalMaxLtv}`
      );
    }
  }

  if (op.op === "liquidate") {
    const fields = printFields(res, "liquidate-collateral");
    if (!fields) {
      problems.push("liquidation print missing");
    } else {
      const accountHealth = fields["account-health"];
      const health = accountHealth?.value?.["position-health"]?.value as bigint | undefined;
      if (health === undefined) {
        problems.push("liquidation print missing account-health.position-health");
      } else {
        check(
          "liquidation-post-health",
          health <= LIQUIDATION_HEALTH_BUFFER,
          `post-health=${health} allowed<=${LIQUIDATION_HEALTH_BUFFER}`
        );
      }
    }
  }

  if (op.op === "withdraw" || op.op === "redeem") {
    const factor = capBucket("get-lp-cap-factor");
    if (factor !== 0n) {
      const sync = printFields(res, "sync-lp-bucket");
      let amount: bigint | undefined;
      if (op.op === "withdraw") {
        amount = BigInt(op.args.amount) * STX_UNIT;
      } else {
        const withdrawPrint = printFields(res, "withdraw");
        amount = withdrawPrint?.["assets"]?.value as bigint | undefined;
      }
      check("lp-sync-event-present", sync !== null, `${op.op} with lp factor ${factor} had no sync-lp-bucket print`);
      if (sync) {
        const newBucket = sync["new-lp-bucket-value"]?.value as bigint | undefined;
        check("lp-sync-bucket-present", newBucket !== undefined, "missing new-lp-bucket-value");
        if (newBucket !== undefined && amount !== undefined) {
          check(
            "successful-lp-withdraw-within-bucket",
            amount <= newBucket,
            `${op.op} amount=${amount} synced-bucket=${newBucket}`
          );
          const after = capBucket("get-lp-bucket");
          check(
            "lp-bucket-debited",
            after === newBucket - amount,
            `${op.op} bucket=${after} expected=${newBucket - amount}`
          );
        }
      }
    }
  }

  if (op.op === "borrow") {
    const factor = capBucket("get-debt-cap-factor");
    if (factor !== 0n) {
      const sync = printFields(res, "sync-debt-bucket");
      const amount = BigInt(op.args.amount) * STX_UNIT;
      check("debt-sync-event-present", sync !== null, `borrow with debt factor ${factor} had no sync-debt-bucket print`);
      if (sync) {
        const newBucket = sync["new-debt-bucket-value"]?.value as bigint | undefined;
        check("debt-sync-bucket-present", newBucket !== undefined, "missing new-debt-bucket-value");
        if (newBucket !== undefined) {
          check(
            "successful-borrow-within-bucket",
            amount <= newBucket,
            `borrow amount=${amount} synced-bucket=${newBucket}`
          );
          const after = capBucket("get-debt-bucket");
          check(
            "debt-bucket-debited",
            after === newBucket - amount,
            `borrow bucket=${after} expected=${newBucket - amount}`
          );
        }
      }
    }
  }

  if (op.op === "removeCollateral") {
    const factor = capBucket("get-collateral-cap-factor", SBTC);
    if (factor !== 0n) {
      const sync = printFields(res, "sync-collateral-bucket");
      const amount = BigInt(op.args.amount) * SBTC_UNIT;
      check(
        "collateral-sync-event-present",
        sync !== null,
        `removeCollateral with collateral factor ${factor} had no sync-collateral-bucket print`
      );
      if (sync) {
        const newBucket = sync["new-collateral-bucket-value"]?.value as bigint | undefined;
        check("collateral-sync-bucket-present", newBucket !== undefined, "missing new-collateral-bucket-value");
        if (newBucket !== undefined) {
          check(
            "successful-collateral-withdraw-within-bucket",
            amount <= newBucket,
            `removeCollateral amount=${amount} synced-bucket=${newBucket}`
          );
          const after = capBucket("get-collateral-bucket", SBTC);
          check(
            "collateral-bucket-debited",
            after === newBucket - amount,
            `removeCollateral bucket=${after} expected=${newBucket - amount}`
          );
        }
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`post-op invariant failure after ${label}:\n  ${problems.join("\n  ")}`);
  }
}

// ---------------------------------------------------------------------------
// Op execution.
// ---------------------------------------------------------------------------

type OpOutcome = { ok: true; res?: any } | { ok: false; code: bigint; res?: any };

function classify(res: any, description: string): OpOutcome {
  if (!res || !res.result) throw new Error(`${description}: call returned no result`);
  const result = res.result as Cv;
  if (result.type === "ok") return { ok: true, res };
  if (result.type === "err") {
    if (result.value?.type !== "uint") {
      throw new Error(`${description}: non-uint contract error ${JSON.stringify(result.value)}`);
    }
    return { ok: false, code: result.value.value as bigint, res };
  }
  throw new Error(`${description}: unexpected Clarity result type ${result.type}`);
}

function readPendingWithdrawal(
  user: string,
  index: bigint
): { shares: bigint; finalizationAt: bigint } | null {
  const res = simnet.callReadOnlyFn(
    "staking-v1",
    "get-withdrawal",
    [Cl.principal(user), Cl.uint(index)],
    deployer
  ).result as any;
  if (!res || res.type === "none") return null;
  const fields = res.value.value as Fields;
  return {
    shares: fields["withdrawal-shares"].value as bigint,
    finalizationAt: fields["finalization-at"].value as bigint,
  };
}

function executeOp(op: Op, state: RunState): OpOutcome {
  const actor =
    op.actor === "deployer"
      ? deployer
      : op.op === "withdraw" || op.op === "redeem"
        ? ACTORS.lp
        : actorAddress(op.actor);
  switch (op.op) {
    case "deposit":
      return classify(tryDeposit(BigInt(op.args.amount) * STX_UNIT, actor), "deposit");
    case "withdraw":
      return classify(tryWithdraw(BigInt(op.args.amount) * STX_UNIT, ACTORS.lp), "withdraw");
    case "redeem":
      return classify(
        simnet.callPublicFn(
          "liquidity-provider-v1",
          "redeem",
          [Cl.uint(BigInt(op.args.amount) * STX_UNIT), Cl.principal(actor)],
          actor
        ),
        "redeem"
      );
    case "addCollateral":
      return classify(
        tryAddCollateral(SBTC, BigInt(op.args.amount) * SBTC_UNIT, actor),
        "addCollateral"
      );
    case "removeCollateral":
      return classify(
        tryRemoveCollateral(SBTC, BigInt(op.args.amount) * SBTC_UNIT, actor),
        "removeCollateral"
      );
    case "borrow":
      return classify(tryBorrow(BigInt(op.args.amount) * STX_UNIT, actor), "borrow");
    case "repay":
      return classify(tryRepay(BigInt(op.args.amount) * STX_UNIT, actor), "repay");
    case "repayOnBehalf": {
      const targets = BORROWERS.map(actorAddress);
      let target = targets[op.args.target % targets.length];
      for (const candidate of targets) {
        if (positionDebtShares(candidate) > 0n) {
          target = candidate;
          break;
        }
      }
      return classify(
        tryRepay(BigInt(op.args.amount) * STX_UNIT, actor, target),
        "repayOnBehalf"
      );
    }
    case "liquidate": {
      const targets = BORROWERS.map(actorAddress);
      let target = targets[op.args.target % targets.length];
      let chosen: {
        user: string;
        borrowedBlock: bigint;
        debtAdjusted: bigint;
        totalLiquidLtv: bigint;
      } | null = null;
      for (const candidate of targets) {
        const pos = positionOf(candidate);
        if (!pos) continue;
        if ((pos["borrowed-amount"].value as bigint) === 0n) continue;
        if (!positionCollateralNames(candidate).includes(SBTC)) continue;
        if ((userCollateralOf(candidate, SBTC) ?? 0n) === 0n) continue;
        const hf = healthFieldsOf(candidate);
        if (!hf) continue;
        const debtAdjusted = hf["current-debt-adjusted"].value as bigint;
        const totalLiquidLtv = hf["total-liquid-ltv"].value as bigint;
        if (debtAdjusted === 0n || totalLiquidLtv === 0n) continue;
        chosen = {
          user: candidate,
          borrowedBlock: pos["borrowed-block"].value as bigint,
          debtAdjusted,
          totalLiquidLtv,
        };
        target = candidate;
        break;
      }
      let restorePrice: bigint | undefined;
      const previousPrice = converted_price(SBTC);
      try {
        if (chosen) {
          const height = BigInt(simnet.blockHeight);
          if (height < chosen.borrowedBlock + 6n) {
            advance(Number(chosen.borrowedBlock + 6n - height));
          }
          const adjustedPrice =
            (previousPrice * chosen.debtAdjusted * 98n) / (chosen.totalLiquidLtv * 100n);
          const nextPrice = adjustedPrice > 0n ? adjustedPrice : 1n;
          if (nextPrice !== previousPrice) {
            set_price_without_scaling(SBTC, nextPrice, deployer);
            restorePrice = previousPrice;
          }
        }
        return classify(
          tryLiquidate(SBTC, target, BigInt(op.args.amount) * STX_UNIT, 0n, ACTORS.liquidator),
          "liquidate"
        );
      } finally {
        if (restorePrice !== undefined) {
          set_price_without_scaling(SBTC, restorePrice, deployer);
        }
      }
    }
    case "stake":
      return classify(
        simnet.callPublicFn("staking-v1", "stake", [Cl.uint(BigInt(op.args.amount) * STX_UNIT)], actor),
        "stake"
      );
    case "unstake": {
      const height = BigInt(simnet.blockHeight);
      const eligibleIdx = state.pendingUnstakes.findIndex((p) => p.finalizationAt <= height + 1n);
      if (eligibleIdx >= 0) {
        const pending = state.pendingUnstakes[eligibleIdx];
        const outcome = classify(
          simnet.callPublicFn(
            "staking-v1",
            "finalize-unstake",
            [Cl.uint(pending.index)],
            actor
          ),
          "finalizeUnstake"
        );
        if (outcome.ok) {
          state.pendingUnstakes.splice(eligibleIdx, 1);
          state.subStats.finalizeUnstake += 1;
        }
        return outcome;
      }
      const outcome = classify(
        simnet.callPublicFn(
          "staking-v1",
          "initiate-unstake",
          [Cl.uint(BigInt(op.args.amount) * STX_UNIT)],
          actor
        ),
        "initiateUnstake"
      );
      if (outcome.ok) {
        const result = outcome.res.result as Cv;
        const index = result.value.value as bigint;
        const pending = readPendingWithdrawal(actor, index);
        if (!pending) throw new Error(`initiate-unstake returned index ${index} but no withdrawal stored`);
        state.pendingUnstakes.push({ index, finalizationAt: pending.finalizationAt });
        state.subStats.initiateUnstake += 1;
      }
      return outcome;
    }
    case "setPrice": {
      const nextPrice = BigInt(op.args.price) * EIGHT_DECIMALS;
      set_price_without_scaling(SBTC, nextPrice, deployer);
      return { ok: true };
    }
    case "governance": {
      const tempCap =
        op.args.action === 0 ? 0n : op.args.action === 1 ? 50_000_000n : 10_000_000n;
      const first = classify(
        simnet.callPublicFn("withdrawal-caps-v1", "set-lp-cap", [Cl.uint(tempCap)], deployer),
        "set-lp-cap temp"
      );
      if (!first.ok) return first;
      const restore = classify(
        simnet.callPublicFn(
          "withdrawal-caps-v1",
          "set-lp-cap",
          [Cl.uint(BASE_LP_CAP)],
          deployer
        ),
        "set-lp-cap restore"
      );
      if (!restore.ok) {
        throw new Error(`failed to restore lp cap after governance toggle: err u${restore.code}`);
      }
      return { ok: true, res: restore.res };
    }
    default:
      throw new Error(`unknown fuzz op ${op.op}`);
  }
}

// ---------------------------------------------------------------------------
// Fuzz runner.
// ---------------------------------------------------------------------------

type OpStatLine = {
  sequence: number;
  length: number;
  succeeded: number;
  aborted: number;
  ratio: number;
};

function runOpList(ops: Op[], state: RunState, labelPrefix: string, sequence?: number): OpStatLine {
  let succeeded = 0;
  let aborted = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const stat = (state.perOp[op.op] ??= { attempts: 0, succeeded: 0, aborted: 0 });
    stat.attempts += 1;
    const label =
      sequence === undefined
        ? `${labelPrefix} op #${i} ${JSON.stringify(op)}`
        : `${labelPrefix} sequence ${sequence} op #${i} ${JSON.stringify(op)}`;
    let outcome: OpOutcome;
    try {
      outcome = executeOp(op, state);
    } catch (error) {
      throw new Error(
        `[${labelPrefix}] op #${i} ${JSON.stringify(op)} threw instead of returning a contract result: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    if (outcome.ok) {
      succeeded += 1;
      stat.succeeded += 1;
    } else {
      aborted += 1;
      stat.aborted += 1;
      const codeKey = `u${outcome.code}`;
      state.abortCodes[codeKey] = (state.abortCodes[codeKey] ?? 0) + 1;
    }
    const kind = DEBT_OPS.has(op.op) ? "debt" : "non-debt";
    verifyInvariants(state, kind, outcome.ok, label);
    postOpChecks(op, outcome, state, label);
  }
  return {
    sequence: sequence ?? 0,
    length: ops.length,
    succeeded,
    aborted,
    ratio: ops.length > 0 ? succeeded / ops.length : 0,
  };
}

function assertFuzzGates(state: RunState, label: string): {
  totalOps: number;
  totalSucceeded: number;
  totalAborted: number;
  ratio: number;
} {
  const entries = Object.entries(state.perOp);
  const totalAttempts = entries.reduce((sum, [, stat]) => sum + stat.attempts, 0);
  const totalSucceeded = entries.reduce((sum, [, stat]) => sum + stat.succeeded, 0);
  const totalAborted = entries.reduce((sum, [, stat]) => sum + stat.aborted, 0);
  const ratio = totalAttempts > 0 ? totalSucceeded / totalAttempts : 0;

  for (const { op, weight } of OPERATIONS) {
    const stat = state.perOp[op] ?? { attempts: 0, succeeded: 0, aborted: 0 };
    const weightRatio = weight / TOTAL_WEIGHT;
    expect(
      stat.attempts,
      `${label}: op ${op} (weight ${weight}/${TOTAL_WEIGHT}) must be attempted`
    ).toBeGreaterThanOrEqual(1);
    if (weightRatio > MIN_OP_WEIGHT_RATIO) {
      expect(
        stat.attempts,
        `${label}: op ${op} above 5% weight must be attempted at least ${MIN_OP_ATTEMPTS} times`
      ).toBeGreaterThanOrEqual(MIN_OP_ATTEMPTS);
    }
    if (stat.attempts >= MIN_OP_ATTEMPTS) {
      const opRatio = stat.succeeded / stat.attempts;
      expect(
        opRatio,
        `${label}: op ${op} succeeded ${stat.succeeded}/${stat.attempts}; expected >= ${MIN_OP_RATIO}`
      ).toBeGreaterThanOrEqual(MIN_OP_RATIO);
    }
  }
  expect(
    ratio,
    `${label}: success ratio ${totalSucceeded}/${totalAttempts} below ${MIN_SUCCESS_RATIO}`
  ).toBeGreaterThanOrEqual(MIN_SUCCESS_RATIO);

  return {
    totalOps: totalAttempts,
    totalSucceeded,
    totalAborted,
    ratio,
  };
}

function formatPerOp(state: RunState): string {
  return Object.entries(state.perOp)
    .map(([op, stat]) => `${op} ${stat.succeeded}/${stat.attempts}`)
    .join(", ");
}

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------

describe("STX market token (sBTC collateral): fuzz and invariants", () => {
  beforeEach(() => {
    setupMarket();
  });

  it(
    "fuzz: 10 seeded sequences of 20-40 ops preserve all invariants",
    () => {
      const state = createRunState();
      const sequenceLines: OpStatLine[] = [];
      for (let index = 0; index < FUZZ_SEQUENCES; index++) {
        const seed = DEFAULT_SEED + index;
        const length =
          FUZZ_MIN_OPS + ((DEFAULT_SEED + index * 7919) % (FUZZ_MAX_OPS - FUZZ_MIN_OPS + 1));
        const ops = generate(seed, length);
        expect(ops.length).toBeGreaterThanOrEqual(FUZZ_MIN_OPS);
        expect(ops.length).toBeLessThanOrEqual(FUZZ_MAX_OPS);
        const line = runOpList(ops, state, "fuzz", index);
        sequenceLines.push(line);
      }
      const summary = assertFuzzGates(state, "fuzz");
      console.log(
        `fuzz sequences: ${sequenceLines
          .map(
            (line) =>
              `seq${line.sequence + 1}[seed ${DEFAULT_SEED + line.sequence}] ${line.succeeded}/${line.length} (${(
                line.ratio * 100
              ).toFixed(1)}%)`
          )
          .join("; ")}`
      );
      console.log(
        `fuzz total: ${summary.totalSucceeded}/${summary.totalOps} succeeded (${(
          summary.ratio * 100
        ).toFixed(1)}%), ${summary.totalAborted} expected aborts; initiate=${state.subStats.initiateUnstake} finalize=${state.subStats.finalizeUnstake}; per-op ${formatPerOp(
          state
        )}`
      );
    },
    300_000
  );

  it(
    "conservation: 200-op long sequence keeps native STX, LP supply, principal and collateral accounting",
    () => {
      const state = createRunState();
      const seed = DEFAULT_SEED + 100_003;
      const ops = generate(seed, 200);
      expect(ops.length).toBe(200);
      const line = runOpList(ops, state, "conservation");

      // Explicit final conservation assertions (in addition to per-op invariants).
      const supply = supplyOf(MARKET);
      expect(supply, "native STX supply stays constant").toBe(state.initialSupply);
      const stateStx = stxBalance(STATE);
      expect(stateStx, "state-v1 native STX equals free-liquidity").toBe(freeLiquidity());
      let tracked = stateStx;
      for (const addr of GENESIS_ADDRESSES) {
        const bal = stxBalance(addr);
        expect(bal, `STX balance of ${addr} never negative`).toBeGreaterThanOrEqual(0n);
        tracked += bal;
      }
      for (const contract of OTHER_TRACKED_CONTRACTS) {
        const bal = stxBalance(contract);
        expect(bal, `STX balance of ${contract} never negative`).toBeGreaterThanOrEqual(0n);
        tracked += bal;
      }
      expect(tracked, "tracked native STX never exceeds stx-liquid-supply").toBeLessThanOrEqual(
        supply
      );
      expect(tracked, "tracked native STX never grows").toBeLessThanOrEqual(
        state.initialTrackedStx
      );

      const lpHolders = [...GENESIS_ADDRESSES, STAKING_PRINCIPAL, NULL_ADDRESS];
      const lpSum = lpHolders.reduce((sum, holder) => sum + tokenBalance(STATE, holder), 0n);
      expect(lpSum, "sum of all LP token balances equals supply").toBe(supplyOf(STATE));
      expect(positionBorrowedTotal(), "global principal equals sum of stored principals").toBe(
        totalBorrowedAmount()
      );
      expect(openInterestTotal(), "open interest covers global principal").toBeGreaterThanOrEqual(
        totalBorrowedAmount()
      );
      expect(
        GENESIS_ADDRESSES.reduce((sum, addr) => sum + (userCollateralOf(addr, SBTC) ?? 0n), 0n),
        "user collateral sums to state-v1's sBTC balance"
      ).toBe(tokenBalance(SBTC, STATE));

      const summary = assertFuzzGates(state, "conservation");
      console.log(
        `conservation: ${line.succeeded}/${line.length} ops succeeded (${(
          line.ratio * 100
        ).toFixed(1)}%), ${line.aborted} expected aborts; per-op ${formatPerOp(state)}`
      );
      expect(summary.totalOps).toBe(200);
    },
    300_000
  );

  it(
    "two-position partial liquidation and batch liquidation keep global principal equal to the sum of stored principals",
    () => {
      const state = createRunState();
      const A = ACTORS.safe;
      const B = ACTORS.max;
      const liquidator = ACTORS.liquidator;

      for (const borrower of [A, B]) {
        const addRes = classify(
          tryAddCollateral(SBTC, SBTC_UNIT, borrower),
          `addCollateral ${borrower}`
        );
        expect(addRes.ok, `addCollateral for ${borrower}`).toBe(true);
        verifyInvariants(state, "non-debt", true, "directed addCollateral");
        postOpChecks(
          { actor: "safe", op: "addCollateral", args: { amount: 1 } },
          addRes,
          state,
          "directed addCollateral"
        );
      }

      const borrowA = classify(tryBorrow(20_000n * STX_UNIT, A), "borrow A");
      expect(borrowA.ok, "A borrows 20,000 STX").toBe(true);
      verifyInvariants(state, "debt", true, "directed borrow A");
      postOpChecks(
        { actor: "safe", op: "borrow", args: { amount: 20_000 } },
        borrowA,
        state,
        "directed borrow A"
      );

      const borrowB = classify(tryBorrow(18_000n * STX_UNIT, B), "borrow B");
      expect(borrowB.ok, "B borrows 18,000 STX").toBe(true);
      verifyInvariants(state, "debt", true, "directed borrow B");
      postOpChecks(
        { actor: "max", op: "borrow", args: { amount: 18_000 } },
        borrowB,
        state,
        "directed borrow B"
      );
      expect(totalBorrowedAmount(), "global principal tracks both borrows").toBe(
        positionBorrowed(A) + positionBorrowed(B)
      );

      // Accrue interest and do a small repay on A so principal and accrued interest diverge.
      advance(20);
      const repayA = classify(tryRepay(100n * STX_UNIT, A), "repay A");
      expect(repayA.ok, "A repays 100 STX").toBe(true);
      verifyInvariants(state, "debt", true, "directed repay A");
      expect(totalBorrowedAmount(), "global principal after partial repay").toBe(
        positionBorrowed(A) + positionBorrowed(B)
      );

      // Move sBTC to a price where both positions are liquidatable without bad debt.
      const price = 5_600n * EIGHT_DECIMALS;
      set_price_without_scaling(SBTC, price, deployer);
      advance(10);
      expect(converted_price(SBTC)).toBe(price);

      const quoteA = liquidationData(A, SBTC, 10n ** 30n);
      expect((quoteA as any).type, "liquidation quote for A").toBe("ok");
      const quoteAFields = (quoteA as any).value.value as Fields;
      const repayAllowedA = quoteAFields["repay-amount"].value as bigint;
      expect(repayAllowedA, "A has a non-zero liquidation repay-allowed").toBeGreaterThan(1n);

      const borrowedABeforePartial = positionBorrowed(A);
      const borrowedBBeforePartial = positionBorrowed(B);
      const partialAmount = repayAllowedA / 2n;
      expect(partialAmount, "partial liquidation amount is non-zero").toBeGreaterThan(0n);
      const partialResult = classify(
        tryLiquidate(SBTC, A, partialAmount, 0n, liquidator),
        "partial liquidate A"
      );
      expect(partialResult.ok, "partial liquidation of A succeeds").toBe(true);
      verifyInvariants(state, "debt", true, "directed partial liquidation A");
      postOpChecks(
        { actor: "liquidator", op: "liquidate", args: { target: 0, amount: 0 } },
        partialResult,
        state,
        "directed partial liquidation A"
      );
      expect(
        positionDebtShares(A),
        "partial liquidation leaves A with debt shares"
      ).toBeGreaterThan(0n);
      expect(
        positionBorrowed(A),
        "partial liquidation reduces A's stored principal but does not clear it"
      ).toBeLessThan(borrowedABeforePartial);
      expect(
        positionBorrowed(A),
        "partial liquidation does not wipe A's principal"
      ).toBeGreaterThan(0n);
      expect(positionBorrowed(B), "partial liquidation of A leaves B's principal unchanged").toBe(
        borrowedBBeforePartial
      );
      expect(
        totalBorrowedAmount(),
        "#93038: global principal equals sum of stored principals after partial liquidation"
      ).toBe(positionBorrowed(A) + positionBorrowed(B));

      // Batch-liquidate both remaining unhealthy positions.
      const collateralABefore = userCollateralOf(A, SBTC) ?? 0n;
      const collateralBBefore = userCollateralOf(B, SBTC) ?? 0n;
      const batchResult = classify(
        tryBatchLiquidate(
          SBTC,
          [
            { user: A, repay: 10n ** 30n, minCollateral: 0n },
            { user: B, repay: 10n ** 30n, minCollateral: 0n },
          ],
          liquidator
        ),
        "batch liquidate A and B"
      );
      expect(batchResult.ok, "batch liquidation succeeds for both positions").toBe(true);
      verifyInvariants(state, "debt", true, "directed batch liquidation A and B");
      expect(
        totalBorrowedAmount(),
        "#93038: global principal equals sum of stored principals after batch liquidation"
      ).toBe(positionBorrowed(A) + positionBorrowed(B));
      expect(
        userCollateralOf(A, SBTC) ?? 0n,
        "A lost collateral in the batch liquidation"
      ).toBeLessThan(collateralABefore);
      expect(
        userCollateralOf(B, SBTC) ?? 0n,
        "B lost collateral in the batch liquidation"
      ).toBeLessThan(collateralBBefore);
    },
    120_000
  );
});

function positionBorrowedTotal(): bigint {
  return GENESIS_ADDRESSES.reduce((sum, addr) => sum + positionBorrowed(addr), 0n);
}

function openInterestTotal(): bigint {
  const oi = openInterestFields();
  return (
    (oi["lp-open-interest"].value as bigint) +
    (oi["staked-open-interest"].value as bigint) +
    (oi["protocol-open-interest"].value as bigint)
  );
}
