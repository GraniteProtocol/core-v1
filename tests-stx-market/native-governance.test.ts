import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Cl, ClarityVersion, Pc } from "@stacks/transactions";
import { tx } from "@stacks/clarinet-sdk";
import {
  EIGHT_DECIMALS,
  ETH,
  MARKET,
  MARKET_PRICE,
  SBTC,
  SIX_DECIMALS,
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
  flashLoan,
  freeLiquidity,
  healthOf,
  healthValue,
  initStaking,
  liquidationData,
  liquidate,
  lpParams,
  lpTokenBalance,
  mintSbtc,
  positionOf,
  readOkUint,
  removeCollateral,
  repay,
  reserveBalance,
  setCaps,
  setCollateralSettings,
  setFixedPrice,
  stake,
  stakedLpBalance,
  stxBalance,
  supplyOf,
  tokenBalance,
  tryAddCollateral,
  tryBorrow,
  tryDeposit,
  tryLiquidate,
  tryRemoveCollateral,
  tryRepay,
  trySetCollateralSettings,
  tryWithdraw,
  userCollateralOf,
  withdraw,
  wallet1,
  wallet2,
  wallet3,
  wallet4,
  wallet5,
  wallet6,
  wallet7,
  wallet8,
} from "./helpers.ts";
import {
  build_price_update,
  converted_price,
  getSimnetBlockTime,
  set_raw_feed,
} from "../tests/pyth.ts";
import { buildEvmUpdate, buildLazerPayload, PROP } from "../tests/lazer.ts";
import { initialize_governance, state_set_governance_contract } from "../tests/utils.ts";

const BURN_ADDRESS = "ST000000000000000000002AMW42H";
const ONE_BTC = 100_000_000n;
const ONE_STX = SIX_DECIMALS;
const ONE_HUNDRED_STX = 100n * SIX_DECIMALS;

const nativeStx = (who: string): bigint =>
  simnet.getAssetsMap().get("STX")?.get(who) ?? 0n;

const totalNativeStx = (): bigint => {
  let total = 0n;
  for (const bal of simnet.getAssetsMap().get("STX")?.values() ?? []) total += bal;
  return total;
};

const blockHeight = (): number => (simnet as any).blockHeight as number;

const asUint = (cv: any): bigint => {
  if (cv?.type === "uint") return cv.value as bigint;
  if (cv?.type === "ok") return asUint(cv.value);
  throw new Error(`expected uint/ok(uint), got ${JSON.stringify(cv)}`);
};

const readUint = (contract: string, fn: string, args: any[] = []): bigint =>
  asUint(simnet.callReadOnlyFn(contract, fn, args, deployer).result);

const tupleCV = (res: any): any =>
  res.type === "tuple" ? res : res.type === "ok" ? res.value : res;

const tupleUint = (res: any, key: string): bigint =>
  tupleCV(res).value[key].value as bigint;

const stxEvents = (events: any[]) =>
  events.filter((e: any) => e.event === "stx_transfer_event");

const deploy = (name: string, code: string): void => {
  const res = simnet.deployContract(
    name,
    code,
    { clarityVersion: ClarityVersion.Clarity3 },
    deployer
  );
  expect(res.result, `deploy ${name}`).toBeOk(Cl.bool(true));
};

const mineCall = (
  contract: string,
  method: string,
  args: any[],
  sender: string,
  options?: any
) => {
  const [entry] = simnet.mineBlock([
    tx.callPublicFn(contract, method, args, sender, options),
  ]);
  return entry as any;
};

const executeTimeLocked = (
  proposalResponse: any,
  governanceAccount: string,
  expectOk = true
) => {
  const proposalId = (proposalResponse.result as any).value?.value as string;
  expect(proposalId, "proposal id").toBeTruthy();
  simnet.mineEmptyBlocks(21600);
  const res = simnet.callPublicFn(
    "governance-v1",
    "execute",
    [Cl.bufferFromHex(proposalId)],
    governanceAccount
  );
  if (expectOk) {
    expect(res.result, "execute proposal").toBeOk(Cl.bool(true));
  } else {
    expect(res.result, "execute proposal fails").toBeErr(Cl.uint(expectOk as any));
  }
  return res;
};

describe("STX as market token: native facade, liquidity and governance", () => {
  beforeEach(() => {
    baseSetup();
  });

  // ---------------------------------------------------------------------------
  // NATIVE STX SPECIFICS
  // ---------------------------------------------------------------------------

  it("facade metadata reports native STX and declares no fungible token", () => {
    expect(
      simnet.callReadOnlyFn(MARKET, "get-name", [], deployer).result,
      "get-name"
    ).toBeOk(Cl.stringAscii("Stacks"));
    expect(
      simnet.callReadOnlyFn(MARKET, "get-symbol", [], deployer).result,
      "get-symbol"
    ).toBeOk(Cl.stringAscii("STX"));
    expect(
      simnet.callReadOnlyFn(MARKET, "get-decimals", [], deployer).result,
      "get-decimals"
    ).toBeOk(Cl.uint(6));
    expect(
      simnet.callReadOnlyFn(MARKET, "get-token-uri", [], deployer).result,
      "get-token-uri"
    ).toBeOk(Cl.none());

    expect(
      simnet.callReadOnlyFn("state-v1", "get-decimals", [], deployer).result,
      "state-v1 LP decimals follow the market token"
    ).toBeOk(Cl.uint(6));
    expect(
      simnet.callReadOnlyFn("staking-v1", "get-decimals", [], deployer).result,
      "staking-v1 staked LP decimals follow the market token"
    ).toBeOk(Cl.uint(6));

    // The facade declares no fungible token at all: no FT appears in the asset map or the source.
    const assetKeys = [...simnet.getAssetsMap().keys()];
    expect(assetKeys, "native STX is an asset").toContain("STX");
    expect(
      assetKeys.some((k) => k.includes("stx-sip010")),
      "no FT asset is registered under the facade"
    ).toBe(false);
    const source = readFileSync(
      resolve(process.cwd(), "tests-stx-market/.project/contracts/stx-sip010.clar"),
      "utf8"
    );
    expect(source).not.toMatch(/define-fungible-token/);

    // A facade transfer emits only a native stx_transfer_event.
    const res = simnet.callPublicFn(
      MARKET,
      "transfer",
      [Cl.uint(ONE_STX), Cl.principal(wallet1), Cl.principal(wallet2), Cl.none()],
      wallet1
    );
    expect(res.result).toBeOk(Cl.bool(true));
    expect(res.events.filter((e: any) => e.event === "ft_transfer_event")).toHaveLength(0);
    expect(stxEvents(res.events)).toHaveLength(1);
  });

  it("backing: free-liquidity, available-liquidity, balances and supply track the native STX runtime", () => {
    const probe = `
      (define-read-only (bal (who principal)) (stx-get-balance who))
      (define-read-only (supply) stx-liquid-supply)
      (define-read-only (acct (who principal)) (stx-account who))
    `;
    deploy("runtime-probe", probe);

    expect(stxBalance(STATE), "dust in state-v1 after initialize").toBe(1000n);
    expect(freeLiquidity(), "free-liquidity reads stx-get-balance(state-v1)").toBe(1000n);
    expect(readUint("state-v1", "available-liquidity")).toBe(1000n);
    expect(asUint(simnet.callReadOnlyFn("runtime-probe", "bal", [Cl.principal(STATE)], deployer).result)).toBe(1000n);
    expect(stxBalance(STATE)).toBe(nativeStx(STATE));

    // Deposit
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    expect(freeLiquidity(), "free-liquidity after deposit").toBe(1_000_000n * SIX_DECIMALS + 1000n);
    expect(stxBalance(STATE)).toBe(freeLiquidity());
    expect(nativeStx(STATE)).toBe(freeLiquidity());
    expect(readUint("state-v1", "available-liquidity")).toBe(
      freeLiquidity() - reserveBalance()
    );

    // Borrow
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    const borrowAmount = 100_000n * SIX_DECIMALS;
    borrow(borrowAmount, wallet1);
    expect(freeLiquidity(), "free-liquidity after borrow").toBe(
      1_000_000n * SIX_DECIMALS + 1000n - borrowAmount
    );
    expect(asUint(simnet.callReadOnlyFn("runtime-probe", "bal", [Cl.principal(STATE)], deployer).result)).toBe(freeLiquidity());
    expect(readUint("state-v1", "available-liquidity")).toBe(
      freeLiquidity() - reserveBalance()
    );
    for (const who of [wallet1, wallet4, wallet2, STATE]) {
      const facadeBal = stxBalance(who);
      const runtimeBal = asUint(
        simnet.callReadOnlyFn("runtime-probe", "bal", [Cl.principal(who)], deployer).result
      );
      expect(facadeBal, `facade get-balance(${who})`).toBe(runtimeBal);
      expect(facadeBal, `native account balance(${who})`).toBe(nativeStx(who));
    }

    // Repay (advance blocks so interest is non-zero)
    advance(10);
    repay(101_000n * SIX_DECIMALS, wallet1);
    expect(freeLiquidity()).toBe(stxBalance(STATE));
    expect(nativeStx(STATE)).toBe(freeLiquidity());
    expect(readUint("state-v1", "available-liquidity")).toBe(
      freeLiquidity() - reserveBalance()
    );

    // Withdraw
    const lpBefore = stxBalance(wallet4);
    withdraw(10_000n * SIX_DECIMALS, wallet4);
    expect(stxBalance(wallet4)).toBe(lpBefore + 10_000n * SIX_DECIMALS);
    expect(freeLiquidity()).toBe(stxBalance(STATE));
    expect(nativeStx(STATE)).toBe(freeLiquidity());
    expect(readUint("state-v1", "available-liquidity")).toBe(
      freeLiquidity() - reserveBalance()
    );

    // Supply: facade get-total-supply == stx-liquid-supply == sum of native balances
    const runtimeSupply = asUint(
      simnet.callReadOnlyFn("runtime-probe", "supply", [], deployer).result
    );
    expect(supplyOf(MARKET)).toBe(runtimeSupply);
    expect(runtimeSupply).toBe(totalNativeStx());

    // Reserve: available-liquidity = free-liquidity - reserve exactly
    const freeBeforeReserve = freeLiquidity();
    const reserveRes = simnet.callPublicFn(
      "state-v1",
      "deposit-to-reserve",
      [Cl.uint(5_000)],
      deployer
    );
    expect(reserveRes.result).toBeOk(Cl.bool(true));
    expect(reserveBalance()).toBe(5_000n);
    expect(freeLiquidity()).toBe(freeBeforeReserve + 5_000n);
    expect(readUint("state-v1", "available-liquidity")).toBe(
      freeLiquidity() - reserveBalance()
    );
    const withdrawRes = simnet.callPublicFn(
      "state-v1",
      "withdraw-from-reserve",
      [Cl.uint(1_000)],
      deployer
    );
    expect(withdrawRes.result).toBeOk(Cl.bool(true));
    expect(reserveBalance()).toBe(4_000n);
    expect(readUint("state-v1", "available-liquidity")).toBe(
      freeLiquidity() - reserveBalance()
    );

    // Sum of unlocked balances equals supply exactly in simnet.
    let unlockedSum = 0n;
    let lockedSum = 0n;
    for (const who of simnet.getAssetsMap().get("STX")!.keys()) {
      const acct = simnet.callReadOnlyFn("runtime-probe", "acct", [Cl.principal(who)], deployer).result;
      const t = tupleCV(acct);
      unlockedSum += t.value.unlocked.value as bigint;
      lockedSum += t.value.locked.value as bigint;
    }
    expect(lockedSum).toBe(0n);
    expect(unlockedSum).toBe(runtimeSupply);
    expect(unlockedSum <= runtimeSupply).toBe(true);
  });

  it("stacking probe: stx-account unlocked/locked fields and stx-transfer? error semantics; locks are not creatable in this simnet project", () => {
    const STX_PROBE = `
      (define-read-only (acct (who principal)) (stx-account who))
      (define-read-only (bal (who principal)) (stx-get-balance who))
      (define-read-only (supply) stx-liquid-supply)
      (define-public (move (amount uint) (sender principal) (recipient principal))
        (stx-transfer? amount sender recipient))
    `;
    deploy("stx-probe", STX_PROBE);

    const acct = simnet.callReadOnlyFn("stx-probe", "acct", [Cl.principal(wallet1)], deployer).result;
    const t = tupleCV(acct);
    expect(t.value.locked, "simnet has no stacking lock").toEqual(Cl.uint(0));
    expect(t.value["unlock-height"], "simnet has no unlock height").toEqual(Cl.uint(0));
    expect(t.value.unlocked, "unlocked equals the whole balance").toEqual(Cl.uint(nativeStx(wallet1)));
    expect(
      asUint(simnet.callReadOnlyFn("stx-probe", "bal", [Cl.principal(wallet1)], deployer).result)
    ).toBe(t.value.unlocked.value);
    expect(
      simnet.callReadOnlyFn(MARKET, "get-balance", [Cl.principal(wallet1)], deployer).result
    ).toBeOk(Cl.uint(nativeStx(wallet1)));

    // stx-liquid-supply read directly by the probe equals the facade's get-total-supply.
    const probeSupply = asUint(
      simnet.callReadOnlyFn("stx-probe", "supply", [], deployer).result
    );
    expect(supplyOf(MARKET)).toBe(probeSupply);

    // Native stx-transfer? error matrix, using the probe (not the facade).
    const asUser = (args: any[]) =>
      simnet.callPublicFn("stx-probe", "move", args, wallet1).result;
    expect(asUser([Cl.uint(0), Cl.principal(wallet2), Cl.principal(wallet3)]), "zero amount u3").toBeErr(Cl.uint(3));
    expect(asUser([Cl.uint(1), Cl.principal(wallet1), Cl.principal(wallet1)]), "self transfer u2").toBeErr(Cl.uint(2));
    expect(
      asUser([Cl.uint(nativeStx(wallet1) + 1n), Cl.principal(wallet1), Cl.principal(wallet2)]),
      "insufficient balance u1"
    ).toBeErr(Cl.uint(1));
    expect(asUser([Cl.uint(1), Cl.principal(wallet2), Cl.principal(wallet3)]), "sender != tx-sender u4").toBeErr(Cl.uint(4));

    // LIMITATION: this Clarinet project has no PoX/stacking contract, so a lock cannot be
    // created. locked is always 0 and stx-get-balance == unlocked; the "balance excludes
    // locked STX" and "stx-transfer? fails u1 when the unlocked balance is insufficient
    // but total balance covers" paths cannot be exercised locally.
    const lockedSum = 0n;
    expect(lockedSum).toBe(0n);
  });

  it("stx-transfer? sender/signature semantics through the facade: errors, memo, and pooled STX protection", () => {
    // direct transfer from tx-sender works
    const r1 = simnet.callPublicFn(
      MARKET,
      "transfer",
      [Cl.uint(ONE_STX), Cl.principal(wallet1), Cl.principal(wallet2), Cl.none()],
      wallet1
    );
    expect(r1.result).toBeOk(Cl.bool(true));
    expect(nativeStx(wallet2)).toBe(100_000_000_000_000n + ONE_STX);

    // sender != tx-sender -> u4
    const r2 = simnet.callPublicFn(
      MARKET,
      "transfer",
      [Cl.uint(ONE_STX), Cl.principal(wallet2), Cl.principal(wallet3), Cl.none()],
      wallet1
    );
    expect(r2.result, "sender mismatch").toBeErr(Cl.uint(4));

    // zero amount with a bogus sender still returns u3 (u3 checked before u4)
    const r3 = simnet.callPublicFn(
      MARKET,
      "transfer",
      [Cl.uint(0), Cl.principal(wallet2), Cl.principal(wallet3), Cl.none()],
      wallet1
    );
    expect(r3.result, "zero amount precedes sender check").toBeErr(Cl.uint(3));

    // sender == recipient -> u2
    const r4 = simnet.callPublicFn(
      MARKET,
      "transfer",
      [Cl.uint(ONE_STX), Cl.principal(wallet1), Cl.principal(wallet1), Cl.none()],
      wallet1
    );
    expect(r4.result, "self transfer").toBeErr(Cl.uint(2));

    // insufficient balance -> u1
    const r5 = simnet.callPublicFn(
      MARKET,
      "transfer",
      [Cl.uint(nativeStx(wallet1) + 1n), Cl.principal(wallet1), Cl.principal(wallet2), Cl.none()],
      wallet1
    );
    expect(r5.result, "insufficient balance").toBeErr(Cl.uint(1));

    // memo variant survives onto stx_transfer_event
    const withMemo = simnet.callPublicFn(
      MARKET,
      "transfer",
      [
        Cl.uint(ONE_STX),
        Cl.principal(wallet1),
        Cl.principal(wallet2),
        Cl.some(Cl.bufferFromAscii("granite")),
      ],
      wallet1
    );
    expect(withMemo.result).toBeOk(Cl.bool(true));
    expect((stxEvents(withMemo.events)[0].data as any).memo).toBe("6772616e697465");
    const withoutMemo = simnet.callPublicFn(
      MARKET,
      "transfer",
      [Cl.uint(ONE_STX), Cl.principal(wallet1), Cl.principal(wallet2), Cl.none()],
      wallet1
    );
    expect(withoutMemo.result).toBeOk(Cl.bool(true));
    expect((stxEvents(withoutMemo.events)[0].data as any).memo).toBe("");

    // An EOA cannot move state-v1's pooled STX by naming state-v1 as sender.
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    const stateBefore = stxBalance(STATE);
    const drain = simnet.callPublicFn(
      MARKET,
      "transfer",
      [Cl.uint(ONE_STX), Cl.principal(STATE), Cl.principal(wallet1), Cl.none()],
      wallet1
    );
    expect(drain.result, "EOA cannot spend state-v1's pooled STX").toBeErr(Cl.uint(4));
    expect(stxBalance(STATE), "pooled STX unchanged").toBe(stateBefore);
  });

  it("transfer-to under as-contract sends from the state-v1 principal and supports contract-principal recipients", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    const borrowAmount = 10_000n * SIX_DECIMALS;
    const borrowRes = borrow(borrowAmount, wallet1);
    const borStx = stxEvents(borrowRes.events);
    expect(borStx, "borrow emits one native STX transfer").toHaveLength(1);
    expect(borStx[0].data.sender, "borrow payout sent by state-v1").toBe(STATE);
    expect(borStx[0].data.recipient).toBe(wallet1);
    expect(borStx[0].data.amount).toBe(String(borrowAmount));
    expect(nativeStx(wallet1)).toBeGreaterThan(0n);

    // Withdraw paying a contract principal (mock-btc) and the burn address.
    const contractRecipient = `${deployer}.mock-btc`;
    const contractBefore = nativeStx(contractRecipient);
    const withdrawContract = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(10_000n * SIX_DECIMALS), Cl.contractPrincipal(deployer, "mock-btc")],
      wallet4
    );
    expect(withdrawContract.result).toBeOk(Cl.bool(true));
    const wcStx = stxEvents(withdrawContract.events);
    expect(wcStx).toHaveLength(1);
    expect(wcStx[0].data.sender).toBe(STATE);
    expect(wcStx[0].data.recipient).toBe(contractRecipient);
    expect(wcStx[0].data.amount).toBe(String(10_000n * SIX_DECIMALS));
    expect(nativeStx(contractRecipient)).toBe(contractBefore + 10_000n * SIX_DECIMALS);

    const burnBefore = nativeStx(BURN_ADDRESS);
    const withdrawBurn = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(10_000n * SIX_DECIMALS), Cl.principal(BURN_ADDRESS)],
      wallet4
    );
    expect(withdrawBurn.result).toBeOk(Cl.bool(true));
    const wbStx = stxEvents(withdrawBurn.events);
    expect(wbStx).toHaveLength(1);
    expect(wbStx[0].data.sender).toBe(STATE);
    expect(wbStx[0].data.recipient).toBe(BURN_ADDRESS);
    expect(nativeStx(BURN_ADDRESS)).toBe(burnBefore + 10_000n * SIX_DECIMALS);
  });

  it("direct native STX donation raises free-liquidity but not the LP withdrawal cap ceiling while total-assets is unchanged", () => {
    deposit(1_000_000n, wallet4); // 1 STX raw -> totalAssets 1_001_000
    setCaps({ lp: 10_000_000 }); // 10%

    expect(lpParams().totalAssets).toBe(1_001_000n);
    expect(lpParams().totalShares).toBe(1_001_000n);
    expect(stxBalance(STATE)).toBe(1_001_000n);

    const beforeCaps = tupleCV(
      simnet.callReadOnlyFn("utility", "get-market-withdrawal-caps", [Cl.uint(0)], deployer).result
    );
    const lpBefore = beforeCaps.value.lp;
    expect(tupleUint(lpBefore, "max-bucket")).toBe(100_100n); // 10% of 1,001,000
    expect(tupleUint(lpBefore, "new-bucket")).toBe(100_100n);

    // Without the donation a 150,000 withdrawal is rejected by the LP cap.
    const blocked = tryWithdraw(150_000n, wallet4);
    expect(blocked.result, "withdraw over the LP cap before donation").toBeErr(Cl.uint(120002));

    // Donate 5 STX directly to state-v1 (unrelated to LP accounting).
    const donation = simnet.transferSTX(5_000_000, STATE, wallet3);
    expect(donation.result).toBeOk(Cl.bool(true));
    expect(stxBalance(STATE)).toBe(6_001_000n);
    expect(nativeStx(STATE)).toBe(6_001_000n);
    expect(freeLiquidity()).toBe(6_001_000n);
    expect(lpParams().totalAssets, "donation does not change total-assets").toBe(1_001_000n);
    expect(lpParams().totalShares).toBe(1_001_000n);

    const afterCaps = tupleCV(
      simnet.callReadOnlyFn("utility", "get-market-withdrawal-caps", [Cl.uint(0)], deployer).result
    );
    expect(tupleUint(afterCaps.value.lp, "max-bucket")).toBe(100_100n); // 10% of total-assets 1,001,000, not 600,100
    expect(tupleUint(afterCaps.value.lp, "new-bucket")).toBe(100_100n);

    // The 150,000 withdrawal still fails: the donation did not raise the ceiling.
    const afterDonation = tryWithdraw(150_000n, wallet4);
    expect(afterDonation.result, "withdraw over the tracked LP cap after donation").toBeErr(Cl.uint(120002));

    // The ceiling itself (100,000 = 10% of total-assets 1,001,000) is withdrawable.
    const atCeiling = withdraw(100_000n, wallet4);
    const stxEv = stxEvents(atCeiling.events);
    expect(stxEv[0].data.sender).toBe(STATE);
    expect(atCeiling.result).toBeOk(Cl.bool(true));
    expect(lpParams().totalAssets).toBe(901_000n);
    expect(stxBalance(STATE)).toBe(5_901_000n);
    expect(nativeStx(wallet4)).toBeGreaterThan(0n);
  });

  it("no conflation with STX collateral: unregistered add-collateral fails u108 (u20007 only when max-ltv is 0); registering stx-sip010 conflates liquidity and collateral", () => {
    // Normal configuration: STX is not a supported collateral.
    expect(
      simnet.callReadOnlyFn("state-v1", "get-collateral", [Cl.contractPrincipal(deployer, MARKET)], deployer).result
    ).toBeNone();
    const unregistered = tryAddCollateral(MARKET, 10_000_000n, wallet2);
    // state-v1.get-collateral-params unwraps the missing map entry with its own
    // ERR-COLLATERAL-NOT-SUPPORTED (u108), so borrower-v1 propagates u108 before reaching its
    // own max-ltv > 0 check (u20007). The task expected u20007; actual is u108.
    expect(unregistered.result, "unregistered STX collateral fails with state-v1 u108").toBeErr(Cl.uint(108));

    // borrower-v1's own u20007 is reachable when a token is registered with max-ltv = 0.
    expect(
      trySetCollateralSettings(MARKET, 0, 65_000_000, 10_000_000, 6).result
    ).toBeOk(Cl.bool(true));
    const zeroLtv = tryAddCollateral(MARKET, 1_000_000n, wallet2);
    expect(zeroLtv.result, "max-ltv 0 registration rejects with u20007").toBeErr(Cl.uint(20007));

    // Register STX as collateral and post it alongside LP liquidity.
    setCollateralSettings(MARKET, 50_000_000, 65_000_000, 10_000_000, 6);
    deposit(1_000_000n, wallet4); // state-v1 STX balance 1,001,000; totalAssets 1,001,000
    const stateBefore = stxBalance(STATE);
    const assetsBefore = lpParams().totalAssets;
    addCollateral(MARKET, 10_000_000n, wallet2); // 10 STX posted as collateral

    expect(stxBalance(STATE)).toBe(stateBefore + 10_000_000n);
    expect(freeLiquidity(), "free-liquidity includes posted STX collateral").toBe(
      stateBefore + 10_000_000n
    );
    expect(lpParams().totalAssets, "total-assets excludes posted collateral").toBe(assetsBefore);
    expect(readUint("state-v1", "available-liquidity")).toBe(
      freeLiquidity() - reserveBalance()
    );

    // The collateral withdrawal cap bucket reads the total STX balance of state-v1
    // (liquidity + collateral), not the user's collateral balance.
    setCaps({ collateral: { [MARKET]: 10_000_000 } }); // 10%
    const removed = tryRemoveCollateral(MARKET, 1n, wallet2);
    expect(removed.result).toBeOk(Cl.bool(true));
    const bucket = capBucket("get-collateral-bucket", MARKET);
    expect(bucket, "collateral bucket = 10% of total state-v1 STX minus the removal").toBe(
      1_100_099n // floor(11,001,000 * 10%) - 1
    );
    expect(bucket).not.toBe(999_999n); // 10% of the 10,000,000 collateral alone minus 1
  });

  describe("STX market token price scaling ($0.25 vs $1)", () => {
    it("at $0.25: borrow ceiling is 4x in STX, debt USD value is unchanged, health and liquidation repayment scale by the price", () => {
      deposit(1_000_000n * SIX_DECIMALS, wallet4);
      mintSbtc(ONE_BTC, wallet1); // $60,000
      addCollateral(SBTC, ONE_BTC, wallet1);

      const ceiling = 120_000n * SIX_DECIMALS; // $30,000 / $0.25 = 120,000 STX
      expect(tryBorrow(ceiling, wallet1).result, "at the ceiling").toBeOk(Cl.bool(true));
      expect(tryBorrow(1n, wallet1).result, "above the ceiling").toBeErr(Cl.uint(20002));

      const health = healthOf(wallet1);
      expect(health.type).toBe("ok");
      const h = health.value.value;
      expect(h["current-debt"].value).toBe(ceiling);
      expect(h["current-debt-adjusted"].value, "120,000 STX * $0.25 = $30,000 * 1e6").toBe(30_000_000_000n);
      expect(h["total-liquid-ltv"].value).toBe(39_000_000_000n);
      expect(h["position-health"].value).toBe(130_000_000n);

      // Crash sBTC to $20,000: debt $30,000 vs collateral $20,000 -> unhealthy, liquidatable.
      setFixedPrice(SBTC, 20_000n * EIGHT_DECIMALS);
      advance(6);

      const repayValue = 1_000n * SIX_DECIMALS; // $1,000 of USD value
      const liqData = liquidationData(wallet1, SBTC, repayValue);
      expect(liqData.type).toBe("ok");
      expect(tupleUint(liqData, "repay-amount")).toBe(repayValue);
      expect(tupleUint(liqData, "repay-amount-tokens"), "$1,000 / $0.25 = 4,000 STX").toBe(
        4_000n * SIX_DECIMALS
      );

      const liquidatorBefore = stxBalance(wallet5);
      const stateBefore = stxBalance(STATE);
      const liq = liquidate(SBTC, wallet1, repayValue, 0n, wallet5);
      const repaid = stxEvents(liq.events).find(
        (e: any) => e.data.sender === wallet5 && e.data.recipient === STATE
      );
      expect(repaid, "liquidator repays in native STX").toBeTruthy();
      expect(repaid.data.amount).toBe(String(4_000n * SIX_DECIMALS));
      expect(liquidatorBefore - stxBalance(wallet5)).toBe(4_000n * SIX_DECIMALS);
      expect(stxBalance(STATE) - stateBefore).toBe(4_000n * SIX_DECIMALS);
    });

    it("at $1: the same $30,000 ceiling is 30,000 STX (4x smaller), debt USD value, health and liquidation repayment confirm the 4x ratio", () => {
      setFixedPrice(MARKET, 1n * EIGHT_DECIMALS); // $1.00
      deposit(1_000_000n * SIX_DECIMALS, wallet4);
      mintSbtc(ONE_BTC, wallet1);
      addCollateral(SBTC, ONE_BTC, wallet1);

      const ceiling = 30_000n * SIX_DECIMALS; // $30,000 / $1 = 30,000 STX
      expect(tryBorrow(ceiling, wallet1).result, "at the ceiling").toBeOk(Cl.bool(true));
      expect(tryBorrow(1n, wallet1).result, "above the ceiling").toBeErr(Cl.uint(20002));

      const health = healthOf(wallet1);
      expect(health.type).toBe("ok");
      const h = health.value.value;
      expect(h["current-debt"].value).toBe(ceiling);
      expect(h["current-debt-adjusted"].value, "30,000 STX * $1 = $30,000 * 1e6").toBe(30_000_000_000n);
      expect(h["total-liquid-ltv"].value).toBe(39_000_000_000n);
      expect(h["position-health"].value).toBe(130_000_000n);

      setFixedPrice(SBTC, 20_000n * EIGHT_DECIMALS);
      advance(6);

      const repayValue = 1_000n * SIX_DECIMALS;
      const liqData = liquidationData(wallet1, SBTC, repayValue);
      expect(liqData.type).toBe("ok");
      expect(tupleUint(liqData, "repay-amount")).toBe(repayValue);
      expect(tupleUint(liqData, "repay-amount-tokens"), "$1,000 / $1 = 1,000 STX").toBe(
        1_000n * SIX_DECIMALS
      );

      const liquidatorBefore = stxBalance(wallet5);
      const stateBefore = stxBalance(STATE);
      const liq = liquidate(SBTC, wallet1, repayValue, 0n, wallet5);
      const repaid = stxEvents(liq.events).find(
        (e: any) => e.data.sender === wallet5 && e.data.recipient === STATE
      );
      expect(repaid).toBeTruthy();
      expect(repaid.data.amount).toBe(String(1_000n * SIX_DECIMALS));
      expect(liquidatorBefore - stxBalance(wallet5)).toBe(1_000n * SIX_DECIMALS);
      expect(stxBalance(STATE) - stateBefore).toBe(1_000n * SIX_DECIMALS);
    });
  });

  // ---------------------------------------------------------------------------
  // POST-CONDITIONS
  // ---------------------------------------------------------------------------

  it("post-condition (a): a fungible condition naming stx-sip010 with sent_greater_than aborts a market call moving native STX", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    const pc = Pc.principal(wallet2)
      .willSendGt(0n)
      .ft(`${deployer}.stx-sip010`, "stx-sip010");
    const entry = mineCall(
      "liquidity-provider-v1",
      "deposit",
      [Cl.uint(1000n), Cl.principal(wallet2)],
      wallet2,
      { postConditions: [pc], postConditionMode: "allow" }
    );
    expect(entry.status).toBe("included_failure");
    expect(entry.kind).toBe("abort_by_post_condition");
  });

  it("post-condition (b): the same fungible condition sent_equal_to 0 passes while native STX actually moves", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    const before = stxBalance(wallet2);
    const pc = Pc.principal(wallet2)
      .willSendEq(0n)
      .ft(`${deployer}.stx-sip010`, "stx-sip010");
    const res = simnet.callPublicFn(
      "liquidity-provider-v1",
      "deposit",
      [Cl.uint(10_000n), Cl.principal(wallet2)],
      wallet2,
      { postConditions: [pc], postConditionMode: "allow" }
    );
    expect(res.result).toBeOk(Cl.bool(true));
    expect(stxBalance(wallet2)).toBe(before - 10_000n);
  });

  it("post-condition (c): a native STX condition on state-v1 with sent_greater_than_or_equal_to in deny mode allows borrow and withdraw payouts", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    const borrowAmount = 10_000n * SIX_DECIMALS;

    const withdrawAmount = 10_000n;
    const withdrawShares = 10_000n;
    const withdrawPcs = [
      Pc.principal(STATE).willSendGte(withdrawAmount).ustx(),
      Pc.principal(wallet4)
        .willSendGte(withdrawShares)
        .ft(`${deployer}.state-v1`, "lp-token"),
    ];
    const withdrawRes = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(withdrawAmount), Cl.principal(wallet4)],
      wallet4,
      { postConditions: withdrawPcs, postConditionMode: "deny" }
    );
    expect(withdrawRes.result).toBeOk(Cl.bool(true));

    const borrowRes = simnet.callPublicFn(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(borrowAmount), Cl.none()],
      wallet1,
      {
        postConditions: [Pc.principal(STATE).willSendGte(borrowAmount).ustx()],
        postConditionMode: "deny",
      }
    );
    expect(borrowRes.result).toBeOk(Cl.bool(true));
    expect(stxBalance(wallet1)).toBe(100_000_000_000_000n + borrowAmount);
  });

  it("post-condition (d): naming the originator principal in originator mode does not cover a contract payout", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    const borrowAmount = 10_000n * SIX_DECIMALS;
    const before = stxBalance(wallet1);
    const pcUser = Pc.principal(wallet1).willSendGte(borrowAmount).ustx();
    const entry = mineCall(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(borrowAmount), Cl.none()],
      wallet1,
      { postConditions: [pcUser], postConditionMode: "originator" }
    );
    expect(entry.status).toBe("included_failure");
    expect(entry.kind).toBe("abort_by_post_condition");
    expect(stxBalance(wallet1), "rolled back").toBe(before);
  });

  it("post-condition (e): deny mode with no post-condition rejects add-collateral and borrow", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    const addDenied = mineCall(
      "borrower-v1",
      "add-collateral",
      [Cl.contractPrincipal(deployer, SBTC), Cl.uint(ONE_BTC), Cl.none()],
      wallet1,
      { postConditions: [], postConditionMode: "deny" }
    );
    expect(addDenied.status).toBe("included_failure");
    expect(addDenied.kind).toBe("abort_by_post_condition");

    addCollateral(SBTC, ONE_BTC, wallet1);
    const borrowDenied = mineCall(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(10_000n * SIX_DECIMALS), Cl.none()],
      wallet1,
      { postConditions: [], postConditionMode: "deny" }
    );
    expect(borrowDenied.status).toBe("included_failure");
    expect(borrowDenied.kind).toBe("abort_by_post_condition");
  });

  it("post-condition (f): a native STX condition on the user principal in deny mode covers user->state-v1 deposit", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    const before = stxBalance(wallet2);
    const pcUser = Pc.principal(wallet2).willSendEq(10_000n).ustx();
    const res = simnet.callPublicFn(
      "liquidity-provider-v1",
      "deposit",
      [Cl.uint(10_000n), Cl.principal(wallet2)],
      wallet2,
      { postConditions: [pcUser], postConditionMode: "deny" }
    );
    expect(res.result).toBeOk(Cl.bool(true));
    expect(stxBalance(wallet2)).toBe(before - 10_000n);
  });

  // ---------------------------------------------------------------------------
  // UTILITY AND READ-ONLY PATHS
  // ---------------------------------------------------------------------------

  it("utility get-market-state reports native balance, sbtc, caps, shares and staking fields", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * SIX_DECIMALS, wallet1);
    initStaking();
    stake(10_000n, wallet4);

    const res = simnet.callReadOnlyFn("utility", "get-market-state", [], deployer).result;
    expect(res.type).toBe("ok");
    const t = tupleCV(res).value;
    expect(t["market-token-balance"].value).toBe(stxBalance(STATE));
    expect(t["market-token-balance"].value).toBe(nativeStx(STATE));
    expect(t["sbtc-balance"].value).toBe(tokenBalance(SBTC, STATE));
    expect(t["sbtc-balance"].value).toBe(ONE_BTC);
    expect(t["reserve-balance"].value).toBe(reserveBalance());
    expect(t["asset-cap"].value).toBe(WIDE_CAP);
    expect(t["borrowable-balance"].value).toBe(borrowableBalance());
    expect(t["total-debt-shares"].value).toBe(debtParams().totalDebtShares);
    expect(t["total-lp-shares"].value).toBe(
      asUint(simnet.callReadOnlyFn("state-v1", "get-total-supply", [], deployer).result)
    );
    expect(t["total-assets"].value).toBe(lpParams().totalAssets);

    const staking = t.staking.value;
    expect(staking["total-staked-tokens"].value).toBe(
      asUint(simnet.callReadOnlyFn("staking-v1", "get-total-supply", [], deployer).result)
    );
    expect(staking["active-staked-lp-tokens"].value).toBe(
      asUint(simnet.callReadOnlyFn("staking-v1", "get-active-staked-lp-tokens", [], deployer).result)
    );
    expect(staking["total-staked-lp-tokens"].value).toBe(
      asUint(simnet.callReadOnlyFn("staking-v1", "get-total-staked-lp-tokens", [], deployer).result)
    );
    expect(staking["total-staked-tokens"].value).toBeGreaterThan(0n);

    const onchain = t["on-chain-accrue-params"].value;
    const accrueParams = tupleCV(
      simnet.callReadOnlyFn("state-v1", "get-accrue-interest-params", [], deployer).result
    ).value;
    expect(onchain["last-accrued-block-time"].value).toBe(accrueParams["last-accrued-block-time"].value);
    expect(onchain["lp-interest"].value).toBe(accrueParams["lp-interest"].value);
    expect(onchain["staked-interest"].value).toBe(accrueParams["staked-interest"].value);
    expect(onchain["protocol-interest"].value).toBe(accrueParams["protocol-interest"].value);
    expect(onchain["protocol-reserve-percentage"].value).toBe(
      accrueParams["protocol-reserve-percentage"].value
    );
    expect(onchain["total-assets"].value).toBe(accrueParams["total-assets"].value);
  });

  it("utility accrued-interest preview matches an actual accrual committed to state-v1", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * SIX_DECIMALS, wallet1);
    advance(10);

    const code = `
      (define-public (accrue-and-report)
        (let (
          (preview (unwrap! (contract-call? .utility get-market-state) (err u1)))
          (p (unwrap! (contract-call? .state-v1 get-accrue-interest-params) (err u2)))
          (sr (unwrap! (contract-call? .staking-reward-v1 calculate-staking-reward-percentage
                  (contract-call? .staking-v1 get-active-staked-lp-tokens)) (err u3)))
          (actual (unwrap! (contract-call? .linear-kinked-ir-v1 accrue-interest
              (get last-accrued-block-time p)
              (get lp-interest p)
              (get staked-interest p)
              sr
              (get protocol-interest p)
              (get protocol-reserve-percentage p)
              (get total-assets p)) (err u4)))
          (pv-last (get last-accrued-block-time preview))
          (pv-lp (get lp-open-interest preview))
          (pv-staked (get staked-open-interest preview))
          (pv-protocol (get protocol-open-interest preview))
          (pv-total (get total-assets preview))
        )
        (try! (contract-call? .state-v1 set-accrued-interest actual))
        (ok {
          matches: (and
            (is-eq pv-last (get last-accrued-block-time actual))
            (is-eq pv-lp (get lp-open-interest actual))
            (is-eq pv-staked (get staked-open-interest actual))
            (is-eq pv-protocol (get protocol-open-interest actual))
            (is-eq pv-total (get total-assets actual))),
          preview: { last: pv-last, lp: pv-lp, staked: pv-staked, protocol: pv-protocol, total: pv-total },
          actual: actual
        })))
    `;
    deploy("accrual-probe", code);
    const allow = simnet.callPublicFn(
      "state-v1",
      "set-allowed-contract",
      [Cl.contractPrincipal(deployer, "accrual-probe")],
      deployer
    );
    expect(allow.result).toBeOk(Cl.bool(true));

    const beforeParams = tupleCV(
      simnet.callReadOnlyFn("state-v1", "get-accrue-interest-params", [], deployer).result
    ).value;
    const beforeLp = beforeParams["lp-interest"].value as bigint;
    const beforeAssets = beforeParams["total-assets"].value as bigint;

    const res = simnet.callPublicFn("accrual-probe", "accrue-and-report", [], deployer).result;
    expect(res.type).toBe("ok");
    const out = tupleCV(res).value;
    expect(out.matches.type, "utility preview equals the actual accrual tuple").toBe("true");
    expect(out.actual.value["lp-open-interest"].value).toBeGreaterThan(beforeLp);
    expect(out.actual.value["total-assets"].value).toBeGreaterThan(beforeAssets);

    const afterParams = tupleCV(
      simnet.callReadOnlyFn("state-v1", "get-accrue-interest-params", [], deployer).result
    ).value;
    expect(afterParams["lp-interest"].value).toBe(out.preview.value.lp.value);
    expect(afterParams["staked-interest"].value).toBe(out.preview.value.staked.value);
    expect(afterParams["protocol-interest"].value).toBe(out.preview.value.protocol.value);
    expect(afterParams["total-assets"].value).toBe(out.preview.value.total.value);
    expect(afterParams["last-accrued-block-time"].value).toBe(out.preview.value.last.value);
  });

  it("utility withdrawal-cap previews use STX liquidity, reject unsupported collateral, and read the STX facade correctly", () => {
    deposit(1_000_000n, wallet4); // state STX balance and borrowable-balance 1,001,000
    setCaps({ lp: 40_000_000, debt: 70_000_000 });

    const inflow = 12_345_678n;
    const stxLiquidity = stxBalance(STATE);
    expect(stxLiquidity).toBe(1_001_000n);
    expect(borrowableBalance()).toBe(1_001_000n);

    const caps = simnet.callReadOnlyFn(
      "utility",
      "get-market-withdrawal-caps",
      [Cl.uint(inflow)],
      deployer
    ).result;
    expect(caps.type).toBe("ok");
    const c = tupleCV(caps).value;
    const lp = c.lp;
    expect(tupleUint(lp, "cap-factor")).toBe(40_000_000n);
    expect(tupleUint(lp, "max-bucket")).toBe(400_400n);
    expect(tupleUint(lp, "old-bucket")).toBe(0n);
    expect(tupleUint(lp, "new-bucket")).toBe(400_400n + inflow);
    const debt = c.debt;
    expect(tupleUint(debt, "cap-factor")).toBe(70_000_000n);
    expect(tupleUint(debt, "max-bucket")).toBe(700_700n);
    expect(tupleUint(debt, "old-bucket")).toBe(0n);
    expect(tupleUint(debt, "new-bucket")).toBe(700_700n + inflow);

    // Unsupported collateral (STX is not registered as collateral by default)
    const unsupported = simnet.callReadOnlyFn(
      "utility",
      "get-collateral-withdrawal-caps",
      [Cl.contractPrincipal(deployer, MARKET), Cl.uint(0), Cl.uint(0)],
      deployer
    ).result;
    expect(unsupported).toBeErr(Cl.uint(120004));
    const unsupportedEth = simnet.callReadOnlyFn(
      "utility",
      "get-collateral-withdrawal-caps",
      [Cl.contractPrincipal(deployer, ETH), Cl.uint(0), Cl.uint(0)],
      deployer
    ).result;
    expect(unsupportedEth).toBeErr(Cl.uint(120004));

    // sBTC collateral bucket against state-v1's actual sBTC balance
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    setCaps({ collateral: { [SBTC]: 80_000_000 } });
    const btcLiquidity = tokenBalance(SBTC, STATE);
    expect(btcLiquidity).toBe(ONE_BTC);
    const btcCaps = simnet.callReadOnlyFn(
      "utility",
      "get-collateral-withdrawal-caps",
      [Cl.contractPrincipal(deployer, SBTC), Cl.uint(btcLiquidity), Cl.uint(inflow)],
      deployer
    ).result;
    expect(btcCaps.type).toBe("ok");
    const bc = tupleCV(btcCaps);
    expect(tupleUint(bc, "cap-factor")).toBe(80_000_000n);
    expect(tupleUint(bc, "max-bucket")).toBe(80_000_000n);
    expect(tupleUint(bc, "old-bucket")).toBe(0n);
    expect(tupleUint(bc, "new-bucket")).toBe(80_000_000n + inflow);

    // STX facade market reads correctly when STX itself is registered as collateral.
    setCollateralSettings(MARKET, 50_000_000, 65_000_000, 10_000_000, 6);
    setCaps({ collateral: { [MARKET]: 25_000_000 } });
    const stxCaps = simnet.callReadOnlyFn(
      "utility",
      "get-collateral-withdrawal-caps",
      [Cl.contractPrincipal(deployer, MARKET), Cl.uint(stxBalance(STATE)), Cl.uint(777n)],
      deployer
    ).result;
    expect(stxCaps.type).toBe("ok");
    const sc = tupleCV(stxCaps);
    const expectedMax = (stxBalance(STATE) * 25_000_000n) / 100_000_000n;
    expect(tupleUint(sc, "cap-factor")).toBe(25_000_000n);
    expect(tupleUint(sc, "max-bucket")).toBe(expectedMax);
    expect(tupleUint(sc, "new-bucket")).toBe(expectedMax + 777n);
  });

  it("read-only paths: borrower collateral value, liquidator views, state params, token metadata and constants", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * SIX_DECIMALS, wallet1);

    // constants
    expect(readUint("constants-v1", "get-market-token-decimals")).toBe(6n);
    expect(readUint("constants-v2", "get-market-token-decimals")).toBe(6n);

    // borrower-v1.get-user-collaterals-value
    const collateralValue = simnet.callReadOnlyFn(
      "borrower-v1",
      "get-user-collaterals-value",
      [Cl.principal(wallet1), Cl.list([Cl.uint(converted_price(SBTC))])],
      deployer
    ).result;
    expect(collateralValue).toBeOk(Cl.uint(60_000_000_000n)); // 1 BTC at $60k, 1e6-scaled
    const noPositionValue = simnet.callReadOnlyFn(
      "borrower-v1",
      "get-user-collaterals-value",
      [Cl.principal(wallet2), Cl.list([Cl.uint(converted_price(SBTC))])],
      deployer
    ).result;
    expect(noPositionValue).toBeErr(Cl.uint(20003));

    // liquidator-v1.account-health (healthy)
    const health = simnet.callReadOnlyFn(
      "liquidator-v1",
      "account-health",
      [
        Cl.principal(wallet1),
        Cl.uint(converted_price(MARKET)),
        Cl.list([Cl.uint(converted_price(SBTC))]),
      ],
      deployer
    ).result;
    expect(health.type).toBe("ok");
    const hf = health.value.value;
    expect(hf["position-health"].value).toBe(156_000_000n);
    expect(hf["total-liquid-ltv"].value).toBe(39_000_000_000n);
    expect(hf["current-debt"].value).toBe(100_000n * SIX_DECIMALS);
    expect(hf["current-debt-adjusted"].value).toBe(25_000_000_000n);
    expect(hf["borrowed-amount"].value).toBe(100_000n * SIX_DECIMALS);
    expect(hf["total-borrowed-amount"].value).toBe(100_000n * SIX_DECIMALS);
    expect(hf.collaterals.value).toHaveLength(1);

    // healthy user has no repayment info (u30003)
    const healthyRepayment = simnet.callReadOnlyFn(
      "liquidator-v1",
      "user-collateral-repayment-info",
      [
        Cl.contractPrincipal(deployer, SBTC),
        Cl.principal(wallet1),
        Cl.uint(100_000n * SIX_DECIMALS),
        Cl.uint(converted_price(MARKET)),
        Cl.list([Cl.uint(converted_price(SBTC))]),
      ],
      deployer
    ).result;
    expect(healthyRepayment).toBeErr(Cl.uint(30003));

    // Make the position unhealthy: sBTC to $20,000
    setFixedPrice(SBTC, 20_000n * EIGHT_DECIMALS);
    advance(6);
    const unhealthyHealth = simnet.callReadOnlyFn(
      "liquidator-v1",
      "account-health",
      [
        Cl.principal(wallet1),
        Cl.uint(converted_price(MARKET)),
        Cl.list([Cl.uint(converted_price(SBTC))]),
      ],
      deployer
    ).result;
    expect(unhealthyHealth.type).toBe("ok");
    expect(unhealthyHealth.value.value["position-health"].value).toBe(52_000_000n);
    expect(unhealthyHealth.value.value["total-liquid-ltv"].value).toBe(13_000_000_000n);

    const repayValue = 1_000n * SIX_DECIMALS;
    const liq = simnet.callReadOnlyFn(
      "liquidator-v1",
      "get-liquidation-data",
      [
        Cl.principal(wallet1),
        Cl.contractPrincipal(deployer, SBTC),
        Cl.uint(repayValue),
        Cl.uint(converted_price(MARKET)),
        Cl.list([Cl.uint(converted_price(SBTC))]),
      ],
      deployer
    ).result;
    expect(liq.type).toBe("ok");
    const l = tupleCV(liq).value;
    expect(l["repay-amount"].value).toBe(repayValue);
    expect(l["repay-amount-tokens"].value).toBe(4_000n * SIX_DECIMALS);
    expect(l["collateral-price"].value).toBe(2_000_000_000_000n);
    const info = l["repayment-info"].value;
    expect(info["collateral-value"].value).toBe(20_000_000_000n);
    expect(info["total-collaterals-liquid-value"].value).toBe(13_000_000_000n);
    expect(info["debt"].value).toBe(25_000_000_000n);
    expect(info["collateral-liquid-ltv"].value).toBe(65_000_000n);
    expect(info["liquidation-discount"].value).toBe(10_000_000n);
    expect(info["denominator"].value).toBe(28_500_000n);
    expect(info["repay-allowed"].value).toBe(18_181_818_182n);
    expect(info["repay-amount-without-discount"].value).toBe(18_181_818_182n);
    expect(info["total-repay-amount"].value).toBe(42_105_263_157n);
    expect(l["collateral-to-give"].value).toBe(5_500_000n);

    const repayment = simnet.callReadOnlyFn(
      "liquidator-v1",
      "user-collateral-repayment-info",
      [
        Cl.contractPrincipal(deployer, SBTC),
        Cl.principal(wallet1),
        Cl.uint(100_000n * SIX_DECIMALS),
        Cl.uint(converted_price(MARKET)),
        Cl.list([Cl.uint(converted_price(SBTC))]),
      ],
      deployer
    ).result;
    expect(repayment).toBeOk(Cl.uint(18_181_818_182n));

    // state-v1 read-only params
    expect(debtParams().openInterest).toBe(100_000n * SIX_DECIMALS);
    expect(debtParams().totalDebtShares).toBe(100_000n * SIX_DECIMALS);
    const openInterest = tupleCV(
      simnet.callReadOnlyFn("state-v1", "get-open-interest", [], deployer).result
    );
    expect(tupleUint(openInterest, "lp-open-interest")).toBe(100_000n * SIX_DECIMALS);
    expect(tupleUint(openInterest, "staked-open-interest")).toBe(0n);
    expect(tupleUint(openInterest, "protocol-open-interest")).toBe(0n);

    const accrueParams = tupleCV(
      simnet.callReadOnlyFn("state-v1", "get-accrue-interest-params", [], deployer).result
    );
    expect(tupleUint(accrueParams, "lp-interest")).toBe(100_000n * SIX_DECIMALS);
    expect(tupleUint(accrueParams, "staked-interest")).toBe(0n);
    expect(tupleUint(accrueParams, "protocol-interest")).toBe(0n);
    expect(tupleUint(accrueParams, "protocol-reserve-percentage")).toBe(0n);
    expect(tupleUint(accrueParams, "total-assets")).toBe(1_000_000n * SIX_DECIMALS + 1000n);
    expect(tupleUint(accrueParams, "last-accrued-block-time")).toBeGreaterThan(0n);

    const collateralParams = simnet.callReadOnlyFn(
      "state-v1",
      "get-collateral-params",
      [Cl.contractPrincipal(deployer, SBTC), Cl.principal(wallet1)],
      deployer
    ).result;
    expect(collateralParams.type).toBe("ok");
    const cp = tupleCV(collateralParams).value;
    const ci = cp["collateral-info"].value;
    expect(ci["max-ltv"].value).toBe(50_000_000n);
    expect(ci["liquidation-ltv"].value).toBe(65_000_000n);
    expect(ci["liquidation-premium"].value).toBe(10_000_000n);
    expect(ci.decimals.value).toBe(8n);
    expect(cp["user-balance"].value.value.amount.value).toBe(ONE_BTC);
    const up = cp["user-position"].value;
    expect(up["debt-shares"].value).toBe(100_000n * SIX_DECIMALS);
    expect(up["borrowed-amount"].value).toBe(100_000n * SIX_DECIMALS);
    expect(up.collaterals.value).toHaveLength(1);

    const unsupportedCollateralParams = simnet.callReadOnlyFn(
      "state-v1",
      "get-collateral-params",
      [Cl.contractPrincipal(deployer, ETH), Cl.principal(wallet1)],
      deployer
    ).result;
    expect(unsupportedCollateralParams).toBeErr(Cl.uint(108));

    const borrowRepay = tupleCV(
      simnet.callReadOnlyFn("state-v1", "get-borrow-repay-params", [Cl.principal(wallet1)], deployer).result
    );
    expect(tupleUint(borrowRepay, "total-borrowed-amount")).toBe(100_000n * SIX_DECIMALS);
    expect(borrowRepay.value["user-position"].type).toBe("some");
    const borrowRepayNone = tupleCV(
      simnet.callReadOnlyFn("state-v1", "get-borrow-repay-params", [Cl.principal(wallet2)], deployer).result
    );
    expect(borrowRepayNone.value["user-position"].type).toBe("none");

    // LP and staking SIP-010 reads
    expect(
      simnet.callReadOnlyFn("state-v1", "get-name", [], deployer).result
    ).toBeOk(Cl.stringAscii("gusdc - Granite LP Token"));
    expect(
      simnet.callReadOnlyFn("state-v1", "get-symbol", [], deployer).result
    ).toBeOk(Cl.stringAscii("gusdc-GLP"));
    expect(
      simnet.callReadOnlyFn("state-v1", "get-decimals", [], deployer).result
    ).toBeOk(Cl.uint(6));
    expect(
      simnet.callReadOnlyFn("state-v1", "get-token-uri", [], deployer).result
    ).toBeOk(Cl.none());
    expect(
      asUint(simnet.callReadOnlyFn("state-v1", "get-total-supply", [], deployer).result)
    ).toBe(lpParams().totalShares);
    expect(
      asUint(simnet.callReadOnlyFn("state-v1", "get-balance", [Cl.principal(wallet4)], deployer).result)
    ).toBe(lpTokenBalance(wallet4));

    expect(
      simnet.callReadOnlyFn("staking-v1", "get-name", [], deployer).result
    ).toBeOk(Cl.stringAscii("gusdc - Granite Staked LP Token"));
    expect(
      simnet.callReadOnlyFn("staking-v1", "get-symbol", [], deployer).result
    ).toBeOk(Cl.stringAscii("gusdc-GSLP"));
    expect(
      simnet.callReadOnlyFn("staking-v1", "get-decimals", [], deployer).result
    ).toBeOk(Cl.uint(6));
  });

  // ---------------------------------------------------------------------------
  // GOVERNANCE-AUTHORIZED CALLS
  // ---------------------------------------------------------------------------

  it("state-v1 governance functions reject non-governance callers with u100", () => {
    const calls: Array<[string, any[]]> = [
      [
        "update-collateral-settings",
        [Cl.contractPrincipal(deployer, SBTC), Cl.uint(50_000_000), Cl.uint(65_000_000), Cl.uint(10_000_000), Cl.uint(8)],
      ],
      ["update-asset-cap", [Cl.uint(1)]],
      ["set-allowed-contract", [Cl.contractPrincipal(deployer, "mock-btc")]],
      ["remove-allowed-contract", [Cl.contractPrincipal(deployer, "mock-btc")]],
      ["set-protocol-reserve-percentage", [Cl.uint(1)]],
      ["pause-market", []],
      ["unpause-market", [Cl.uint(0)]],
      ["set-deposit-asset-flag", [Cl.bool(false)]],
      ["set-withdraw-asset-flag", [Cl.bool(false)]],
      ["set-add-collateral-flag", [Cl.bool(true)]],
      ["set-remove-collateral-flag", [Cl.bool(false)]],
      ["set-borrow-flag", [Cl.bool(false)]],
      ["set-repay-flag", [Cl.bool(true)]],
      ["set-liquidation-flag", [Cl.bool(true), Cl.uint(0)]],
      ["set-staking-flag", [Cl.bool(false)]],
      ["set-interest-accrual-flag", [Cl.bool(false)]],
      ["deposit-to-reserve", [Cl.uint(100)]],
      ["withdraw-from-reserve", [Cl.uint(0)]],
      ["update-governance", [Cl.principal(wallet2)]],
      ["remove-collateral", [Cl.contractPrincipal(deployer, SBTC)]],
      ["freeze-upgrades", []],
      ["set-add-collateral-flag", [Cl.bool(false)]],
      ["set-repay-flag", [Cl.bool(false)]],
    ];
    for (const [fn, args] of calls) {
      const res = simnet.callPublicFn("state-v1", fn, args, wallet1);
      expect(res.result, `state-v1.${fn} rejects non-governance`).toBeErr(Cl.uint(100));
    }
  });

  it("pyth-adapter, flash-loan, withdrawal-caps and staking setters reject non-governance", () => {
    const pythCalls: Array<[string, any[]]> = [
      [
        "update-price-feed-id",
        [Cl.contractPrincipal(deployer, MARKET), Cl.uint(45), Cl.uint(500)],
      ],
      ["update-time-delta", [Cl.uint(7200)]],
    ];
    for (const [fn, args] of pythCalls) {
      expect(
        simnet.callPublicFn("pyth-adapter-v1", fn, args, wallet1).result,
        `pyth-adapter-v1.${fn}`
      ).toBeErr(Cl.uint(80000));
    }

    const flashCalls: Array<[string, any[]]> = [
      ["set-allowed-contract", [Cl.contractPrincipal(deployer, "mock-flash-loan-callback")]],
      ["remove-allowed-contract", [Cl.contractPrincipal(deployer, "mock-flash-loan-callback")]],
      ["update-fee", [Cl.uint(10_000)]],
      ["update-allow-any-contract", [Cl.bool(true)]],
    ];
    for (const [fn, args] of flashCalls) {
      expect(
        simnet.callPublicFn("flash-loan-v1", fn, args, wallet1).result,
        `flash-loan-v1.${fn}`
      ).toBeErr(Cl.uint(110001));
    }

    const capCalls: Array<[string, any[]]> = [
      ["set-lp-cap", [Cl.uint(1)]],
      ["set-debt-cap", [Cl.uint(1)]],
      ["set-collateral-cap", [Cl.contractPrincipal(deployer, SBTC), Cl.uint(1)]],
      ["set-refill-time-window", [Cl.uint(1)]],
      ["set-decay-time-window", [Cl.uint(1)]],
    ];
    for (const [fn, args] of capCalls) {
      expect(
        simnet.callPublicFn("withdrawal-caps-v1", fn, args, wallet1).result,
        `withdrawal-caps-v1.${fn}`
      ).toBeErr(Cl.uint(120006));
    }

    expect(
      simnet
        .callPublicFn("staking-v1", "update-withdrawal-finalization-period", [Cl.uint(10)], wallet1)
        .result
    ).toBeErr(Cl.uint(60007));
  });

  describe("full governance-v1 path with native STX", () => {
    const gov = wallet1;
    const guardian = wallet2;

    it("initializes governance, rejects deployer and non-contract calls, proposes and executes collateral settings, caps and native STX transfer-funds", () => {
      // Allow flash-loan callback while deployer is still governance (to fund governance-v1 with a fee).
      allowFlashCallback();
      initialize_governance(gov, guardian, deployer);
      state_set_governance_contract(deployer);

      const govPrincipal = Cl.contractPrincipal(deployer, "governance-v1");
      expect(
        simnet.callReadOnlyFn("state-v1", "get-governance", [], deployer).result
      ).toStrictEqual(govPrincipal);

      // deployer is no longer governance; a member EOA is not the governance contract either.
      expect(
        simnet.callPublicFn("state-v1", "update-asset-cap", [Cl.uint(1)], deployer).result
      ).toBeErr(Cl.uint(100));
      expect(
        simnet.callPublicFn("state-v1", "update-governance", [Cl.principal(wallet2)], deployer).result
      ).toBeErr(Cl.uint(100));
      expect(
        simnet.callPublicFn("state-v1", "update-asset-cap", [Cl.uint(1)], gov).result
      ).toBeErr(Cl.uint(100));
      expect(
        simnet.callPublicFn("withdrawal-caps-v1", "set-lp-cap", [Cl.uint(1)], deployer).result
      ).toBeErr(Cl.uint(120006));
      expect(
        simnet.callPublicFn("pyth-adapter-v1", "update-time-delta", [Cl.uint(7200)], deployer).result
      ).toBeErr(Cl.uint(80000));

      // Update collateral settings via governance-v1 (time-locked).
      const collRes = simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-collateral-settings",
        [
          Cl.contractPrincipal(deployer, SBTC),
          Cl.uint(55_000_000),
          Cl.uint(68_000_000),
          Cl.uint(12_000_000),
          Cl.uint(10),
        ],
        gov
      );
      expect(collRes.result.type).toBe("ok");
      const collId = (collRes.result as any).value.value as string;
      const early = simnet.callPublicFn(
        "governance-v1",
        "execute",
        [Cl.bufferFromHex(collId)],
        gov
      );
      expect(early.result, "time-locked proposal cannot execute early").toBeErr(Cl.uint(40017));
      executeTimeLocked(collRes, gov);
      const collAfter = simnet.callReadOnlyFn(
        "state-v1",
        "get-collateral",
        [Cl.contractPrincipal(deployer, SBTC)],
        deployer
      ).result;
      expect(collAfter.type).toBe("some");
      const ca = collAfter.value.value;
      expect(ca["max-ltv"].value).toBe(55_000_000n);
      expect(ca["liquidation-ltv"].value).toBe(68_000_000n);
      expect(ca["liquidation-premium"].value).toBe(12_000_000n);
      expect(ca.decimals.value).toBe(8n); // derived from the token's get-decimals

      // Fund governance-v1 with native STX via a flash-loan fee.
      deposit(1_000_000_000n, wallet4); // 1,000 STX of market liquidity
      const flash = flashLoan(1_000_000n, wallet3);
      expect(flash.result).toBeOk(Cl.bool(true));
      const governancePrincipal = `${deployer}.governance-v1`;
      expect(stxBalance(governancePrincipal), "flash fee paid in native STX to governance-v1").toBe(100n);
      expect(nativeStx(governancePrincipal)).toBe(100n);

      // Propose and execute transfer-funds of native STX held by governance-v1.
      const transferRes = simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-transfer-funds",
        [Cl.principal(wallet5), Cl.uint(100n), Cl.uint(10)],
        gov
      );
      expect(transferRes.result.type).toBe("ok");
      const transferId = (transferRes.result as any).value.value as string;
      const proposal = simnet.callReadOnlyFn(
        "governance-v1",
        "get-proposal",
        [Cl.bufferFromHex(transferId)],
        deployer
      ).result;
      expect(proposal.type).toBe("some");
      expect(proposal.value.value.executed.type).toBe("true");
      expect(stxBalance(governancePrincipal), "governance-v1 STX spent").toBe(0n);
      expect(stxBalance(wallet5), "recipient received native STX from governance-v1").toBe(
        100_000_000_000_000n + 100n
      );
      const transferEvent = stxEvents(transferRes.events).find(
        (e: any) =>
          e.data.sender === governancePrincipal &&
          e.data.recipient === wallet5 &&
          e.data.amount === "100"
      );
      expect(transferEvent, "as-contract native STX transfer event from governance-v1").toBeTruthy();

      // Caps proposals via governance-v1 (time-locked).
      const lpCapRes = simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-withdrawal-caps-param",
        [
          Cl.uint(30), // ACTION_SET_LP_CAP
          Cl.tuple({ collateral: Cl.none(), factor: Cl.uint(25_000_000) }),
          Cl.uint(10),
        ],
        gov
      );
      expect(lpCapRes.result.type).toBe("ok");
      const lpCapId = (lpCapRes.result as any).value.value as string;
      expect(
        simnet.callPublicFn("governance-v1", "execute", [Cl.bufferFromHex(lpCapId)], gov).result
      ).toBeErr(Cl.uint(40017));
      executeTimeLocked(lpCapRes, gov);
      expect(
        simnet.callReadOnlyFn("withdrawal-caps-v1", "get-lp-cap-factor", [], deployer).result
      ).toStrictEqual(Cl.uint(25_000_000));

      const collCapRes = simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-withdrawal-caps-param",
        [
          Cl.uint(32), // ACTION_SET_COLLATERAL_CAP
          Cl.tuple({ collateral: Cl.some(Cl.contractPrincipal(deployer, SBTC)), factor: Cl.uint(60_000_000) }),
          Cl.uint(10),
        ],
        gov
      );
      expect(collCapRes.result.type).toBe("ok");
      executeTimeLocked(collCapRes, gov);
      expect(
        simnet.callReadOnlyFn(
          "withdrawal-caps-v1",
          "get-collateral-cap-factor",
          [Cl.contractPrincipal(deployer, SBTC)],
          deployer
        ).result
      ).toStrictEqual(Cl.uint(60_000_000));
    });

    it("rejects a market-token collateral proposal and still executes a mock-btc collateral proposal", () => {
      initialize_governance(gov, guardian, deployer);
      state_set_governance_contract(deployer);

      // The market token cannot be registered as collateral: the proposal is rejected before
      // anything is stored.
      const marketRes = simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-collateral-settings",
        [
          Cl.contractPrincipal(deployer, "stx-sip010"),
          Cl.uint(55_000_000),
          Cl.uint(68_000_000),
          Cl.uint(12_000_000),
          Cl.uint(10),
        ],
        gov
      );
      expect(marketRes.result, "market-token collateral proposal rejected").toBeErr(
        Cl.uint(40021)
      );
      const marketCollateral = simnet.callReadOnlyFn(
        "state-v1",
        "get-collateral",
        [Cl.contractPrincipal(deployer, "stx-sip010")],
        deployer
      ).result;
      expect(marketCollateral.type, "no collateral settings stored for the market token").toBe(
        "none"
      );

      // A regular collateral proposal against mock-btc still goes through the full flow.
      const btcRes = simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-collateral-settings",
        [
          Cl.contractPrincipal(deployer, "mock-btc"),
          Cl.uint(55_000_000),
          Cl.uint(68_000_000),
          Cl.uint(12_000_000),
          Cl.uint(10),
        ],
        gov
      );
      expect(btcRes.result.type, "mock-btc collateral proposal created").toBe("ok");
      executeTimeLocked(btcRes, gov);
      const btcAfter = simnet.callReadOnlyFn(
        "state-v1",
        "get-collateral",
        [Cl.contractPrincipal(deployer, "mock-btc")],
        deployer
      ).result;
      expect(btcAfter.type).toBe("some");
      const btc = btcAfter.value.value;
      expect(btc["max-ltv"].value).toBe(55_000_000n);
      expect(btc["liquidation-ltv"].value).toBe(68_000_000n);
      expect(btc["liquidation-premium"].value).toBe(12_000_000n);
    });
  });

  // ---------------------------------------------------------------------------
  // PAUSE / ACTION FLAGS
  // ---------------------------------------------------------------------------

  it("pause-market disables all flags and every operation; unpause restores flags and enforces the liquidation cooldown", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * SIX_DECIMALS, wallet1);
    // wallet2 keeps a healthy, debt-free position so the borrow path can reach the borrow flag.
    mintSbtc(ONE_BTC, wallet2);
    addCollateral(SBTC, ONE_BTC, wallet2);
    advance(5);
    setFixedPrice(SBTC, 20_000n * EIGHT_DECIMALS);
    advance(6);
    const onchainOiBefore = tupleCV(
      simnet.callReadOnlyFn("state-v1", "get-open-interest", [], deployer).result
    );
    const lpOiBefore = tupleUint(onchainOiBefore, "lp-open-interest");

    const pause = simnet.callPublicFn("state-v1", "pause-market", [], deployer);
    expect(pause.result).toBeOk(Cl.bool(true));
    const lastAccruedAfterPause = tupleUint(
      tupleCV(simnet.callReadOnlyFn("state-v1", "get-accrue-interest-params", [], deployer).result),
      "last-accrued-block-time"
    );
    expect(simnet.callReadOnlyFn("state-v1", "is-deposit-asset-enabled", [], deployer).result).toStrictEqual(Cl.bool(false));
    expect(simnet.callReadOnlyFn("state-v1", "is-withdraw-asset-enabled", [], deployer).result).toStrictEqual(Cl.bool(false));
    expect(simnet.callReadOnlyFn("state-v1", "is-add-collateral-enabled", [], deployer).result).toStrictEqual(Cl.bool(false));
    expect(simnet.callReadOnlyFn("state-v1", "is-remove-collateral-enabled", [], deployer).result).toStrictEqual(Cl.bool(false));
    expect(simnet.callReadOnlyFn("state-v1", "is-borrow-enabled", [], deployer).result).toStrictEqual(Cl.bool(false));
    expect(simnet.callReadOnlyFn("state-v1", "is-repay-enabled", [], deployer).result).toStrictEqual(Cl.bool(false));
    expect(simnet.callReadOnlyFn("state-v1", "is-liquidation-enabled", [], deployer).result).toStrictEqual(Cl.bool(false));
    expect(simnet.callReadOnlyFn("state-v1", "is-interest-accrual-enabled", [], deployer).result).toStrictEqual(Cl.bool(false));

    expect(tryDeposit(1000n, wallet2).result, "paused deposit").toBeErr(Cl.uint(102));
    expect(tryWithdraw(1000n, wallet4).result, "paused withdraw").toBeErr(Cl.uint(102));
    expect(tryAddCollateral(SBTC, 1n, wallet1).result, "paused add-collateral").toBeErr(Cl.uint(102));
    expect(tryRemoveCollateral(SBTC, 1n, wallet1).result, "paused remove-collateral").toBeErr(Cl.uint(102));
    expect(tryBorrow(1n, wallet2).result, "paused borrow").toBeErr(Cl.uint(102));
    expect(tryRepay(1n, wallet1).result, "paused repay").toBeErr(Cl.uint(102));
    expect(
      tryLiquidate(SBTC, wallet1, 1_000n * SIX_DECIMALS, 0n, wallet5).result,
      "paused liquidation"
    ).toBeErr(Cl.uint(102));

    // Accrual is disabled: extended time does not move the preview.
    advance(10);
    const previewWhilePaused = tupleCV(
      simnet.callReadOnlyFn("utility", "get-market-state", [], deployer).result
    );
    expect(tupleUint(previewWhilePaused, "lp-open-interest")).toBe(lpOiBefore);
    expect(tupleUint(previewWhilePaused, "last-accrued-block-time")).toBe(lastAccruedAfterPause);

    // Unpause with a cooldown: ops restored, liquidation gated by blocks.
    const cooldown = 5n;
    const unpause = simnet.callPublicFn("state-v1", "unpause-market", [Cl.uint(cooldown)], deployer);
    expect(unpause.result).toBeOk(Cl.bool(true));
    expect(simnet.callReadOnlyFn("state-v1", "is-deposit-asset-enabled", [], deployer).result).toStrictEqual(Cl.bool(true));
    expect(simnet.callReadOnlyFn("state-v1", "is-withdraw-asset-enabled", [], deployer).result).toStrictEqual(Cl.bool(true));
    expect(simnet.callReadOnlyFn("state-v1", "is-add-collateral-enabled", [], deployer).result).toStrictEqual(Cl.bool(true));
    expect(simnet.callReadOnlyFn("state-v1", "is-remove-collateral-enabled", [], deployer).result).toStrictEqual(Cl.bool(true));
    expect(simnet.callReadOnlyFn("state-v1", "is-borrow-enabled", [], deployer).result).toStrictEqual(Cl.bool(true));
    expect(simnet.callReadOnlyFn("state-v1", "is-repay-enabled", [], deployer).result).toStrictEqual(Cl.bool(true));
    expect(simnet.callReadOnlyFn("state-v1", "is-interest-accrual-enabled", [], deployer).result).toStrictEqual(Cl.bool(true));
    expect(simnet.callReadOnlyFn("state-v1", "is-liquidation-enabled", [], deployer).result).toStrictEqual(Cl.bool(false));

    const heightAtUnpause = blockHeight();
    // Liquidation still blocked inside the cooldown.
    const cooldownLiq = tryLiquidate(SBTC, wallet1, 1_000n * SIX_DECIMALS, 0n, wallet5);
    expect(cooldownLiq.result, "liquidation blocked during cooldown").toBeErr(Cl.uint(102));
    const remaining = Number(cooldown) - (blockHeight() - heightAtUnpause);
    if (remaining > 1) advance(remaining - 1);
    expect(simnet.callReadOnlyFn("state-v1", "is-liquidation-enabled", [], deployer).result).toStrictEqual(Cl.bool(false));
    advance(1);
    expect(simnet.callReadOnlyFn("state-v1", "is-liquidation-enabled", [], deployer).result).toStrictEqual(Cl.bool(true));

    // Restored operations and liquidation after cooldown.
    expect(tryDeposit(10_000n, wallet2).result, "deposit restored").toBeOk(Cl.bool(true));
    const liquidated = tryLiquidate(SBTC, wallet1, 1_000n * SIX_DECIMALS, 0n, wallet5);
    expect(liquidated.result, "liquidation after cooldown").toBeOk(Cl.bool(true));
  });

  it("individual flags gate their operation and enforce preconditions and set-liquidation-flag cooldown", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(ONE_BTC, wallet1);
    addCollateral(SBTC, ONE_BTC, wallet1);
    borrow(100_000n * SIX_DECIMALS, wallet1);
    // ensure wallet4 has LP shares for staking flag test
    initStaking();

    // Preconditions when liquidation is enabled.
    expect(
      simnet.callPublicFn("state-v1", "set-add-collateral-flag", [Cl.bool(false)], deployer).result,
      "disabling add-collateral requires liquidation off"
    ).toBeErr(Cl.uint(114));
    expect(
      simnet.callPublicFn("state-v1", "set-repay-flag", [Cl.bool(false)], deployer).result,
      "disabling repay requires liquidation off"
    ).toBeErr(Cl.uint(114));
    expect(
      simnet.callReadOnlyFn("state-v1", "is-add-collateral-enabled", [], deployer).result
    ).toStrictEqual(Cl.bool(true));
    expect(
      simnet.callReadOnlyFn("state-v1", "is-repay-enabled", [], deployer).result
    ).toStrictEqual(Cl.bool(true));

    // Disable liquidation, then exercise add-collateral flag.
    expect(
      simnet.callPublicFn("state-v1", "set-liquidation-flag", [Cl.bool(false), Cl.uint(0)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(
      simnet.callReadOnlyFn("state-v1", "is-liquidation-enabled", [], deployer).result
    ).toStrictEqual(Cl.bool(false));

    expect(
      simnet.callPublicFn("state-v1", "set-add-collateral-flag", [Cl.bool(false)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(tryAddCollateral(SBTC, 1n, wallet1).result, "add-collateral flag off").toBeErr(Cl.uint(102));
    expect(
      simnet.callPublicFn("state-v1", "set-add-collateral-flag", [Cl.bool(true)], deployer).result
    ).toBeOk(Cl.bool(true));

    // Disable repay, verify op fails u102, and liquidation cannot unpause (u112).
    expect(
      simnet.callPublicFn("state-v1", "set-repay-flag", [Cl.bool(false)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(tryRepay(1n, wallet1).result, "repay flag off").toBeErr(Cl.uint(102));
    expect(
      simnet.callPublicFn("state-v1", "set-liquidation-flag", [Cl.bool(true), Cl.uint(0)], deployer).result,
      "liquidation unpause requires repay enabled"
    ).toBeErr(Cl.uint(112));
    expect(
      simnet.callPublicFn("state-v1", "set-repay-flag", [Cl.bool(true)], deployer).result
    ).toBeOk(Cl.bool(true));

    // add-collateral off also blocks liquidation unpause (u112).
    expect(
      simnet.callPublicFn("state-v1", "set-add-collateral-flag", [Cl.bool(false)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(
      simnet.callPublicFn("state-v1", "set-liquidation-flag", [Cl.bool(true), Cl.uint(0)], deployer).result,
      "liquidation unpause requires add-collateral enabled"
    ).toBeErr(Cl.uint(112));
    expect(
      simnet.callPublicFn("state-v1", "set-add-collateral-flag", [Cl.bool(true)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(
      simnet.callPublicFn("state-v1", "set-liquidation-flag", [Cl.bool(true), Cl.uint(0)], deployer).result
    ).toBeOk(Cl.bool(true));

    // Individual operation flags.
    expect(
      simnet.callPublicFn("state-v1", "set-deposit-asset-flag", [Cl.bool(false)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(tryDeposit(1000n, wallet2).result, "deposit flag off").toBeErr(Cl.uint(102));
    expect(
      simnet.callPublicFn("state-v1", "set-deposit-asset-flag", [Cl.bool(true)], deployer).result
    ).toBeOk(Cl.bool(true));

    expect(
      simnet.callPublicFn("state-v1", "set-withdraw-asset-flag", [Cl.bool(false)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(tryWithdraw(1000n, wallet4).result, "withdraw flag off").toBeErr(Cl.uint(102));
    expect(
      simnet.callPublicFn("state-v1", "set-withdraw-asset-flag", [Cl.bool(true)], deployer).result
    ).toBeOk(Cl.bool(true));

    expect(
      simnet.callPublicFn("state-v1", "set-borrow-flag", [Cl.bool(false)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(tryBorrow(1n, wallet1).result, "borrow flag off").toBeErr(Cl.uint(102));
    expect(
      simnet.callPublicFn("state-v1", "set-borrow-flag", [Cl.bool(true)], deployer).result
    ).toBeOk(Cl.bool(true));

    expect(
      simnet.callPublicFn("state-v1", "set-remove-collateral-flag", [Cl.bool(false)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(tryRemoveCollateral(SBTC, 1n, wallet1).result, "remove-collateral flag off").toBeErr(Cl.uint(102));
    expect(
      simnet.callPublicFn("state-v1", "set-remove-collateral-flag", [Cl.bool(true)], deployer).result
    ).toBeOk(Cl.bool(true));

    // Staking flag gates staking-v1.stake (u60009).
    expect(
      simnet.callPublicFn("state-v1", "set-staking-flag", [Cl.bool(false)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(
      simnet.callPublicFn("staking-v1", "stake", [Cl.uint(1000n)], wallet4).result,
      "staking flag off"
    ).toBeErr(Cl.uint(60009));
    expect(
      simnet.callPublicFn("state-v1", "set-staking-flag", [Cl.bool(true)], deployer).result
    ).toBeOk(Cl.bool(true));

    // Interest accrual flag off freezes preview accrual.
    const oiBefore = tupleUint(
      tupleCV(simnet.callReadOnlyFn("state-v1", "get-open-interest", [], deployer).result),
      "lp-open-interest"
    );
    expect(
      simnet.callPublicFn("state-v1", "set-interest-accrual-flag", [Cl.bool(false)], deployer).result
    ).toBeOk(Cl.bool(true));
    advance(10);
    const previewDisabled = tupleCV(
      simnet.callReadOnlyFn("utility", "get-market-state", [], deployer).result
    );
    expect(tupleUint(previewDisabled, "lp-open-interest")).toBe(oiBefore);
    expect(
      simnet.callPublicFn("state-v1", "set-interest-accrual-flag", [Cl.bool(true)], deployer).result
    ).toBeOk(Cl.bool(true));

    // set-liquidation-flag cooldown enforcement.
    const h0 = blockHeight();
    expect(
      simnet.callPublicFn("state-v1", "set-liquidation-flag", [Cl.bool(true), Cl.uint(5)], deployer).result
    ).toBeOk(Cl.bool(true));
    expect(
      simnet.callReadOnlyFn("state-v1", "is-liquidation-enabled", [], deployer).result,
      "cooldown applied even when status is true"
    ).toStrictEqual(Cl.bool(false));
    advance(4);
    expect(
      simnet.callReadOnlyFn("state-v1", "is-liquidation-enabled", [], deployer).result
    ).toStrictEqual(Cl.bool(false));
    advance(1);
    expect(
      simnet.callReadOnlyFn("state-v1", "is-liquidation-enabled", [], deployer).result
    ).toStrictEqual(Cl.bool(true));
    expect(blockHeight() - h0).toBeGreaterThanOrEqual(5);
  });

  // ---------------------------------------------------------------------------
  // ERROR PATHS
  // ---------------------------------------------------------------------------

  it("collateral settings reject invalid parameters with u104", () => {
    expect(
      trySetCollateralSettings(SBTC, 60_000_000, 50_000_000, 10_000_000, 8).result,
      "max-ltv > liquidation-ltv"
    ).toBeErr(Cl.uint(104));
    expect(
      trySetCollateralSettings(SBTC, 50_000_000, 50_000_000, 10_000_000, 8).result,
      "max-ltv == liquidation-ltv"
    ).toBeErr(Cl.uint(104));
    expect(
      trySetCollateralSettings(SBTC, 50_000_000, 65_000_000, 100_000_000, 8).result,
      "premium == scaling factor"
    ).toBeErr(Cl.uint(104));
    expect(
      trySetCollateralSettings(SBTC, 50_000_000, 65_000_000, 110_000_000, 8).result,
      "premium > scaling factor"
    ).toBeErr(Cl.uint(104));
    // inverted discount = floor(1e16 / 1.1e8) = 90,909,090; liquidation-ltv must be strictly below it
    expect(
      trySetCollateralSettings(SBTC, 50_000_000, 95_000_000, 10_000_000, 8).result,
      "liquidation-ltv above inverted discount"
    ).toBeErr(Cl.uint(104));
    expect(
      trySetCollateralSettings(SBTC, 50_000_000, 90_909_090, 10_000_000, 8).result,
      "liquidation-ltv equal to inverted discount"
    ).toBeErr(Cl.uint(104));
    expect(
      trySetCollateralSettings(SBTC, 50_000_000, 90_909_089, 10_000_000, 8).result,
      "boundary just below inverted discount is valid"
    ).toBeOk(Cl.bool(true));
  });

  it("governance unknown-proposal and invalid-action errors", () => {
    initialize_governance(wallet1, wallet2, deployer); // meta + governance initialized; wallet1 member
    const unknownId = Cl.buffer(new Uint8Array(32).fill(0xab));

    for (const fn of ["approve", "deny", "close", "execute"]) {
      expect(
        simnet.callPublicFn("governance-v1", fn, [unknownId], wallet1).result,
        `governance-v1.${fn} unknown proposal`
      ).toBeErr(Cl.uint(40002));
    }
    for (const fn of ["approve", "deny", "close"]) {
      expect(
        simnet.callPublicFn("meta-governance-v1", fn, [unknownId], wallet1).result,
        `meta-governance-v1.${fn} unknown proposal`
      ).toBeErr(Cl.uint(50002));
    }

    expect(
      simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-set-market-feature",
        [Cl.uint(9), Cl.bool(false), Cl.uint(10), Cl.uint(0)],
        wallet1
      ).result,
      "set-market-feature action 9 invalid"
    ).toBeErr(Cl.uint(40000));
    expect(
      simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-set-market-feature",
        [Cl.uint(24), Cl.bool(false), Cl.uint(10), Cl.uint(0)],
        wallet1
      ).result,
      "set-market-feature action 24 invalid"
    ).toBeErr(Cl.uint(40000));
    expect(
      simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-set-market-state",
        [Cl.uint(11), Cl.uint(10), Cl.uint(0)],
        wallet1
      ).result,
      "set-market-state action 11 invalid"
    ).toBeErr(Cl.uint(40000));
    expect(
      simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-for-reserve-balance",
        [Cl.uint(11), Cl.uint(100), Cl.uint(10)],
        wallet1
      ).result,
      "reserve action 11 invalid"
    ).toBeErr(Cl.uint(40000));
    expect(
      simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-allowed-contract",
        [Cl.uint(1), Cl.contractPrincipal(deployer, "mock-btc"), Cl.uint(10)],
        wallet1
      ).result,
      "allowed-contract action 1 invalid"
    ).toBeErr(Cl.uint(40000));
    expect(
      simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-guardians",
        [Cl.uint(2), Cl.principal(wallet3), Cl.uint(10)],
        wallet1
      ).result,
      "guardian action 2 invalid"
    ).toBeErr(Cl.uint(40000));
    expect(
      simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-guardians",
        [Cl.uint(17), Cl.principal(wallet3), Cl.uint(10)],
        wallet1
      ).result,
      "removing a non-guardian is ERR-NOT-GUARDIAN"
    ).toBeErr(Cl.uint(40001));
    expect(
      simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-withdrawal-caps-param",
        [Cl.uint(29), Cl.tuple({ collateral: Cl.none(), factor: Cl.uint(1) }), Cl.uint(10)],
        wallet1
      ).result,
      "withdrawal-caps action 29 invalid"
    ).toBeErr(Cl.uint(40000));
    expect(
      simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-withdrawal-caps-param",
        [Cl.uint(32), Cl.tuple({ collateral: Cl.none(), factor: Cl.uint(1) }), Cl.uint(10)],
        wallet1
      ).result,
      "collateral-cap action requires some(collateral)"
    ).toBeErr(Cl.uint(40000));
    expect(
      simnet.callPublicFn(
        "governance-v1",
        "initiate-proposal-to-update-flash-loan-contract",
        [Cl.uint(30), Cl.contractPrincipal(deployer, "mock-flash-loan-callback"), Cl.uint(10)],
        wallet1
      ).result,
      "flash-loan-contract action 30 invalid"
    ).toBeErr(Cl.uint(40000));

    // meta-governance action validation
    expect(
      simnet.callPublicFn(
        "meta-governance-v1",
        "initiate-proposal-to-update-governance-multisig",
        [Cl.uint(5), Cl.principal(wallet3), Cl.uint(10)],
        wallet1
      ).result,
      "meta action 5 invalid"
    ).toBeErr(Cl.uint(50003));
    expect(
      simnet.callPublicFn(
        "meta-governance-v1",
        "initiate-proposal-to-update-governance-multisig",
        [Cl.uint(0), Cl.principal(wallet3), Cl.uint(10)],
        wallet3
      ).result,
      "non-member cannot propose"
    ).toBeErr(Cl.uint(50000));
  });

  it("pyth-adapter price validation rejects unsupported asset, missing feed, stale price, low confidence, invalid price and invalid exponent", () => {
    const pricesFor = (tokens: any[], update?: Uint8Array) => {
      const verified = simnet.callPublicFn(
        "pyth-adapter-v1",
        "verify-update",
        [Cl.buffer(update ?? build_price_update())],
        deployer
      ).result;
      if (verified.type !== "ok") return verified;
      return simnet.callPublicFn(
        "pyth-adapter-v1",
        "prices-for",
        [(verified as any).value, Cl.list(tokens)],
        deployer
      ).result;
    };
    const MARKET_TOKEN = Cl.contractPrincipal(deployer, MARKET);

    expect(pricesFor([MARKET_TOKEN]), "normal price").toBeOk(
      Cl.list([Cl.uint(converted_price(MARKET))])
    );

    // unsupported asset (mock-eth is not bound)
    expect(pricesFor([Cl.contractPrincipal(deployer, ETH)]), "unsupported asset").toBeErr(
      Cl.uint(80001)
    );

    // missing feed: bound token absent from the signed update
    const nowMicros = getSimnetBlockTime() * 1_000_000n;
    const btcOnly = buildEvmUpdate(
      buildLazerPayload({
        timestamp: nowMicros,
        channel: 1,
        feeds: [
          {
            id: 1,
            props: [
              [PROP.Price, 6_000_000_000_000n],
              [PROP.Exponent, -8n],
              [PROP.PublisherCount, 1n],
            ],
          },
        ],
      })
    );
    expect(pricesFor([MARKET_TOKEN], btcOnly), "missing feed").toBeErr(Cl.uint(80008));

    // stale price (beyond the 7200s time delta)
    set_raw_feed(MARKET, MARKET_PRICE, -8);
    expect(pricesFor([MARKET_TOKEN], build_price_update(-8000n)), "stale price").toBeErr(
      Cl.uint(80002)
    );

    // low confidence (max ratio 500 = 5% for STX; price 25_000_000 -> bound 1_250_000)
    set_raw_feed(MARKET, MARKET_PRICE, -8, 1_000_000_000n);
    expect(pricesFor([MARKET_TOKEN]), "low confidence").toBeErr(Cl.uint(80004));

    // invalid price
    set_raw_feed(MARKET, -100n, -8);
    expect(pricesFor([MARKET_TOKEN]), "negative price").toBeErr(Cl.uint(80005));

    // invalid exponent (outside [-18, 11])
    set_raw_feed(MARKET, MARKET_PRICE, 30);
    expect(pricesFor([MARKET_TOKEN]), "high exponent").toBeErr(Cl.uint(80006));
    set_raw_feed(MARKET, MARKET_PRICE, -30);
    expect(pricesFor([MARKET_TOKEN]), "low exponent").toBeErr(Cl.uint(80006));

    // Confirm the bound feed is usable again with a valid raw feed.
    set_raw_feed(MARKET, MARKET_PRICE, -8);
    expect(pricesFor([MARKET_TOKEN])).toBeOk(Cl.list([Cl.uint(MARKET_PRICE)]));
  });
});
