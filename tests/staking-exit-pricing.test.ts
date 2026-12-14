import { tx } from "@stacks/clarinet-sdk";
import { Cl, ClarityValue } from "@stacks/transactions";
import { describe, expect, it } from "vitest";
import {
  build_price_update,
  init_pyth,
  set_initial_price,
  set_price,
  set_pyth_time_delta,
} from "./pyth";
import {
  add_collateral,
  initialize_ir,
  initialize_lp,
  initialize_staking,
  initialize_staking_reward,
  mint_token,
  minedResult,
  NULL_ADDRESS,
  set_allowed_contracts,
  set_asset_cap,
  update_supported_collateral,
} from "./utils";

// Immunefi 103913: an exit is paid from the LP tokens the contract holds now, so
// it must be priced on materialized backing (active), never on the effective
// backing that estimates interest not yet minted. Exit conversion:
//   supply == 0 -> 0; active == 0 -> 0; otherwise floor(shares * active / supply).
// Exits always initiate, including after a wipe latch or a governance disable.

const accounts = simnet.getAccounts();
const deployer = accounts.get("deployer")!;
const alice = accounts.get("wallet_1")!;
const bob = accounts.get("wallet_2")!;
const borrower = accounts.get("wallet_3")!;
const gifter = accounts.get("wallet_4")!;
const harness = accounts.get("wallet_5")!;

const USDC = 100_000_000n;
const STAKE = 1_000n * USDC;

const call = (contract: string, fn: string, args: ClarityValue[], sender: string) =>
  simnet.callPublicFn(contract, fn, args, sender);
const ok = (r: any) => expect(r.result).toBeOk(Cl.bool(true));
const okIndex = (r: any) => expect(r.result).toBeOk(Cl.uint(0));
const ro = (contract: string, fn: string, args: ClarityValue[] = []) =>
  simnet.callReadOnlyFn(contract, fn, args, deployer).result as any;
const uintOf = (contract: string, fn: string, args: ClarityValue[] = []) =>
  ro(contract, fn, args).value as bigint;
const okUintOf = (contract: string, fn: string, args: ClarityValue[] = []) =>
  ro(contract, fn, args).value.value as bigint;
const lpBalance = (who: ClarityValue) => okUintOf("state-v1", "get-balance", [who]);
const stakingContract = () => Cl.contractPrincipal(deployer, "staking-v1");
const stakedBalance = (who: ClarityValue) =>
  okUintOf("staking-v1", "get-balance", [who]);
const active = () => uintOf("staking-v1", "get-active-staked-lp-tokens");
const totalStaked = () => uintOf("staking-v1", "get-total-staked-lp-tokens");
const queue = () => totalStaked() - active();
const supply = () => okUintOf("staking-v1", "get-total-supply");
const effective = () => uintOf("staking-v1", "get-effective-lp-tokens-staked");
const pendingStaked = () =>
  ro("state-v1", "get-open-interest").value["staked-open-interest"].value as bigint;
const lpParams = () => {
  const p = ro("state-v1", "get-lp-params").value;
  return {
    assets: p["total-assets"].value as bigint,
    shares: p["total-shares"].value as bigint,
  };
};
const pendingLpOf = (pending: bigint, p: { assets: bigint; shares: bigint }) =>
  p.assets === 0n ? pending : (pending * p.shares) / p.assets;
const pendingLp = () => pendingLpOf(pendingStaked(), lpParams());
// Entry-side claim: what the effective backing says the shares are worth. The
// public convert-to-lp-tokens is the exit number and deliberately excludes it.
const effectiveClaimOf = (shares: bigint) => {
  const s = supply();
  return s === 0n ? 0n : (shares * effective()) / s;
};
const enter = (who: string, lpTokens: bigint) => {
  const r = call("staking-v1", "stake", [Cl.uint(lpTokens)], who);
  ok(r);
};
const initiate = (who: string, shares: bigint) =>
  call("staking-v1", "initiate-unstake", [Cl.uint(shares)], who);
const finalize = (who: string, index: number) =>
  call("staking-v1", "finalize-unstake", [Cl.uint(index)], who);
const withdrawal = (who: string, index: number) =>
  ro("staking-v1", "get-withdrawal", [Cl.principal(who), Cl.uint(index)]).value.value;
const assertI1 = () =>
  expect(active() + queue()).toBe(lpBalance(stakingContract()));

const depositFor = (who: string, amount: bigint) => {
  mint_token("mock-usdc", Number(amount), who);
  ok(call("liquidity-provider-v1", "deposit", [Cl.uint(amount), Cl.principal(who)], who));
};
const allowHarness = () => {
  ok(
    call(
      "state-v1",
      "set-allowed-contract",
      [Cl.standardPrincipal(harness)],
      deployer
    )
  );
};
const slash = (amount: bigint) => {
  const r = call("staking-v1", "slash-total-staked-lp-tokens", [Cl.uint(amount)], harness);
  ok(r);
};
const freezeAccrual = () => {
  ok(call("state-v1", "set-interest-accrual-flag", [Cl.bool(false)], deployer));
};

const initWorld = async () => {
  init_pyth(deployer);
  set_pyth_time_delta(7200, deployer);
  set_allowed_contracts(deployer);
  set_asset_cap(deployer, 100_000n * USDC);
  initialize_ir(deployer);
  initialize_staking_reward(deployer);
  initialize_lp(deployer);
  await set_initial_price("mock-usdc", 1n, deployer);
  await set_initial_price("mock-btc", 10n, deployer);
  update_supported_collateral("mock-btc", 70_000_000, 80_000_000, 10_000_000, 8, deployer);
  initialize_staking(deployer);
  allowHarness();
};

const openBorrow = (amount: bigint) => {
  mint_token("mock-btc", Number(1_000n * USDC), borrower);
  add_collateral("mock-btc", Number(1_000n * USDC), deployer, borrower);
  ok(
    call(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(amount), Cl.none()],
      borrower
    )
  );
};

const repayAll = () => {
  mint_token("mock-usdc", Number(3_000n * USDC), borrower);
  ok(call("borrower-v1", "repay", [Cl.uint(10_000n * USDC), Cl.none()], borrower));
};

// Two equal stakers on a 7,000 USDC borrow, 100 blocks of accrued staker
// interest, then accrual frozen so the pending estimate is exact and stable.
const frozenWorld = async () => {
  await initWorld();
  depositFor(alice, 10_000n * USDC);
  depositFor(bob, 1_000n * USDC);
  const block = simnet.mineBlock([
    tx.callPublicFn("staking-v1", "stake", [Cl.uint(STAKE)], alice),
    tx.callPublicFn("staking-v1", "stake", [Cl.uint(STAKE)], bob),
  ]);
  expect(minedResult(block[0])).toBeOk(Cl.bool(true));
  expect(minedResult(block[1])).toBeOk(Cl.bool(true));
  openBorrow(7_000n * USDC);
  mint_token("mock-usdc", Number(100n * USDC), deployer);
  ok(call("state-v1", "deposit-to-reserve", [Cl.uint(100n * USDC)], deployer));
  simnet.mineEmptyBlocks(100);
  ok(call("staking-v1", "reconcile-lp-token-balance", [], deployer));
  freezeAccrual();
  // Load-bearing premise: the frozen pool carries unmaterialized interest, so
  // the effective exit price differs from the materialized one. Without it the
  // S1/S2/S3 regressions pass on the parent and silently degrade.
  expect(pendingStaked()).toBeGreaterThan(0n);
  expect(effective()).toBeGreaterThan(active());
};

// One staker on a 7,000 USDC borrow with 100 blocks of accrued interest, then
// accrual frozen: after a full exit the pool is supply 0, active 0, I > 0.
const frozenSoloWorld = async () => {
  await initWorld();
  depositFor(alice, 10_000n * USDC);
  enter(alice, STAKE);
  openBorrow(7_000n * USDC);
  mint_token("mock-usdc", Number(100n * USDC), deployer);
  ok(call("state-v1", "deposit-to-reserve", [Cl.uint(100n * USDC)], deployer));
  simnet.mineEmptyBlocks(100);
  ok(call("staking-v1", "reconcile-lp-token-balance", [], deployer));
  freezeAccrual();
};

describe("S1: a slash inside the cooldown cannot overpay the exiter", () => {
  it("the exiter takes only its materialized pro-rata share of a 50% slash", async () => {
    await frozenWorld();
    const bShares = stakedBalance(Cl.principal(bob));
    expect(bShares).toBe(STAKE);

    okIndex(initiate(bob, bShares));
    const total = totalStaked();
    const x = total / 2n;

    slash(x);
    const activeAfterSlash = active();

    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    const payout = lpBalance(Cl.principal(bob));

    // Bob's principal loses exactly its pro-rata half, no more and no less.
    expect(payout).toBe(bShares - (x * bShares) / total);
    // Alice's remaining materialized principal is the other half.
    expect(activeAfterSlash).toBe(
      total - bShares - (x - (x * bShares) / total)
    );
  });
});

describe("S2: a partial holder cannot zero active backing or freeze exits", () => {
  it("the exit leaves active backing alive and the second holder can exit", async () => {
    await frozenWorld();
    const aShares = stakedBalance(Cl.principal(alice));
    const bShares = stakedBalance(Cl.principal(bob));
    expect(aShares).toBe(bShares);

    const p = pendingLp();
    // Build the state where the parent's effective price consumes the whole
    // active backing: S = floor(a * p / b). The parent guard then passes at
    // exactly S, leaving active at zero with Bob's shares still outstanding.
    const sTarget = (aShares * p) / bShares;
    expect(sTarget).toBeGreaterThan(0n);
    slash(active() - sTarget);
    expect(active()).toBe(sTarget);
    const supplyBefore = supply();
    expect(supplyBefore).toBe(aShares + bShares);

    okIndex(initiate(alice, aShares));
    const activeAfterAlice = active();

    // The materialized exit leaves backing for Bob; the parent leaves none and
    // this call reverts u60010.
    okIndex(initiate(bob, bShares));
    expect(activeAfterAlice).toBeGreaterThan(0n);
    expect(activeAfterAlice).toBe(
      sTarget - (aShares * sTarget) / supplyBefore
    );
  });
});

describe("S3: a rate rise between initiate and repayment cannot dilute the remaining staker", () => {
  it("the remaining staker keeps its materialized principal", async () => {
    await frozenWorld();
    const bShares = stakedBalance(Cl.principal(bob));
    const stake = STAKE;

    okIndex(initiate(bob, bShares));

    // A gift raises the LP rate before the repayment materializes the pending
    // staker interest at the new, higher rate.
    const pBeforeGift = pendingLp();
    mint_token("mock-usdc", Number(100_000n * USDC), gifter);
    ok(call("test-gifter", "gift", [Cl.uint(100_000n * USDC)], gifter));
    const pAfterGift = pendingLp();
    // The discriminator requires a non-zero post-gift estimate that the gift
    // actually shrank; at a one-unit pre-gift pending it floors to zero and the
    // assertions below collapse to stake == stake.
    expect(pAfterGift).toBeGreaterThan(0n);
    expect(pAfterGift).toBeLessThan(pBeforeGift);

    repayAll();
    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    const bPayout = lpBalance(Cl.principal(bob));

    okIndex(initiate(alice, stakedBalance(Cl.principal(alice))));
    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    const aPayout = lpBalance(Cl.principal(alice)) - 9_000n * USDC;

    // Alice is not below her materialized principal.
    expect(aPayout).toBeGreaterThanOrEqual(stake);
    expect(aPayout).toBe(stake + pAfterGift);
    // Bob forfeits the pending interest he paid for on entry.
    expect(bPayout).toBe(stake);
  });
});

describe("ranked exit-pricing tests", () => {
  it("1. exit denominator is active-only when a queue exists", async () => {
    await initWorld();
    depositFor(alice, 200n);
    depositFor(bob, 100n);
    enter(alice, 200n);
    enter(bob, 100n);

    expect(initiate(bob, 100n).result).toBeOk(Cl.uint(0));
    expect(active()).toBe(200n);
    expect(queue()).toBe(100n);
    expect(supply()).toBe(200n);

    expect(initiate(alice, 100n).result).toBeOk(Cl.uint(0));
    // 100 * 200 / 200, not 100 * (200 + 100) / 200.
    expect(queue()).toBe(200n);
    expect(active()).toBe(100n);
    expect(totalStaked()).toBe(300n);

    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    expect(lpBalance(Cl.principal(bob))).toBe(100n);
    ok(finalize(alice, 0));
    expect(lpBalance(Cl.principal(alice))).toBe(100n);
  });

  it("2. zero-active burn: initiate is ok, burns shares and pays zero", async () => {
    await initWorld();
    depositFor(alice, 1_000_000n);
    enter(alice, 1_000_000n);
    expect(initiate(alice, 999_900n).result).toBeOk(Cl.uint(0));

    // drain active with 100 unit slashes: active 0, supply 100, queue 999,900.
    for (let i = 0; i < 100; i++) slash(1n);
    expect(active()).toBe(0n);
    expect(supply()).toBe(100n);
    expect(queue()).toBe(999_900n);
    expect(ro("staking-v1", "is-staking-wiped-out")).toStrictEqual(Cl.bool(false));
    const balanceBefore = lpBalance(Cl.principal(alice));

    // burn all remaining shares at zero payout
    for (let i = 0; i < 100; i++) {
      expect(initiate(alice, 1n).result).toBeOk(Cl.uint(i + 1));
    }
    expect(supply()).toBe(0n);
    expect(queue()).toBe(999_900n);
    expect(active()).toBe(0n);

    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 1));
    expect(lpBalance(Cl.principal(alice))).toBe(balanceBefore);

    // Staking stays shut while the queue holds...
    expect(
      call("staking-v1", "stake", [Cl.uint(1n)], bob).result
    ).toBeErr(Cl.uint(60010));
    // ...and reopens once the queue drains.
    ok(finalize(alice, 0));
    expect(queue()).toBe(0n);
    expect(supply()).toBe(0n);
    depositFor(bob, 1_000n);
    enter(bob, 1_000n);
    expect(stakedBalance(Cl.principal(bob))).toBe(1_000n);
  });

  it("3. multi-staker exit across a materialization pays materialized numbers", async () => {
    await frozenWorld();
    const bShares = stakedBalance(Cl.principal(bob));
    const p = pendingLp();

    okIndex(initiate(bob, bShares));
    repayAll();
    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    const bPayout = lpBalance(Cl.principal(bob));

    okIndex(initiate(alice, stakedBalance(Cl.principal(alice))));
    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    const aPayout = lpBalance(Cl.principal(alice)) - 9_000n * USDC;

    expect(bPayout).toBe(STAKE);
    expect(aPayout).toBe(STAKE + p);
    expect(aPayout + bPayout).toBe(2n * STAKE + p);
  });

  it("4. slash during the cooldown hits distinct holders pro-rata", async () => {
    await initWorld();
    depositFor(deployer, 10_000n * USDC);
    depositFor(alice, 2_000n * USDC);
    depositFor(bob, 1_000n * USDC);
    enter(alice, 2_000n * USDC);
    enter(bob, 1_000n * USDC);
    openBorrow(7_000n * USDC);
    simnet.mineEmptyBlocks(100);
    ok(call("staking-v1", "reconcile-lp-token-balance", [], deployer));
    freezeAccrual();
    // Premise: the pool carries unmaterialized interest, so the effective exit
    // price differs from the materialized one and this test cannot pass on the
    // buggy parent by degeneracy.
    expect(pendingStaked()).toBeGreaterThan(0n);
    expect(effective()).toBeGreaterThan(active());

    okIndex(initiate(bob, stakedBalance(Cl.principal(bob))));
    const total = totalStaked();
    const x = total / 3n;
    slash(x);
    const activeAfter = active();

    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    const payout = lpBalance(Cl.principal(bob));

    expect(payout).toBe(1_000n * USDC - (x * (1_000n * USDC)) / total);
    expect(activeAfter).toBe(
      2_000n * USDC - (x - (x * (1_000n * USDC)) / total)
    );
  });

  it("5. S2 partial-holder zeroing with an unequal stake split", async () => {
    await initWorld();
    depositFor(deployer, 10_000n * USDC);
    depositFor(alice, 3_000n * USDC);
    depositFor(bob, 1_000n * USDC);
    enter(alice, 3_000n * USDC);
    enter(bob, 1_000n * USDC);
    openBorrow(7_000n * USDC);
    simnet.mineEmptyBlocks(100);
    ok(call("staking-v1", "reconcile-lp-token-balance", [], deployer));
    freezeAccrual();
    // Premise: the pool carries unmaterialized interest, so the effective exit
    // price differs from the materialized one and this test cannot pass on the
    // buggy parent by degeneracy.
    expect(pendingStaked()).toBeGreaterThan(0n);
    expect(effective()).toBeGreaterThan(active());

    const aShares = stakedBalance(Cl.principal(alice));
    const bShares = stakedBalance(Cl.principal(bob));
    const sTarget = (aShares * pendingLp()) / bShares;
    slash(active() - sTarget);
    expect(active()).toBe(sTarget);

    okIndex(initiate(alice, aShares));
    expect(active()).toBeGreaterThan(0n);
    okIndex(initiate(bob, bShares));
    expect(active()).toBe(0n);
    expect(queue()).toBe(sTarget);
  });

  it("6. I1: active plus queue equals the contract balance after every protocol flow", async () => {
    await initWorld();
    depositFor(alice, 1_000n * USDC);
    depositFor(bob, 100n * USDC);
    update_supported_collateral("mock-btc", 90_000_000, 95_000_000, 5_000_000, 8, deployer);

    enter(alice, 1_000n * USDC);
    assertI1();
    expect(initiate(alice, 1_000n * USDC - 100n).result).toBeOk(Cl.uint(0));
    assertI1();
    enter(bob, 100n * USDC);
    assertI1();

    // A repay mints staker interest into the contract and into active.
    mint_token("mock-btc", Number(1_000n * USDC), bob);
    add_collateral("mock-btc", Number(200n * USDC), deployer, bob);
    mint_token("mock-usdc", Number(100n * USDC), deployer);
    ok(call("state-v1", "deposit-to-reserve", [Cl.uint(100n * USDC)], deployer));
    ok(
      call(
        "borrower-v1",
        "borrow",
        [Cl.buffer(build_price_update()), Cl.uint(1_000_000n), Cl.none()],
        bob
      )
    );
    mint_token("mock-usdc", 1_000, bob);
    ok(call("borrower-v1", "repay", [Cl.uint(500_000n), Cl.none()], bob));
    assertI1();

    // A real bad-debt liquidation burns LP from the staking contract and slashes
    // the same amount of accounting.
    depositFor(borrower, 1_000n * USDC);
    mint_token("mock-btc", Number(1_000n * USDC), borrower);
    add_collateral("mock-btc", Number(200n * USDC), deployer, borrower);
    ok(
      call(
        "borrower-v1",
        "borrow",
        [Cl.buffer(build_price_update()), Cl.uint(18_000_000_000n), Cl.none()],
        borrower
      )
    );
    simnet.mineEmptyBlocks(500);
    await set_price("mock-usdc", 1n, deployer);
    await set_price("mock-btc", 1n, deployer);
    update_supported_collateral("mock-btc", 40_000_000, 50_000_000, 20_000_000, 8, deployer);
    mint_token("mock-usdc", Number(18_181_818_181n), harness);
    const stakedBefore = totalStaked();
    const liquidation = call(
      "liquidator-v1",
      "liquidate-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.contractPrincipal(deployer, "mock-btc"),
        Cl.principal(borrower),
        Cl.uint(18_181_818_181n),
        Cl.uint(0),
      ],
      harness
    );
    ok(liquidation);
    // A drift to a clean liquidation would leave the staking slash unexercised.
    const socialized = liquidation.events.find(
      (e: any) =>
        e.event === "print_event" &&
        e.data?.value?.value?.action?.value === "socialized-bad-debt"
    );
    expect(socialized).toBeDefined();
    const burned = socialized!.data.value.value["burned-staking-lp-tokens"].value as bigint;
    expect(burned).toBeGreaterThan(0n);
    // The same transaction can materialize staked interest before the slash;
    // account for it so the slash itself must fall by exactly `burned`.
    const mintedEvent = liquidation.events.find(
      (e: any) =>
        e.event === "print_event" &&
        e.data?.value?.value?.action?.value === "increase-lp-staked-balance"
    );
    const minted = mintedEvent
      ? (mintedEvent.data.value.value["amount"].value as bigint)
      : 0n;
    expect(totalStaked()).toBe(stakedBefore + minted - burned);
    assertI1();

    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    assertI1();
    okIndex(initiate(bob, stakedBalance(Cl.principal(bob))));
    assertI1();
    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    assertI1();
    ok(call("staking-v1", "reconcile-lp-token-balance", [], deployer));
  });

  it("7. the exit conversion floors", async () => {
    await initWorld();
    depositFor(alice, 2n);
    depositFor(bob, 1n);
    enter(alice, 2n);
    enter(bob, 1n);
    slash(1n);
    expect(active()).toBe(2n);
    expect(supply()).toBe(3n);

    expect(uintOf("staking-v1", "convert-to-lp-tokens", [Cl.uint(1n), Cl.bool(false)])).toBe(0n);
    expect(uintOf("staking-v1", "convert-to-lp-tokens", [Cl.uint(2n), Cl.bool(false)])).toBe(1n);
    expect(uintOf("staking-v1", "convert-to-lp-tokens", [Cl.uint(3n), Cl.bool(false)])).toBe(2n);

    expect(initiate(alice, 1n).result).toBeOk(Cl.uint(0));
    expect(queue()).toBe(0n);
    expect(active()).toBe(2n);
  });

  it("8. queue share conversion rounds on finalize and sums to the queue LP", async () => {
    await initWorld();
    depositFor(alice, 10n);
    depositFor(bob, 10n);
    enter(alice, 10n);
    enter(bob, 10n);
    expect(initiate(alice, 10n).result).toBeOk(Cl.uint(0));
    expect(initiate(bob, 10n).result).toBeOk(Cl.uint(0));
    expect(active()).toBe(0n);
    expect(queue()).toBe(20n);

    slash(3n);
    expect(queue()).toBe(17n);

    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    const first = lpBalance(Cl.principal(alice));
    ok(finalize(bob, 0));
    const second = lpBalance(Cl.principal(bob));

    expect(first).toBe(8n);
    expect(second).toBe(9n);
    expect(first + second).toBe(17n);
  });

  it("9. slash split rounds the queue's share down and never exceeds active", async () => {
    await initWorld();
    depositFor(alice, 3n);
    depositFor(bob, 7n);
    enter(alice, 3n);
    enter(bob, 7n);
    expect(initiate(alice, 3n).result).toBeOk(Cl.uint(0));
    expect(active()).toBe(7n);
    expect(queue()).toBe(3n);

    slash(5n);
    // floor(5 * 3 / 10) = 1 from the queue, the other 4 from active.
    expect(queue()).toBe(2n);
    expect(active()).toBe(3n);
    expect(totalStaked()).toBe(5n);

    // A sub-unit burn: floor(1 * 2 / 5) = 0, so the queue absorbs none of it
    // and active takes the whole unit. The floor bias deliberately keeps the
    // queue from being over-charged; active absorbs the sub-unit remainder.
    slash(1n);
    expect(queue()).toBe(2n);
    expect(active()).toBe(2n);
    expect(totalStaked()).toBe(4n);
  });

  it("10. entry immediately before materialization cannot capture accrued yield", async () => {
    await initWorld();
    depositFor(alice, 10_000n * USDC);
    depositFor(bob, 1_000n * USDC);
    enter(alice, STAKE);
    openBorrow(7_000n * USDC);
    simnet.mineEmptyBlocks(100);
    mint_token("mock-usdc", Number(3_000n * USDC), borrower);

    const block = simnet.mineBlock([
      tx.callPublicFn("staking-v1", "stake", [Cl.uint(STAKE)], bob),
      tx.callPublicFn(
        "borrower-v1",
        "repay",
        [Cl.uint(10_000n * USDC), Cl.none()],
        borrower
      ),
    ]);
    expect(minedResult(block[0])).toBeOk(Cl.bool(true));
    expect(minedResult(block[1])).toBeOk(Cl.bool(true));
    expect(stakedBalance(Cl.principal(bob))).toBeLessThan(STAKE);

    okIndex(initiate(bob, stakedBalance(Cl.principal(bob))));
    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    const bobPayout = lpBalance(Cl.principal(bob));

    // Floor rounding can cost a few units, nothing more.
    expect(bobPayout).toBeGreaterThanOrEqual(STAKE - 10n);
    expect(bobPayout).toBeLessThanOrEqual(STAKE + 10n);
    expect(effectiveClaimOf(stakedBalance(Cl.principal(alice)))).toBeGreaterThan(STAKE);
  });

  it("11. zero supply with dead shares: a live exit pays the deposit, not the dead-share backing", async () => {
    await initWorld();
    depositFor(deployer, 500n);
    const gift = lpBalance(Cl.principal(deployer));
    ok(
      call(
        "state-v1",
        "transfer",
        [Cl.uint(gift), Cl.principal(deployer), stakingContract(), Cl.none()],
        deployer
      )
    );
    ok(call("staking-v1", "reconcile-lp-token-balance", [], deployer));
    expect(active()).toBe(gift);
    expect(supply()).toBe(0n);
    // Zero supply pays zero even with backing present: the supply branch is the
    // one that prevents a division by zero here.
    expect(uintOf("staking-v1", "convert-to-lp-tokens", [Cl.uint(1n), Cl.bool(false)])).toBe(0n);

    depositFor(alice, STAKE);
    enter(alice, STAKE);
    const deadShares = okUintOf("staking-v1", "get-balance", [
      Cl.principal(NULL_ADDRESS),
    ]);
    expect(deadShares).toBe(gift);

    expect(initiate(alice, STAKE).result).toBeOk(Cl.uint(0));
    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    expect(lpBalance(Cl.principal(alice))).toBe(STAKE);
    expect(active()).toBe(gift);
  });

  it("12. reconcile between initiate and finalize does not reprice the claim", async () => {
    await initWorld();
    depositFor(alice, STAKE);
    enter(alice, STAKE);
    expect(initiate(alice, 500n * USDC).result).toBeOk(Cl.uint(0));
    expect(queue()).toBe(500n * USDC);

    depositFor(deployer, 500n * USDC);
    ok(
      call(
        "state-v1",
        "transfer",
        [
          Cl.uint(500n * USDC),
          Cl.principal(deployer),
          stakingContract(),
          Cl.none(),
        ],
        deployer
      )
    );
    ok(call("staking-v1", "reconcile-lp-token-balance", [], deployer));
    expect(active()).toBe(1_000n * USDC);

    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    expect(lpBalance(Cl.principal(alice))).toBe(500n * USDC);
    expect(active()).toBe(1_000n * USDC);
  });

  it("13. latched wipe: initiate burns shares and pays zero, stake stays blocked", async () => {
    await initWorld();
    depositFor(alice, STAKE);
    depositFor(bob, STAKE);
    enter(alice, STAKE);
    enter(bob, STAKE);
    slash(2n * STAKE);
    expect(ro("staking-v1", "is-staking-wiped-out")).toStrictEqual(Cl.bool(true));
    expect(active()).toBe(0n);

    expect(initiate(alice, STAKE).result).toBeOk(Cl.uint(0));
    expect(supply()).toBe(STAKE);
    expect(queue()).toBe(0n);
    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    expect(lpBalance(Cl.principal(alice))).toBe(0n);

    expect(
      call("staking-v1", "stake", [Cl.uint(1n)], bob).result
    ).toBeErr(Cl.uint(60010));
  });

  it("14. governance disable: exits initiate and pay the price fixed at initiate", async () => {
    await initWorld();
    depositFor(alice, STAKE);
    enter(alice, STAKE);
    ok(call("state-v1", "set-staking-flag", [Cl.bool(false)], deployer));

    expect(initiate(alice, STAKE).result).toBeOk(Cl.uint(0));
    expect(withdrawal(alice, 0)["withdrawal-shares"]).toEqual(
      Cl.uint(STAKE)
    );
    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    expect(lpBalance(Cl.principal(alice))).toBe(STAKE);

    // Staking in stays blocked while disabled.
    depositFor(bob, STAKE);
    expect(
      call("staking-v1", "stake", [Cl.uint(STAKE)], bob).result
    ).toBeErr(Cl.uint(60009));
  });

  it("15. finalize at the exact boundary and out of order", async () => {
    await initWorld();
    depositFor(alice, STAKE);
    enter(alice, STAKE);
    expect(initiate(alice, 300n * USDC).result).toBeOk(Cl.uint(0));
    expect(initiate(alice, 300n * USDC).result).toBeOk(Cl.uint(1));

    const at0 = (withdrawal(alice, 0)["finalization-at"] as any).value as bigint;
    const at1 = (withdrawal(alice, 1)["finalization-at"] as any).value as bigint;
    expect(at1).toBe(at0 + 1n);

    // A callPublicFn executes in the block it mines, so mine to two blocks
    // before the first claim: index 0 then executes one short, index 1 too.
    simnet.mineEmptyBlocks(
      Number(at0 - BigInt(simnet.stacksBlockHeight) - 2n)
    );
    expect(finalize(alice, 0).result).toBeErr(Cl.uint(60004));
    expect(finalize(alice, 1).result).toBeErr(Cl.uint(60004));
    ok(finalize(alice, 1));
    expect(lpBalance(Cl.principal(alice))).toBe(300n * USDC);
    ok(finalize(alice, 0));
    expect(lpBalance(Cl.principal(alice))).toBe(600n * USDC);
    expect(active()).toBe(400n * USDC);
  });

  it("16. interleaved materialization with stake and exit conserves the backing", async () => {
    await frozenWorld();
    const bShares = stakedBalance(Cl.principal(bob));
    const p = pendingLp();

    // Bob queues his exit before the repayment materializes the interest.
    okIndex(initiate(bob, bShares));
    repayAll();

    // A real stake lands after the materialization: gifter buys into the
    // appreciated pool, so this genuinely interleaves a stake with the
    // materialization and the exits. The deposit is share-priced, so gifter
    // receives fewer LP than the STAKE assets deposited; stake what it holds.
    depositFor(gifter, STAKE);
    const gLp = lpBalance(Cl.principal(gifter));
    expect(gLp).toBeGreaterThan(0n);
    enter(gifter, gLp);

    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    const bPayout = lpBalance(Cl.principal(bob));

    okIndex(initiate(alice, stakedBalance(Cl.principal(alice))));
    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    const aPayout = lpBalance(Cl.principal(alice)) - 9_000n * USDC;

    okIndex(initiate(gifter, stakedBalance(Cl.principal(gifter))));
    simnet.mineEmptyBlocks(101);
    ok(finalize(gifter, 0));
    const gPayout = lpBalance(Cl.principal(gifter));

    expect(bPayout).toBe(STAKE);
    expect(aPayout).toBe(STAKE + p);

    // Conservation: every LP that entered (2*STAKE initially, the materialized
    // interest p, and gifter's staked LP) leaves with a holder. This
    // deterministic scenario returns the full stake and leaves nothing in the
    // contract.
    const totalEntered = 2n * STAKE + p + gLp;
    expect(active()).toBe(0n);
    expect(queue()).toBe(0n);
    const residual = lpBalance(stakingContract());
    expect(residual).toBe(0n);
    expect(gPayout).toBe(gLp);
    expect(aPayout + bPayout + gPayout + residual).toBe(totalEntered);
  });

  it("17. zero-supply entry with unmaterialized interest pays the deposit", async () => {
    await frozenSoloWorld();
    expect(pendingLp()).toBeGreaterThan(0n);

    okIndex(initiate(alice, stakedBalance(Cl.principal(alice))));
    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    expect(active()).toBe(0n);
    expect(supply()).toBe(0n);
    expect(queue()).toBe(0n);
    expect(lpBalance(stakingContract())).toBe(0n);
    // The interest is still unmaterialized in the empty pool.
    expect(pendingLp()).toBeGreaterThan(0n);

    depositFor(bob, STAKE);
    const bobLp = lpBalance(Cl.principal(bob));
    enter(bob, bobLp);
    expect(stakedBalance(Cl.principal(bob))).toBe(bobLp);
    // Dead shares are minted on materialized backing only: supply is the
    // entrant's shares alone, which an unused principal cannot mimic.
    expect(supply()).toBe(bobLp);

    okIndex(initiate(bob, bobLp));
    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    expect(lpBalance(Cl.principal(bob))).toBe(bobLp);
    expect(lpBalance(stakingContract())).toBe(0n);
  });

  it("18. zero-supply entry with backing and pending interest pays the deposit", async () => {
    await frozenSoloWorld();
    expect(pendingLp()).toBeGreaterThan(0n);

    okIndex(initiate(alice, stakedBalance(Cl.principal(alice))));
    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    expect(active()).toBe(0n);
    expect(supply()).toBe(0n);

    // A repayment lands between the full exit and the new stake, so active
    // backing is positive while pending interest remains.
    ok(call("borrower-v1", "repay", [Cl.uint(1_000_000n), Cl.none()], borrower));
    const activeBefore = active();
    expect(activeBefore).toBeGreaterThan(0n);
    expect(pendingLp()).toBeGreaterThan(0n);
    expect(supply()).toBe(0n);

    depositFor(bob, STAKE);
    const bobLp = lpBalance(Cl.principal(bob));
    enter(bob, bobLp);
    expect(stakedBalance(Cl.principal(bob))).toBe(bobLp);
    expect(okUintOf("staking-v1", "get-balance", [Cl.principal(NULL_ADDRESS)])).toBe(
      activeBefore
    );

    okIndex(initiate(bob, bobLp));
    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    expect(lpBalance(Cl.principal(bob))).toBe(bobLp);
    assertI1();
  });

  it("19. zero-supply entry with a materialization before exit splits the interest pro-rata", async () => {
    await frozenSoloWorld();
    okIndex(initiate(alice, stakedBalance(Cl.principal(alice))));
    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    expect(active()).toBe(0n);
    expect(supply()).toBe(0n);

    // A partial repayment leaves materialized backing while interest remains.
    ok(call("borrower-v1", "repay", [Cl.uint(1_000_000n), Cl.none()], borrower));
    const deadBacking = active();
    expect(deadBacking).toBeGreaterThan(0n);
    expect(pendingLp()).toBeGreaterThan(0n);

    depositFor(bob, STAKE);
    const bobLp = lpBalance(Cl.principal(bob));
    enter(bob, bobLp);
    const activeAfterEntry = active();
    const supplyAfterEntry = supply();
    expect(activeAfterEntry).toBe(deadBacking + bobLp);
    expect(supplyAfterEntry).toBe(activeAfterEntry);
    expect(pendingLp()).toBeGreaterThan(0n);

    // The backlog materializes between entry and exit.
    repayAll();
    const materialized = active() - activeAfterEntry;
    expect(materialized).toBeGreaterThan(0n);
    expect(pendingLp()).toBe(0n);
    expect(supply()).toBe(supplyAfterEntry);

    const expectedPayout = (bobLp * active()) / supply();
    okIndex(initiate(bob, bobLp));
    simnet.mineEmptyBlocks(101);
    ok(finalize(bob, 0));
    expect(lpBalance(Cl.principal(bob))).toBe(expectedPayout);

    // Bob and the dead shares each gain their pro-rata slice: the two gains
    // sum to the materialized interest, and both claims conserve the pool.
    expect(expectedPayout).toBeGreaterThan(bobLp);
    expect(active()).toBeGreaterThan(deadBacking);
    expect(lpBalance(Cl.principal(bob)) + active()).toBe(
      activeAfterEntry + materialized
    );
    expect(okUintOf("staking-v1", "get-balance", [Cl.principal(NULL_ADDRESS)])).toBe(
      deadBacking
    );
    assertI1();
  });

  it("20. entry quote is 1:1 when effective backing is zero with supply outstanding", async () => {
    await initWorld();
    depositFor(alice, 1_000_000n);
    enter(alice, 1_000_000n);
    expect(initiate(alice, 999_900n).result).toBeOk(Cl.uint(0));
    // Drain active to zero with 100 unit slashes: active 0, supply 100, queue
    // 999,900. With no borrow there is no pending interest, so effective
    // backing is zero too - the post-exit state where the entry ratio is
    // undefined.
    for (let i = 0; i < 100; i++) slash(1n);

    expect(active()).toBe(0n);
    expect(supply()).toBeGreaterThan(0n);
    expect(effective()).toBe(0n);

    // Before the guard this divides by zero and reverts. It now quotes the same
    // 1:1 count the zero-supply branch returns (`lp-tokens`), for any input and
    // either rounding flag.
    expect(
      uintOf("staking-v1", "convert-to-staked-lp-tokens", [Cl.uint(1n), Cl.bool(false)])
    ).toBe(1n);
    expect(
      uintOf("staking-v1", "convert-to-staked-lp-tokens", [Cl.uint(500n), Cl.bool(false)])
    ).toBe(500n);
    expect(
      uintOf("staking-v1", "convert-to-staked-lp-tokens", [Cl.uint(500n), Cl.bool(true)])
    ).toBe(500n);

    // The exit quote stays zero: the contract holds no materialized backing.
    expect(
      uintOf("staking-v1", "convert-to-lp-tokens", [Cl.uint(1n), Cl.bool(false)])
    ).toBe(0n);
    expect(
      uintOf("staking-v1", "convert-to-lp-tokens", [Cl.uint(500n), Cl.bool(false)])
    ).toBe(0n);
  });

  it("21. a slash above the accounted total is clamped, not an underflow", async () => {
    await initWorld();
    depositFor(alice, 1_000n);
    enter(alice, 1_000n);
    expect(totalStaked()).toBe(1_000n);

    // Slashing more than the accounted total would drive the active
    // subtraction below zero without the internal cap. With it, the slash
    // saturates at the total and latches the wipe.
    slash(2_000n);
    expect(active()).toBe(0n);
    expect(queue()).toBe(0n);
    expect(totalStaked()).toBe(0n);
    expect(ro("staking-v1", "is-staking-wiped-out")).toStrictEqual(Cl.bool(true));
  });

  it("22. a pre-wipe withdrawal finalizes at zero after the wipe", async () => {
    await initWorld();
    depositFor(alice, 1_000_000n);
    enter(alice, 1_000_000n);
    expect(lpBalance(Cl.principal(alice))).toBe(0n);

    // Index 0 is initiated before the wipe: the queue holds 999,000 and
    // active holds 1,000. Slashing the full accounted total drains both and
    // latches the wipe.
    expect(initiate(alice, 999_000n).result).toBeOk(Cl.uint(0));
    slash(1_000_000n);
    expect(active()).toBe(0n);
    expect(queue()).toBe(0n);
    expect(ro("staking-v1", "is-staking-wiped-out")).toStrictEqual(Cl.bool(true));

    // The pre-wipe withdrawal still holds its shares while the aggregate queue
    // is zero. Finalizing must succeed at zero payout, not underflow.
    simnet.mineEmptyBlocks(101);
    ok(finalize(alice, 0));
    expect(lpBalance(Cl.principal(alice))).toBe(0n);
    expect(active()).toBe(0n);
    expect(queue()).toBe(0n);
    expect(ro("staking-v1", "is-staking-wiped-out")).toStrictEqual(Cl.bool(true));
  });

  it("23. a slash above the total with a queued claim clamps to the total, not active", async () => {
    await initWorld();
    depositFor(alice, 1_500n);
    enter(alice, 1_500n);
    expect(initiate(alice, 500n).result).toBeOk(Cl.uint(0));
    expect(active()).toBe(1_000n);
    expect(queue()).toBe(500n);
    expect(totalStaked()).toBe(1_500n);

    // Clamp to the accounted total (1,500): floor(1,500*500/1,500)=500 from
    // the queue and 1,000 from active, both drained, latch set. A clamp to
    // active (1,000) would leave active 333, queue 167, and no latch.
    slash(2_500n);
    expect(active()).toBe(0n);
    expect(queue()).toBe(0n);
    expect(totalStaked()).toBe(0n);
    expect(ro("staking-v1", "is-staking-wiped-out")).toStrictEqual(Cl.bool(true));
  });
});
