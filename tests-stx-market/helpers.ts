import { expect } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  build_price_update,
  converted_price,
  get_token_feed_id,
  get_token_min_confidence_ratio,
  init_pyth,
  set_pyth_time_delta,
  set_price_without_scaling,
} from "../tests/pyth.ts";
import {
  initialize_ir,
  initialize_staking_reward,
  mint_token,
  set_allowed_contracts,
  set_asset_cap,
  update_supported_collateral,
} from "../tests/utils.ts";

export const MARKET = "stx-sip010";
export const SBTC = "mock-btc";
export const ETH = "mock-eth";

export const SIX_DECIMALS = 1_000_000n;
export const EIGHT_DECIMALS = 100_000_000n;
export const HUNDRED_MILLION = 100_000_000n;

export const accounts = simnet.getAccounts();
export const deployer = accounts.get("deployer")!;
export const wallet1 = accounts.get("wallet_1")!;
export const wallet2 = accounts.get("wallet_2")!;
export const wallet3 = accounts.get("wallet_3")!;
export const wallet4 = accounts.get("wallet_4")!;
export const wallet5 = accounts.get("wallet_5")!;
export const wallet6 = accounts.get("wallet_6")!;
export const wallet7 = accounts.get("wallet_7")!;
export const wallet8 = accounts.get("wallet_8")!;

export const STATE = `${deployer}.state-v1`;

export const WIDE_CAP = 10_000_000_000_000n;

/** Strict decoder for an `(ok uint)` response; a contract err throws instead of decoding as data. */
const okUintValue = (result: any, label: string): bigint => {
  if (result && (result.type === "ok" || result.type === "ResponseOk")) {
    const inner = result.value;
    if (inner && inner.type === "uint") return inner.value as bigint;
    throw new Error(`${label} returned a non-uint ok: ${JSON.stringify(result)}`);
  }
  throw new Error(`${label} failed: ${JSON.stringify(result)}`);
};

/** Strict decoder for a read-only that returns a plain uint (no ok wrapper). */
const plainUintValue = (result: any, label: string): bigint => {
  if (result && result.type === "uint") return result.value as bigint;
  if (result && (result.type === "ok" || result.type === "ResponseOk")) {
    const inner = result.value;
    if (inner && inner.type === "uint") return inner.value as bigint;
  }
  throw new Error(`${label} did not return a uint: ${JSON.stringify(result)}`);
};

export const stxBalance = (who: string): bigint =>
  okUintValue(
    simnet.callReadOnlyFn(MARKET, "get-balance", [Cl.principal(who)], deployer).result,
    `${MARKET}.get-balance(${who})`
  );

export const tokenBalance = (token: string, who: string): bigint =>
  okUintValue(
    simnet.callReadOnlyFn(token, "get-balance", [Cl.principal(who)], deployer).result,
    `${token}.get-balance(${who})`
  );

export const supplyOf = (token: string): bigint =>
  okUintValue(
    simnet.callReadOnlyFn(token, "get-total-supply", [], deployer).result,
    `${token}.get-total-supply`
  );

export const readOkUint = (contract: string, fn: string, args: any[] = []): bigint =>
  plainUintValue(
    simnet.callReadOnlyFn(contract, fn, args, deployer).result,
    `${contract}.${fn}`
  );

/** Registers the token's Lazer feed and pins its 8-decimal fixed-point price. */
export const setFixedPrice = (token: string, fixedPrice: bigint): void => {
  const feed = simnet.callPublicFn(
    "pyth-adapter-v1",
    "update-price-feed-id",
    [
      Cl.contractPrincipal(deployer, token),
      Cl.uint(get_token_feed_id(token)),
      Cl.uint(get_token_min_confidence_ratio(token)),
    ],
    deployer
  );
  expect(feed.result, `register feed for ${token}`).toBeOk(Cl.bool(true));
  set_price_without_scaling(token, fixedPrice, deployer);
};

export type MarketSetupOptions = {
  marketPrice?: bigint;
  sbtcPrice?: bigint;
  sbtcSettings?: { maxLtv: number; liquidationLtv: number; premium: number; decimals: number };
  assetCap?: bigint;
  protocolReservePercentage?: bigint;
};

export const MARKET_PRICE = 25_000_000n; // $0.25 per STX, 8-decimal fixed point
export const SBTC_PRICE = 60_000n * EIGHT_DECIMALS; // $60,000 per BTC

export const baseSetup = (opts: MarketSetupOptions = {}): void => {
  init_pyth(deployer);
  set_pyth_time_delta(7200, deployer);
  set_allowed_contracts(deployer);
  set_asset_cap(deployer, opts.assetCap ?? WIDE_CAP);
  initialize_ir(deployer);
  initialize_staking_reward(deployer);
  const sbtc = opts.sbtcSettings ?? {
    maxLtv: 50_000_000,
    liquidationLtv: 65_000_000,
    premium: 10_000_000,
    decimals: 8,
  };
  update_supported_collateral(
    SBTC,
    sbtc.maxLtv,
    sbtc.liquidationLtv,
    sbtc.premium,
    sbtc.decimals,
    deployer
  );
  setFixedPrice(MARKET, opts.marketPrice ?? MARKET_PRICE);
  setFixedPrice(SBTC, opts.sbtcPrice ?? SBTC_PRICE);
  if (opts.protocolReservePercentage !== undefined) {
    const res = simnet.callPublicFn(
      "state-v1",
      "set-protocol-reserve-percentage",
      [Cl.uint(opts.protocolReservePercentage)],
      deployer
    );
    expect(res.result, "set protocol reserve percentage").toBeOk(Cl.bool(true));
  }
  const init = simnet.callPublicFn("liquidity-provider-v1", "initialize", [], deployer);
  expect(init.result, "liquidity-provider-v1.initialize").toBeOk(Cl.bool(true));
};

/** baseSetup without registering the market token's Lazer feed. */
export const baseSetupWithoutMarketFeed = (): void => {
  init_pyth(deployer);
  set_pyth_time_delta(7200, deployer);
  set_allowed_contracts(deployer);
  set_asset_cap(deployer, WIDE_CAP);
  initialize_ir(deployer);
  initialize_staking_reward(deployer);
  update_supported_collateral(SBTC, 50_000_000, 65_000_000, 10_000_000, 8, deployer);
  setFixedPrice(SBTC, SBTC_PRICE);
  const init = simnet.callPublicFn("liquidity-provider-v1", "initialize", [], deployer);
  expect(init.result, "liquidity-provider-v1.initialize").toBeOk(Cl.bool(true));
};

export const deposit = (amount: bigint, user: string): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn(
    "liquidity-provider-v1",
    "deposit",
    [Cl.uint(amount), Cl.principal(user)],
    user
  );
  expect(res.result, `deposit ${amount} by ${user}`).toBeOk(Cl.bool(true));
  return res;
};

export const withdraw = (amount: bigint, user: string): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn(
    "liquidity-provider-v1",
    "withdraw",
    [Cl.uint(amount), Cl.principal(user)],
    user
  );
  expect(res.result, `withdraw ${amount} by ${user}`).toBeOk(Cl.bool(true));
  return res;
};

export const redeem = (shares: bigint, user: string): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn(
    "liquidity-provider-v1",
    "redeem",
    [Cl.uint(shares), Cl.principal(user)],
    user
  );
  expect(res.result, `redeem ${shares} shares by ${user}`).toBeOk(Cl.bool(true));
  return res;
};

export const tryDeposit = (amount: bigint, user: string) =>
  simnet.callPublicFn(
    "liquidity-provider-v1",
    "deposit",
    [Cl.uint(amount), Cl.principal(user)],
    user
  );

export const tryWithdraw = (amount: bigint, user: string) =>
  simnet.callPublicFn(
    "liquidity-provider-v1",
    "withdraw",
    [Cl.uint(amount), Cl.principal(user)],
    user
  );

export const mintSbtc = (amount: bigint, user: string): void => {
  mint_token(SBTC, Number(amount), user);
};

export const addCollateral = (
  token: string,
  amount: bigint,
  user: string,
  maybeUser?: string
): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn(
    "borrower-v1",
    "add-collateral",
    [
      Cl.contractPrincipal(deployer, token),
      Cl.uint(amount),
      maybeUser ? Cl.some(Cl.principal(maybeUser)) : Cl.none(),
    ],
    user
  );
  expect(res.result, `add-collateral ${token} ${amount} by ${user}`).toBeOk(Cl.bool(true));
  return res;
};

export const tryAddCollateral = (
  token: string,
  amount: bigint,
  user: string,
  maybeUser?: string
) =>
  simnet.callPublicFn(
    "borrower-v1",
    "add-collateral",
    [
      Cl.contractPrincipal(deployer, token),
      Cl.uint(amount),
      maybeUser ? Cl.some(Cl.principal(maybeUser)) : Cl.none(),
    ],
    user
  );

export const removeCollateral = (
  token: string,
  amount: bigint,
  user: string,
  maybeUser?: string
): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn(
    "borrower-v1",
    "remove-collateral",
    [
      Cl.buffer(build_price_update()),
      Cl.contractPrincipal(deployer, token),
      Cl.uint(amount),
      maybeUser ? Cl.some(Cl.principal(maybeUser)) : Cl.none(),
    ],
    user
  );
  expect(res.result, `remove-collateral ${token} ${amount} by ${user}`).toBeOk(Cl.bool(true));
  return res;
};

export const tryRemoveCollateral = (
  token: string,
  amount: bigint,
  user: string,
  maybeUser?: string
) =>
  simnet.callPublicFn(
    "borrower-v1",
    "remove-collateral",
    [
      Cl.buffer(build_price_update()),
      Cl.contractPrincipal(deployer, token),
      Cl.uint(amount),
      maybeUser ? Cl.some(Cl.principal(maybeUser)) : Cl.none(),
    ],
    user
  );

export const borrow = (amount: bigint, user: string): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn(
    "borrower-v1",
    "borrow",
    [Cl.buffer(build_price_update()), Cl.uint(amount), Cl.none()],
    user
  );
  expect(res.result, `borrow ${amount} by ${user}`).toBeOk(Cl.bool(true));
  return res;
};

export const tryBorrow = (amount: bigint, user: string) =>
  simnet.callPublicFn(
    "borrower-v1",
    "borrow",
    [Cl.buffer(build_price_update()), Cl.uint(amount), Cl.none()],
    user
  );

export const repay = (
  amount: bigint,
  user: string,
  onBehalfOf?: string
): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn(
    "borrower-v1",
    "repay",
    [Cl.uint(amount), onBehalfOf ? Cl.some(Cl.principal(onBehalfOf)) : Cl.none()],
    user
  );
  expect(res.result, `repay ${amount} by ${user}`).toBeOk(Cl.bool(true));
  return res;
};

export const tryRepay = (amount: bigint, user: string, onBehalfOf?: string) =>
  simnet.callPublicFn(
    "borrower-v1",
    "repay",
    [Cl.uint(amount), onBehalfOf ? Cl.some(Cl.principal(onBehalfOf)) : Cl.none()],
    user
  );

export const positionOf = (user: string): any => {
  const res = simnet.callReadOnlyFn(
    "state-v1",
    "get-user-position",
    [Cl.principal(user)],
    deployer
  );
  const result = res.result as any;
  if (result.type === "none") return null;
  if (result.type === "some") return result.value.value;
  throw new Error(`state-v1.get-user-position(${user}) failed: ${JSON.stringify(result)}`);
};

export const userCollateralOf = (user: string, token = SBTC): bigint | null => {
  const res = simnet.callReadOnlyFn(
    "state-v1",
    "get-user-collateral",
    [Cl.principal(user), Cl.contractPrincipal(deployer, token)],
    deployer
  );
  const result = res.result as any;
  if (result.type === "none") return null;
  if (result.type === "some") return result.value.value.amount.value as bigint;
  throw new Error(`state-v1.get-user-collateral(${user}, ${token}) failed: ${JSON.stringify(result)}`);
};

export const lpParams = (): { totalAssets: bigint; totalShares: bigint } => {
  const res = simnet.callReadOnlyFn("state-v1", "get-lp-params", [], deployer);
  const result = res.result as any;
  if (result.type !== "tuple") throw new Error(`state-v1.get-lp-params failed: ${JSON.stringify(result)}`);
  const v = result.value;
  return {
    totalAssets: v["total-assets"].value as bigint,
    totalShares: v["total-shares"].value as bigint,
  };
};

export const debtParams = (): { openInterest: bigint; totalDebtShares: bigint } => {
  const res = simnet.callReadOnlyFn("state-v1", "get-debt-params", [], deployer);
  const result = res.result as any;
  if (result.type !== "tuple") throw new Error(`state-v1.get-debt-params failed: ${JSON.stringify(result)}`);
  const v = result.value;
  return {
    openInterest: v["open-interest"].value as bigint,
    totalDebtShares: v["total-debt-shares"].value as bigint,
  };
};

export const freeLiquidity = (): bigint =>
  readOkUint("state-v1", "free-liquidity");

export const borrowableBalance = (): bigint =>
  readOkUint("state-v1", "get-borrowable-balance");

export const reserveBalance = (): bigint =>
  readOkUint("state-v1", "get-reserve-balance");

export const trySetCollateralSettings = (
  token: string,
  maxLtv: number,
  liquidationLtv: number,
  premium: number,
  decimals: number,
  caller = deployer
) =>
  simnet.callPublicFn(
    "state-v1",
    "update-collateral-settings",
    [
      Cl.contractPrincipal(deployer, token),
      Cl.uint(maxLtv),
      Cl.uint(liquidationLtv),
      Cl.uint(premium),
      Cl.uint(decimals),
    ],
    caller
  );

export const setCollateralSettings = (
  token: string,
  maxLtv: number,
  liquidationLtv: number,
  premium: number,
  decimals: number
): void => {
  const res = trySetCollateralSettings(token, maxLtv, liquidationLtv, premium, decimals);
  expect(res.result, `update-collateral-settings for ${token}`).toBeOk(Cl.bool(true));
};

export const advance = (blocks: number): void => {
  simnet.mineEmptyBlocks(blocks);
};

/** Contract-derived health for a user whose collateral prices are in the price registry. */
export const healthOf = (user: string): any => {
  const pos = positionOf(user);
  const tokens: string[] = ((pos?.collaterals?.value ?? []) as any[]).map((c: any) =>
    c.value.split(".").pop()
  );
  const marketPrice = converted_price(MARKET);
  const prices = tokens.map((t: string) => converted_price(t));
  const res = simnet.callReadOnlyFn(
    "liquidator-v1",
    "account-health",
    [
      Cl.principal(user),
      Cl.uint(marketPrice),
      Cl.list(prices.map((p: bigint) => Cl.uint(p))),
    ],
    deployer
  );
  return res.result;
};

export const healthValue = (user: string): bigint => {
  const res = healthOf(user);
  expect(res.type, "account-health ok").toBe("ok");
  return res.value.value["position-health"].value as bigint;
};

export const liquidationData = (
  user: string,
  collateralToken: string,
  liquidatorRepayAmount: bigint
): any => {
  const pos = positionOf(user);
  const tokens: string[] = ((pos?.collaterals?.value ?? []) as any[]).map((c: any) =>
    c.value.split(".").pop()
  );
  const prices = tokens.map((t: string) => converted_price(t));
  const res = simnet.callReadOnlyFn(
    "liquidator-v1",
    "get-liquidation-data",
    [
      Cl.principal(user),
      Cl.contractPrincipal(deployer, collateralToken),
      Cl.uint(liquidatorRepayAmount),
      Cl.uint(converted_price(MARKET)),
      Cl.list(prices.map((p: bigint) => Cl.uint(p))),
    ],
    deployer
  );
  return res.result;
};

export const tryLiquidate = (
  collateralToken: string,
  user: string,
  repayAmount: bigint,
  minCollateralExpected: bigint,
  liquidator: string
) =>
  simnet.callPublicFn(
    "liquidator-v1",
    "liquidate-collateral",
    [
      Cl.buffer(build_price_update()),
      Cl.contractPrincipal(deployer, collateralToken),
      Cl.principal(user),
      Cl.uint(repayAmount),
      Cl.uint(minCollateralExpected),
    ],
    liquidator
  );

export const liquidate = (
  collateralToken: string,
  user: string,
  repayAmount: bigint,
  minCollateralExpected: bigint,
  liquidator: string
): ReturnType<typeof simnet.callPublicFn> => {
  const res = tryLiquidate(
    collateralToken,
    user,
    repayAmount,
    minCollateralExpected,
    liquidator
  );
  expect(res.result, `liquidate ${user}'s ${collateralToken} position`).toBeOk(Cl.bool(true));
  return res;
};

export const tryBatchLiquidate = (
  collateralToken: string,
  entries: Array<{ user: string; repay: bigint; minCollateral: bigint }>,
  liquidator: string
) =>
  simnet.callPublicFn(
    "liquidator-v1",
    "batch-liquidate",
    [
      Cl.buffer(build_price_update()),
      Cl.contractPrincipal(deployer, collateralToken),
      Cl.list(
        entries.map((e) =>
          Cl.some(
            Cl.tuple({
              user: Cl.principal(e.user),
              "liquidator-repay-amount": Cl.uint(e.repay),
              "min-collateral-expected": Cl.uint(e.minCollateral),
            })
          )
        )
      ),
    ],
    liquidator
  );

export const setCaps = (opts: {
  lp?: number;
  debt?: number;
  collateral?: Record<string, number>;
  refill?: number;
  decay?: number;
}): void => {
  const asDeployer = (contract: string, fn: string, args: any[]) => {
    const res = simnet.callPublicFn(contract, fn, args, deployer);
    expect(res.result, `${contract}.${fn}`).toBeOk(Cl.bool(true));
  };
  if (opts.lp !== undefined) asDeployer("withdrawal-caps-v1", "set-lp-cap", [Cl.uint(opts.lp)]);
  if (opts.debt !== undefined) asDeployer("withdrawal-caps-v1", "set-debt-cap", [Cl.uint(opts.debt)]);
  if (opts.collateral) {
    for (const [token, factor] of Object.entries(opts.collateral)) {
      asDeployer("withdrawal-caps-v1", "set-collateral-cap", [
        Cl.contractPrincipal(deployer, token),
        Cl.uint(factor),
      ]);
    }
  }
  if (opts.refill !== undefined)
    asDeployer("withdrawal-caps-v1", "set-refill-time-window", [Cl.uint(opts.refill)]);
  if (opts.decay !== undefined)
    asDeployer("withdrawal-caps-v1", "set-decay-time-window", [Cl.uint(opts.decay)]);
};

export const capBucket = (getter: string, collateralToken?: string): bigint => {
  const args = collateralToken ? [Cl.contractPrincipal(deployer, collateralToken)] : [];
  const res = simnet.callReadOnlyFn("withdrawal-caps-v1", getter, args, deployer);
  return plainUintValue(res.result, `withdrawal-caps-v1.${getter}`);
};

export const initStaking = (finalizationPeriod = 4): void => {
  const period = simnet.callPublicFn(
    "staking-v1",
    "update-withdrawal-finalization-period",
    [Cl.uint(finalizationPeriod)],
    deployer
  );
  expect(period.result, "update withdrawal finalization period").toBeOk(Cl.bool(true));
  const init = simnet.callPublicFn(
    "staking-v1",
    "initialize",
    [Cl.some(Cl.uint(0))],
    deployer
  );
  expect(init.result, "staking-v1.initialize").toBeOk(Cl.bool(true));
};

export const stake = (lpTokens: bigint, user: string): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn("staking-v1", "stake", [Cl.uint(lpTokens)], user);
  expect(res.result, `stake ${lpTokens}`).toBeOk(Cl.bool(true));
  return res;
};

export const initiateUnstake = (
  stakedLpTokens: bigint,
  user: string
): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn(
    "staking-v1",
    "initiate-unstake",
    [Cl.uint(stakedLpTokens)],
    user
  );
  expect(res.result, `initiate-unstake ${stakedLpTokens}`).toBeOk(Cl.uint(0));
  return res;
};

export const finalizeUnstake = (
  index: number,
  user: string
): ReturnType<typeof simnet.callPublicFn> => {
  const res = simnet.callPublicFn("staking-v1", "finalize-unstake", [Cl.uint(index)], user);
  expect(res.result, `finalize-unstake ${index}`).toBeOk(Cl.bool(true));
  return res;
};

export const stakedLpBalance = (user: string): bigint => {
  const res = simnet.callReadOnlyFn("staking-v1", "get-balance", [Cl.principal(user)], deployer);
  return okUintValue(res.result, `staking-v1.get-balance(${user})`);
};

export const lpTokenBalance = (user: string): bigint => {
  const res = simnet.callReadOnlyFn("state-v1", "get-balance", [Cl.principal(user)], deployer);
  return okUintValue(res.result, `state-v1.get-balance(${user})`);
};

export const allowFlashCallback = (contractName = "mock-flash-loan-callback"): void => {
  const res = simnet.callPublicFn(
    "flash-loan-v1",
    "set-allowed-contract",
    [Cl.contractPrincipal(deployer, contractName)],
    deployer
  );
  expect(res.result, "flash-loan allow callback").toBeOk(Cl.bool(true));
};

export const setFlashCallbackResult = (result: any): void => {
  const res = simnet.callPublicFn(
    "mock-flash-loan-callback",
    "set-result",
    [result],
    deployer
  );
  expect(res.result, "set flash callback result").toBeOk(Cl.bool(true));
};

export const flashLoan = (
  amount: bigint,
  caller: string,
  callbackName = "mock-flash-loan-callback"
) =>
  simnet.callPublicFn(
    "flash-loan-v1",
    "flash-loan",
    [Cl.uint(amount), Cl.contractPrincipal(deployer, callbackName), Cl.none()],
    caller
  );
