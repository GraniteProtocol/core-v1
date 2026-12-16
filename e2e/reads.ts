import { Cl } from "@stacks/transactions";
import type { Chain } from "./chain.ts";
import { convertedPrice } from "./prices.ts";
import { collateralSettingsIfConfigured } from "./setup.ts";
import { MARKET, MARKET_DECIMALS } from "./profile.ts";
import { asList, asOptional, asPrincipal, asTuple, asUint, okUint } from "./values.ts";

export type Position = {
  debtShares: bigint;
  collaterals: string[];
  borrowedAmount: bigint;
  borrowedBlock: bigint;
};

export const tokenName = (principal: string): string => principal.split(".").pop() ?? principal;

export async function positionOf(chain: Chain, user: string): Promise<Position | null> {
  const stored = asOptional(await chain.read("state-v1", "get-user-position", [Cl.principal(user)]));
  if (!stored) return null;
  const tuple = asTuple(stored);
  return {
    debtShares: asUint(tuple["debt-shares"]),
    collaterals: asList(tuple.collaterals).map(asPrincipal),
    borrowedAmount: asUint(tuple["borrowed-amount"]),
    borrowedBlock: asUint(tuple["borrowed-block"]),
  };
}

export async function userCollateral(chain: Chain, user: string, token: string): Promise<bigint> {
  const stored = asOptional(
    await chain.read("state-v1", "get-user-collateral", [
      Cl.principal(user),
      Cl.contractPrincipal(chain.deployer, token),
    ]),
  );
  if (!stored) return 0n;
  return asUint(asTuple(stored).amount);
}

export type Health = {
  positionHealth: bigint;
  totalLiquidLtv: bigint;
  totalMaxLtv: bigint;
  currentDebt: bigint;
  currentDebtAdjusted: bigint;
  collaterals: string[];
};

const SCALING = 100_000_000n;

const ceilDiv = (numerator: bigint, denominator: bigint): bigint =>
  denominator === 0n ? numerator : (numerator + denominator - 1n) / denominator;

/**
 * Mirrors liquidator-v1.account-health. The devnet's read-only call budget (200k read length) is
 * below what that function costs for a multi-collateral position, so the harness computes it from
 * live state instead; liquidations themselves still run the contract's own check on chain.
 */
export async function healthOf(chain: Chain, user: string): Promise<Health | null> {
  const position = await positionOf(chain, user);
  if (!position) return null;

  const debt = asTuple(await chain.read("state-v1", "get-debt-params"));
  const openInterest = asUint(debt["open-interest"]);
  const totalDebtShares = asUint(debt["total-debt-shares"]);
  const currentDebt =
    totalDebtShares === 0n ? position.debtShares : ceilDiv(openInterest * position.debtShares, totalDebtShares);
  const marketPrice = convertedPrice(MARKET);
  const currentDebtAdjusted = ceilDiv(currentDebt * marketPrice, SCALING);

  let totalLiquidLtv = 0n;
  let totalMaxLtv = 0n;
  for (const token of position.collaterals) {
    const name = tokenName(token);
    const amount = await userCollateral(chain, user, name);
    const price = convertedPrice(name);
    let liquidationLtv = 0n;
    let maxLtv = 0n;
    let decimals = 8n;
    // Only a collateral that is genuinely not configured is de-listed; read/parse errors propagate.
    const config = await collateralSettingsIfConfigured(chain, name);
    if (config) {
      liquidationLtv = config.liquidationLtv;
      maxLtv = config.maxLtv;
      decimals = config.decimals;
    }
    const rawValue = (amount * price) / SCALING;
    const fixedValue =
      decimals > MARKET_DECIMALS
        ? rawValue / 10n ** (decimals - MARKET_DECIMALS)
        : rawValue * 10n ** (MARKET_DECIMALS - decimals);
    totalLiquidLtv += (fixedValue * liquidationLtv) / SCALING;
    totalMaxLtv += (fixedValue * maxLtv) / SCALING;
  }

  const positionHealth = currentDebtAdjusted > 0n ? (totalLiquidLtv * SCALING) / currentDebtAdjusted : SCALING;
  return { positionHealth, totalLiquidLtv, totalMaxLtv, currentDebt, currentDebtAdjusted, collaterals: position.collaterals };
}

/** Remaining headroom under the maximum-LTV rule; negative once interest has eaten into it. */
export async function borrowCapacityOf(chain: Chain, user: string): Promise<bigint> {
  const health = await healthOf(chain, user);
  return health ? health.totalMaxLtv - health.currentDebtAdjusted : 0n;
}

export async function lpBalance(chain: Chain, user: string): Promise<bigint> {
  return okUint(await chain.read("state-v1", "get-balance", [Cl.principal(user)]));
}

export async function stakedBalance(chain: Chain, user: string): Promise<bigint> {
  return okUint(await chain.read("staking-v1", "get-balance", [Cl.principal(user)]));
}

export async function totalStakedLpTokens(chain: Chain): Promise<bigint> {
  return asUint(await chain.read("staking-v1", "get-total-staked-lp-tokens"));
}

export async function reserveBalance(chain: Chain): Promise<bigint> {
  return asUint(await chain.read("state-v1", "get-reserve-balance"));
}

export async function tokenBalance(chain: Chain, token: string, owner: string): Promise<bigint> {
  return okUint(await chain.read(token, "get-balance", [Cl.principal(owner)]));
}
