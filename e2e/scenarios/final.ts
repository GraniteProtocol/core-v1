import { Cl, type ClarityValue } from "@stacks/transactions";
import { newAccount, fundAccount } from "../accounts.ts";
import type { Account } from "../keys.ts";
import type { Chain } from "../chain.ts";
import type { Scenario } from "../scenario.ts";
import { BTC, MARKET, MARKET_UNIT, PROFILE, STX_MARKET, collateralSettingsOf, lpParams, mint } from "../setup.ts";
import { addCollateral, borrow, deposit, finalizeUnstake, initiateUnstake, liquidate, stake } from "../actors.ts";
import { registerProbeUser } from "../invariants.ts";
import { asBool, asOk, asOptional, asPrincipal, asTuple, asUint } from "../values.ts";
import { lpBalance, stakedBalance, totalStakedLpTokens } from "../reads.ts";
import { setPrice } from "../prices.ts";

const USDC = MARKET_UNIT;
const LIQUIDATION_BLOCK_GAP = 6;
const SMALL_STAKE = 1_000n * USDC;

const proposalIdFrom = (repr: string | undefined): string => {
  const match = repr?.match(/0x([0-9a-f]{64})/);
  if (!match) throw new Error(`no proposal id in ${repr}`);
  return match[1];
};

const proposalOf = async (chain: Chain, id: string) =>
  asOptional(await chain.read("governance-v1", "get-proposal", [Cl.bufferFromHex(id)]));

const isMemberOf = async (chain: Chain, contract: string, who: string): Promise<boolean> =>
  asBool(asOk(await chain.read(contract, "is-governance-member", [Cl.principal(who)])));


/** Runs after the fuzz phase: governance-real leaves state governance on governance-v1. */
export const governanceReal: Scenario = {
  name: "governance-real",
  run: async (ctx) => {
    const { chain, actors } = ctx;
    const deployer = actors.deployer;
    const funded = async (name: string, funds: { usdc?: bigint; btc?: bigint }): Promise<Account> => {
      const account = newAccount(name);
      registerProbeUser(account.address);
      await ctx.step(`fund ${name}`, () => fundAccount(chain, actors.deployer, account));
      if (funds.usdc) {
        await ctx.step(`mint usdc ${name}`, () => mint(chain, actors.deployer, MARKET, funds.usdc as bigint, account.address));
      }
      if (funds.btc) {
        await ctx.step(`mint btc ${name}`, () => mint(chain, actors.deployer, BTC, funds.btc as bigint, account.address));
      }
      return account;
    };

    const guardian = await funded("gov-guardian", {});
    const memberB = await funded("gov-member-b", {});
    const memberC = await funded("gov-member-c", {});
    const borrower = await funded("gov-borrower", { usdc: 1_000n * USDC, btc: 100_000_000n });

    const governor = asPrincipal(await chain.read("state-v1", "get-governance"));
    await ctx.assert(
      "the deployer still holds market governance",
      governor === deployer.address,
      `governance is ${governor}; an earlier scenario did not hand it back`,
    );
    await ctx.step("initialize governance-v1 with the guardian", () =>
      chain.call(deployer, "governance-v1", "initialize-governance", [
        Cl.list([Cl.some(Cl.principal(guardian.address)), Cl.none(), Cl.none(), Cl.none(), Cl.none()]),
      ]),
    );
    await ctx.step("point state governance at governance-v1", () =>
      chain.call(deployer, "state-v1", "update-governance", [
        Cl.contractPrincipal(chain.deployer, "governance-v1"),
      ]),
    );
    await ctx.attempt(
      "a non-member cannot initiate a governance proposal",
      () =>
        chain.call(guardian, "governance-v1", "initiate-proposal-to-set-market-feature", [
          Cl.uint(2n),
          Cl.bool(false),
          Cl.uint(1000n),
          Cl.uint(0n),
        ]),
      "u50000",
    );
    await ctx.step("borrower posts collateral", () => addCollateral(chain, borrower, BTC, 100_000_000n));

    const propose = async (label: string, account: Account, fn: string, args: ClarityValue[]): Promise<string> => {
      let id = "";
      await ctx.step(`propose ${label}`, async () => {
        const result = await chain.call(account, "governance-v1", fn, args);
        id = proposalIdFrom(result.result);
      });
      return id;
    };
    const setDepositFlag = async (enabled: boolean): Promise<string> =>
      propose(`deposits ${enabled ? "enabled" : "disabled"}`, deployer, "initiate-proposal-to-set-market-feature", [
        Cl.uint(2n),
        Cl.bool(enabled),
        Cl.uint(1000n),
        Cl.uint(0n),
      ]);

    // Immediate actions execute at initiation.
    await setDepositFlag(false);
    await ctx.assert(
      "the deposit flag is disabled through governance",
      !asBool(await chain.read("state-v1", "is-deposit-asset-enabled")),
      "still enabled",
    );
    await ctx.attempt("deposit aborts after the governance action", () => deposit(chain, actors.staker, 1n * USDC), "u102");
    await setDepositFlag(true);
    await ctx.step("deposit works again", () => deposit(chain, actors.staker, 1n * USDC));

    const distinctCap = 1_234_567_890_000_000n;
    await propose("a distinct asset cap", deployer, "initiate-proposal-to-update-asset-cap", [
      Cl.uint(distinctCap),
      Cl.uint(1000n),
    ]);
    await ctx.assert(
      "the asset cap moved",
      asUint(await chain.read("state-v1", "get-asset-cap")) === distinctCap,
      "cap unchanged",
    );
    await propose("the test asset cap", deployer, "initiate-proposal-to-update-asset-cap", [
      Cl.uint(PROFILE.test.assetCap),
      Cl.uint(1000n),
    ]);

    // A time-locked action records execute-at and refuses to run now.
    const timelocked = await propose("new BTC settings", deployer, "initiate-proposal-to-update-collateral-settings", [
      Cl.contractPrincipal(chain.deployer, BTC),
      Cl.uint(40_000_000n),
      Cl.uint(65_000_000n),
      Cl.uint(10_000_000n),
      Cl.uint(1000n),
    ]);
    const timelockedProposal = await proposalOf(chain, timelocked);
    const executeAt = timelockedProposal
      ? asOptional(asTuple(timelockedProposal)["execute-at"])
      : null;
    const height = await chain.blockHeight();
    await ctx.assert(
      "the collateral proposal is time-locked",
      executeAt !== null && asUint(executeAt) >= BigInt(height) + 21_500n,
      `execute-at ${executeAt === null ? "none" : asUint(executeAt)} vs height ${height}`,
    );
    await ctx.attempt(
      "executing a time-locked proposal aborts",
      () => chain.call(deployer, "governance-v1", "execute", [Cl.bufferFromHex(timelocked)]),
      "u40017",
    );
    await ctx.assert(
      "the time-locked settings are unchanged",
      (await collateralSettingsOf(chain, BTC)).maxLtv === PROFILE.collateral[BTC].maxLtv,
      "settings moved",
    );

    // Deny path: with three members a proposal can be denied by the two who did not initiate it.
    const addMember = async (member: Account): Promise<string> => {
      let id = "";
      await ctx.step(`add member ${member.name}`, async () => {
        const result = await chain.call(deployer, "meta-governance-v1", "initiate-proposal-to-update-governance-multisig", [
          Cl.uint(0n),
          Cl.principal(member.address),
          Cl.uint(1000n),
        ]);
        id = proposalIdFrom(result.result);
      });
      return id;
    };
    await addMember(memberB);
    await ctx.assert(
      "the first member joined meta-governance",
      await isMemberOf(chain, "meta-governance-v1", memberB.address),
      "member B missing",
    );
    const addC = await addMember(memberC);
    await ctx.step("the first member approves the second", () =>
      chain.call(memberB, "meta-governance-v1", "approve", [Cl.bufferFromHex(addC)]),
    );
    await ctx.assert(
      "the second member joined meta-governance",
      await isMemberOf(chain, "meta-governance-v1", memberC.address),
      "member C missing",
    );

    const denyId = await propose("a deposit-flag change from the second member", memberB, "initiate-proposal-to-set-market-feature", [
      Cl.uint(2n),
      Cl.bool(false),
      Cl.uint(1000n),
      Cl.uint(0n),
    ]);
    await ctx.assert(
      "the proposal did not execute at initiation",
      asBool(await chain.read("state-v1", "is-deposit-asset-enabled")),
      "deposits changed",
    );
    await ctx.step("the deployer denies it", () =>
      chain.call(deployer, "governance-v1", "deny", [Cl.bufferFromHex(denyId)]),
    );
    await ctx.step("the third member denies it", () =>
      chain.call(memberC, "governance-v1", "deny", [Cl.bufferFromHex(denyId)]),
    );
    const denied = await proposalOf(chain, denyId);
    await ctx.assert(
      "the denied proposal closed without executing",
      denied !== null && asBool(asTuple(denied)["closed"]) && !asBool(asTuple(denied)["executed"]),
      "proposal state wrong",
    );
    await ctx.attempt(
      "executing a denied proposal aborts",
      () => chain.call(deployer, "governance-v1", "execute", [Cl.bufferFromHex(denyId)]),
      "u40004",
    );

    // Guardian path: pause, then unpause through governance action 10.
    await ctx.step("the guardian pauses the market", () =>
      chain.call(guardian, "governance-v1", "guardian-pause-market", []),
    );
    await ctx.assert(
      "the market is paused",
      !asBool(await chain.read("state-v1", "is-borrow-enabled")),
      "still enabled",
    );
    await ctx.attempt("deposit aborts while paused", () => deposit(chain, actors.staker, 1n * USDC), "u102");
    await ctx.attempt("borrow aborts while paused", () => borrow(chain, borrower, 1_000n * USDC), "u102", "debt");

    const unpauseId = await propose("the unpause", deployer, "initiate-proposal-to-set-market-state", [
      Cl.uint(10n),
      Cl.uint(2000n),
      Cl.uint(0n),
    ]);
    await ctx.step("the second member approves the unpause", () =>
      chain.call(memberB, "governance-v1", "approve", [Cl.bufferFromHex(unpauseId)]),
    );
    await ctx.assert(
      "the market is unpaused",
      asBool(await chain.read("state-v1", "is-borrow-enabled")),
      "still paused",
    );
    await ctx.step("deposit works again", () => deposit(chain, actors.staker, 1n * USDC));
    await ctx.step("borrow works again", () => borrow(chain, borrower, 1_000n * USDC), "debt");
    await ctx.assert(
      "the unpause also restored the staking flag",
      asBool(await chain.read("state-v1", "is-staking-enabled")),
      "staking still disabled",
    );
    const finalGovernance = asPrincipal(await chain.read("state-v1", "get-governance"));
    await ctx.assert(
      "state governance is still governance-v1",
      finalGovernance === `${chain.deployer}.governance-v1`,
      `governance is ${finalGovernance}`,
    );
  },
};

/**
 * Runs after the fuzz: a latched wipe still lets holders exit. Mirrors unit test 13 in
 * tests/staking-exit-pricing.test.ts - initiate burns the shares and pays zero, finalize returns
 * ok, and entry stays blocked.
 */
export const wipedUnstake: Scenario = {
  name: "wiped-unstake",
  run: async (ctx) => {
    const { chain, actors } = ctx;
    const staker = actors.staker;
    const wiped = async (): Promise<boolean> =>
      asBool(await chain.read("staking-v1", "is-staking-wiped-out"));

    if (!(await wiped())) {
      // The fuzz and every matrix scenario stake as `actors.staker`, so draining and finalizing its
      // stake leaves the bucket empty and the wipe below only has to clear a known small amount.
      const staked = await stakedBalance(chain, staker.address);
      if (staked > 0n) {
        await ctx.step("drain the staker's stake", () => initiateUnstake(chain, staker, staked));
      }
      const next = asOptional(
        asOk(
          await chain.read("staking-v1", "get-next-user-withdrawal-index", [
            Cl.principal(staker.address),
          ]),
        ),
      );
      const open = next === null ? 0n : asUint(next);
      if (open > 0n) {
        await ctx.step("wait the finalization period", () =>
          chain.waitBlocks(Number(PROFILE.test.withdrawalFinalizationPeriod) + 2),
        );
        for (let index = 0n; index < open; index++) {
          const withdrawal = asOptional(
            await chain.read("staking-v1", "get-withdrawal", [
              Cl.principal(staker.address),
              Cl.uint(index),
            ]),
          );
          if (withdrawal === null) continue;
          await ctx.step(`finalize withdrawal ${index}`, () => finalizeUnstake(chain, staker, index));
        }
      }

      await ctx.step("stake a small amount to be wiped", async () => {
        let lp = await lpBalance(chain, staker.address);
        if (lp < SMALL_STAKE) {
          await deposit(chain, staker, SMALL_STAKE - lp);
          lp = await lpBalance(chain, staker.address);
        }
        await stake(chain, staker, lp < SMALL_STAKE ? lp : SMALL_STAKE);
      });

      // Size the write-off so its LP value clears the whole staked bucket: the slash then drains
      // both buckets and latches the wipe.
      const totalStaked = await totalStakedLpTokens(chain);
      const { totalAssets, totalShares } = await lpParams(chain);
      const needed = totalShares === 0n ? totalStaked : (totalStaked * totalAssets) / totalShares;
      const debt = needed * 4n + 10_000n * USDC;
      // At the $1 market price, sats for 2x coverage at $60k/BTC: debt/MARKET_UNIT dollars * 2 * 1e8 / 60000.
      // The default USDCX profile keeps its original 4x-coverage expression unchanged.
      const btcCollateral = STX_MARKET
        ? (debt * 2n * (100_000_000n / MARKET_UNIT)) / 60_000n + 100_000_000n
        : (debt * 2n) / 30_000n + 100_000_000n;
      const borrower = newAccount("wiped-unstake-borrower");
      registerProbeUser(borrower.address);
      await ctx.step("fund the borrower", () => fundAccount(chain, actors.deployer, borrower));
      await ctx.step("mint the borrower's collateral", () =>
        mint(chain, actors.deployer, BTC, btcCollateral, borrower.address),
      );
      await ctx.step("post collateral", () => addCollateral(chain, borrower, BTC, btcCollateral));
      await ctx.step("borrow against it", () => borrow(chain, borrower, debt), "debt");
      await ctx.step("fund the liquidator", () =>
        mint(chain, actors.deployer, MARKET, debt * 2n, actors.liquidator.address),
      );
      await ctx.step(`wait ${LIQUIDATION_BLOCK_GAP} blocks`, () => chain.waitBlocks(LIQUIDATION_BLOCK_GAP));
      setPrice(BTC, 1n);
      await ctx.step("liquidate the underwater position", () =>
        liquidate(chain, actors.liquidator, BTC, borrower.address, debt * 2n), "debt",
      );
      await ctx.assert("the write-off latched the wipe", await wiped(), "is-staking-wiped-out is false");
    }

    // Mirror unit test 13: the exit initiates, burns the shares and pays zero; finalize returns ok.
    const exitStake = await stakedBalance(chain, staker.address);
    if (exitStake > 0n) {
      const lpBefore = await lpBalance(chain, staker.address);
      let index = 0n;
      await ctx.step("initiate an unstake on the wiped market", async () => {
        const result = await initiateUnstake(chain, staker, exitStake);
        const match = /\(ok u(\d+)\)/.exec(result.result ?? "");
        if (!match) throw new Error(`no withdrawal index in ${result.result}`);
        index = BigInt(match[1]);
      });
      await ctx.assert(
        "the exit burned the staked shares",
        (await stakedBalance(chain, staker.address)) === 0n,
        "staked balance remains",
      );
      await ctx.step("wait the finalization period", () =>
        chain.waitBlocks(Number(PROFILE.test.withdrawalFinalizationPeriod) + 2),
      );
      await ctx.step("finalize on the wiped market", () => finalizeUnstake(chain, staker, index));
      await ctx.assert(
        "the exit paid zero",
        (await lpBalance(chain, staker.address)) === lpBefore,
        "the exit paid LP on a wiped market",
      );
    }
    await ctx.attempt("staking stays blocked on a wiped market", () => stake(chain, staker, 1n), "u60010");
  },
};
