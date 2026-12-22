// Pre-STX-market sweep reproductions (row b639dc59 / GRNT-3981).
// Second wave beyond the four named candidates: known unfixed issues from pending-fixes.md,
// the Immunefi queue, and the unverified #97-review leads.
import { beforeEach, describe, expect, it } from "vitest";
import { Cl, ClarityType, ClarityVersion } from "@stacks/transactions";
import {
  EIGHT_DECIMALS,
  SBTC,
  SIX_DECIMALS,
  addCollateral,
  advance,
  baseSetup,
  borrow,
  borrowableBalance,
  deployer,
  deposit,
  freeLiquidity,
  initStaking,
  liquidate,
  mintSbtc,
  positionOf,
  repay,
  reserveBalance,
  stake,
  tryRepay,
  tryBorrow,
  wallet1,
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

describe("sweep: bad-debt socialization double-subtracts borrowable-balance", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("lowers borrowable-balance by the socialized debt again and freezes borrowable cash", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    initStaking();
    stake(5_000_000_000n, wallet4); // 5,000 STX of staked LP
    const reserve = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(4_000_000_000n)],
      deployer
    );
    expect(reserve.result, "reserve funded").toBeOk(Cl.bool(true));
    zeroIr();

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(120_000n * ONE_STX, wallet1); // $30,000 at $0.25
    setPrice(SBTC, 20_000n * EIGHT_DECIMALS); // bad-debt price
    advance(5);

    liquidate(SBTC, wallet1, 100_000_000_000n, ONE_BTC, wallet5);

    // The invariant maintained by every cash path is borrowable == free - reserve
    // (the 85409 triage). Socialization breaks it by the full socialized debt:
    // the staked-slash and LP legs lower borrowable with no cash movement, and
    // reserve consumption frees cash without crediting borrowable back.
    const free = freeLiquidity();
    const reserveNow = reserveBalance();
    const borrowable = borrowableBalance();
    expect(reserveNow, "reserve fully consumed").toBe(0n);
    expect(free - reserveNow - borrowable, "understated by the full socialized debt").toBe(
      47_272_727_272n
    );

    // Functional impact: the borrower gate rejects past the understated counter
    // even though available-liquidity (free - reserve) covers the amount.
    mintSbtc(100n * ONE_BTC, wallet5);
    addCollateral(SBTC, 100n * ONE_BTC, wallet5);
    const lost = free - reserveNow - borrowable;
    expect(lost).toBeGreaterThan(0n);
    const blocked = tryBorrow(borrowable + 1n, wallet5);
    expect(
      blocked.result,
      "borrow one unit past the understated counter is rejected u20001"
    ).toBeErr(Cl.uint(20001));

    // Draw the counter down to zero: lending is now frozen with `lost` cash free.
    borrow(borrowable, wallet5);
    expect(borrowableBalance()).toBe(0n);
    expect(freeLiquidity() - reserveBalance(), "free cash still exists").toBe(lost);
    const frozen = tryBorrow(1n, wallet5);
    expect(frozen.result, "lending stays frozen while free cash remains").toBeErr(Cl.uint(20001));
  });
});

describe("sweep: #109 interest-split exact residue (Fix B)", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("a 3-unit interest part across three buckets assigns the remainder across bucket room", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    initStaking();
    stake(1_000_000_000n, wallet4);
    const rp = simnet.callPublicFn(
      "state-v1",
      "set-protocol-reserve-percentage",
      [Cl.uint(25_000_000)],
      deployer
    );
    expect(rp.result, "25% protocol reserve").toBeOk(Cl.bool(true));
    const gov = simnet.callPublicFn(
      "state-v1",
      "update-governance",
      [Cl.principal(wallet8)],
      deployer
    );
    expect(gov.result).toBeOk(Cl.bool(true));
    // base-ir 126,144,000 * 10s (one simnet tx block) / 31,536,000s = rt 40;
    // on open interest 1e11 the next accrual is exactly 4 units: protocol 1
    // (25%), lp interest 3, staked floor(3 * 50%) = 1, lp bucket gets 2.
    const ir = simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      [Cl.uint(0), Cl.uint(0), Cl.uint(999_999_999_999), Cl.uint(126_144_000)],
      wallet8
    );
    expect(ir.result, "tiny in-bound IR params").toBeOk(Cl.bool(true));
    const reward = simnet.callPublicFn(
      "staking-reward-v1",
      "update-reward-params",
      [Cl.int(1), Cl.int(0), Cl.uint(99_999_999), Cl.uint(50_000_000)],
      wallet8
    );
    expect(reward.result, "50% staker reward").toBeOk(Cl.bool(true));

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * ONE_STX, wallet1); // open interest 1e11, one borrower

    // The next transaction block (10s later in simnet) accrues 4 units. Repay a value whose
    // interest part is 3: ceil(4 * R / (1e11 + 4)) = 3 for R in (5e10, 7.5e10].
    const R = 75_000_000_003n; // principal part 75_000_000_000
    repay(R, wallet1);

    // Three buckets carry 2/1/1 units of interest; the split's floors are
    // lp=1, staked=0, protocol=0 (remainder 2). Remainder units go to buckets
    // with room: lp takes 1 (room 1) and staked takes 1 (room 1).
    const oi = (simnet.callReadOnlyFn("state-v1", "get-open-interest", [], deployer)
      .result as any).value;
    const lp = oi["lp-open-interest"].value as bigint;
    const staked = oi["staked-open-interest"].value as bigint;
    const protocol = oi["protocol-open-interest"].value as bigint;
    expect(lp, "lp bucket fell by principal + 2").toBe(25_000_000_000n);
    expect(staked, "staked bucket took its room of 1").toBe(0n);
    expect(protocol, "protocol bucket took no interest part or remainder").toBe(1n);
    expect(positionOf(wallet1)["borrowed-amount"].value).toBe(25_000_000_000n);

    // 4 interest accrued, 3 paid: exactly 1 unit remains in the buckets.
    const interestLeft = lp + staked + protocol - 25_000_000_000n;
    expect(interestLeft, "the borrower's paid 3-of-4 interest leaves 1 unit").toBe(1n);
  });
});

describe("sweep: Immunefi 106213 rounding drift is handled by current callers", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("repays a position whose current-debt sits below its stored principal and buckets below principal", () => {
    // A minimal allowed contract seeds the drift state the report describes:
    // user shares 1, market open-interest 1, stored/global principal 3.
    // current-debt = ceil(1 * 1 / 1) = 1 < borrowed-amount 3, and
    // lp-open-interest 1 < total-borrowed-amount 3. Raw subtractions in
    // math-v1.calculate-interest-portions or the repayer would trap.
    const helper = `(define-public (seed (user principal) (collateral principal) (shares uint) (borrowed uint) (amount uint) (total-borrowed uint))
  (contract-call? .state-v1 update-borrow-state {
    user: user,
    user-debt-shares: shares,
    user-collaterals: (list collateral collateral collateral collateral collateral collateral collateral collateral collateral collateral),
    user-borrowed-amount: borrowed,
    shares: shares,
    amount: amount,
    total-borrowed-amount: total-borrowed
  })
)
`;
    const deployed = simnet.deployContract(
      "drift-seeder",
      helper,
      { clarityVersion: ClarityVersion.Clarity3 },
      deployer
    );
    expect(deployed.result.type, "helper deploys").not.toBe(ClarityType.ResponseErr);
    const allowed = simnet.callPublicFn(
      "state-v1",
      "set-allowed-contract",
      [Cl.contractPrincipal(deployer, "drift-seeder")],
      deployer
    );
    expect(allowed.result, "helper allowed").toBeOk(Cl.bool(true));

    deposit(1_000n * ONE_STX, wallet4); // state money for the 1-unit borrow payout
    const seeded = simnet.callPublicFn(
      "drift-seeder",
      "seed",
      [
        Cl.principal(wallet1),
        Cl.contractPrincipal(deployer, SBTC),
        Cl.uint(1),
        Cl.uint(3),
        Cl.uint(1),
        Cl.uint(3),
      ],
      deployer
    );
    expect(seeded.result, "drift state seeded").toBeOk(Cl.bool(true));

    const debt = simnet.callReadOnlyFn(
      "math-v1",
      "convert-to-debt-assets",
      [
        Cl.tuple({
          "open-interest": Cl.uint(1),
          "total-debt-shares": Cl.uint(1),
        }),
        Cl.uint(1),
        Cl.bool(true),
      ],
      deployer
    ).result as any;
    expect(debt.value, "current-debt 1 is below stored principal 3").toBe(1n);

    // The clamped callers settle without a runtime trap.
    const paid = tryRepay(1n, wallet1);
    expect(paid.result, "repay succeeds instead of ArithmeticUnderflow").toBeOk(Cl.bool(true));
  });
});

describe("sweep: #97-review lead 1 - accepted IR params reach MAX-TAYLOR-INPUT", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("max in-bound IR params plus an idle window still accrue through chunked compounding", () => {
    deposit(1_000_000n * ONE_STX, wallet4);
    const gov = simnet.callPublicFn(
      "state-v1",
      "update-governance",
      [Cl.principal(wallet8)],
      deployer
    );
    expect(gov.result, "governance handed to the temporary governor").toBeOk(Cl.bool(true));
    // Every value is inside update-ir-params' own bounds (<= MAX-IR-PARAM 1e14,
    // kink < one-12): kink 0, slopes and base all at the maximum.
    const ir = simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      [
        Cl.uint(100_000_000_000_000),
        Cl.uint(100_000_000_000_000),
        Cl.uint(0),
        Cl.uint(100_000_000_000_000),
      ],
      wallet8
    );
    expect(ir.result, "max in-bound params accepted").toBeOk(Cl.bool(true));

    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(120_000n * ONE_STX, wallet1); // ~12% utilization

    const before = simnet.callReadOnlyFn("utility", "get-market-state", [], deployer)
      .result as any;
    expect(before.type, "accrual works in the borrow block").toBe(ClarityType.ResponseOk);

    advance(1200); // idle window

    const state = simnet.callReadOnlyFn("utility", "get-market-state", [], deployer)
      .result as any;
    expect(state.type, "accrual works past the old Taylor guard").toBe(ClarityType.ResponseOk);

    // A write path that accrues first also succeeds.
    const dep = simnet.callPublicFn(
      "liquidity-provider-v1",
      "deposit",
      [Cl.uint(1_000_000n), Cl.principal(wallet4)],
      wallet4
    );
    expect(dep.result, "deposit succeeds after the idle window").toBeOk(Cl.bool(true));
  });
});
