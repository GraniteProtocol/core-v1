import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import {
  add_collateral,
  borrow,
  deposit,
  initialize_ir,
  initialize_lp,
  initialize_staking_reward,
  mint_token,
  set_allowed_contracts,
  set_asset_cap,
  update_supported_collateral,
} from "./utils";
import { build_price_update, init_pyth, set_initial_price, set_pyth_time_delta } from "./pyth";

const accounts = simnet.getAccounts();
const deployer = accounts.get("deployer")!;
const depositor = accounts.get("wallet_4")!;
const borrower = accounts.get("wallet_1")!;
const liquidator = accounts.get("wallet_5")!;

// The default-profile market token registered as a collateral (direct state-v1 path; governance-v1
// rejects this proposal). Exercises the market-token branch of the liquidation balance guard.
const MARKET = "mock-usdc";
const ONE = 100_000_000; // mock-usdc is 8 decimals
const POSTED = 20_000 * ONE;
const DEBT = 10_000 * ONE;
const REQUEST = 1_000 * ONE; // $1,000 of USD value

const STATE = `${deployer}.state-v1`;

const balanceOf = (token: string, who: string): bigint =>
  (simnet.callReadOnlyFn(token, "get-balance", [Cl.principal(who)], deployer).result as any)
    .value.value as bigint;

const collateralBook = (user: string, token: string): bigint => {
  const res = simnet.callReadOnlyFn(
    "state-v1",
    "get-user-collateral",
    [Cl.principal(user), Cl.contractPrincipal(deployer, token)],
    deployer
  ).result as any;
  return res.value.value.amount.value as bigint;
};

const setupPosition = (): void => {
  mint_token(MARKET, 100_000 * ONE, depositor);
  deposit(100_000 * ONE, depositor);
  update_supported_collateral(MARKET, 60_000_000, 75_000_000, 10_000_000, 8, deployer);
  mint_token(MARKET, POSTED, borrower);
  add_collateral(MARKET, POSTED, deployer, borrower);
  borrow(DEBT, borrower); // $10,000 at $1 against 60% of $20,000
  // Tighten LTV: liquid-LTV value $4,000 < debt $10,000 -> unhealthy.
  update_supported_collateral(MARKET, 10_000_000, 20_000_000, 10_000_000, 8, deployer);
  mint_token(MARKET, DEBT, liquidator);
  simnet.mineEmptyBlocks(6);
};

const quote = (): { repayTokens: bigint; seized: bigint } => {
  const res = simnet.callReadOnlyFn(
    "liquidator-v1",
    "get-liquidation-data",
    [
      Cl.principal(borrower),
      Cl.contractPrincipal(deployer, MARKET),
      Cl.uint(REQUEST),
      Cl.uint(ONE), // market token price $1.00, 8-dec fixed
      Cl.list([Cl.uint(ONE)]), // collateral price $1.00
    ],
    deployer
  ).result as any;
  expect(res.type, "quote ok").toBe("ok");
  return {
    repayTokens: res.value.value["repay-amount-tokens"].value as bigint,
    seized: res.value.value["collateral-to-give"].value as bigint,
  };
};

describe("market-token-as-collateral liquidation (balance guard market-token branch)", () => {
  beforeEach(async () => {
    init_pyth(deployer);
    set_pyth_time_delta(7200, deployer);
    set_allowed_contracts(deployer);
    set_asset_cap(deployer, 1_000_000_000_000_000n);
    initialize_ir(deployer);
    initialize_staking_reward(deployer);
    initialize_lp(deployer);
    await set_initial_price(MARKET, 1n, deployer);
  });

  it("liquidates with a positive repay and nets the shared market balance", () => {
    setupPosition();
    const { repayTokens, seized } = quote();
    expect(repayTokens, "positive repay").toBeGreaterThan(0n);
    expect(seized, "positive seizure").toBeGreaterThan(0n);

    const stateBefore = balanceOf(MARKET, STATE);
    const liquidatorBefore = balanceOf(MARKET, liquidator);
    const bookBefore = collateralBook(borrower, MARKET);
    const res = simnet.callPublicFn(
      "liquidator-v1",
      "liquidate-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.contractPrincipal(deployer, MARKET),
        Cl.principal(borrower),
        Cl.uint(REQUEST),
        Cl.uint(0),
      ],
      liquidator
    );
    expect(res.result, "market-token-as-collateral liquidation succeeds").toBeOk(Cl.bool(true));
    expect(collateralBook(borrower, MARKET)).toBe(bookBefore - seized);
    expect(balanceOf(MARKET, STATE)).toBe(stateBefore + repayTokens - seized);
    expect(balanceOf(MARKET, liquidator)).toBe(liquidatorBefore + seized - repayTokens);
  });

  it("batch-liquidates with a positive repay", () => {
    setupPosition();
    const { repayTokens, seized } = quote();
    const stateBefore = balanceOf(MARKET, STATE);
    const bookBefore = collateralBook(borrower, MARKET);
    const batch = [
      Cl.some(
        Cl.tuple({
          user: Cl.principal(borrower),
          "liquidator-repay-amount": Cl.uint(REQUEST),
          "min-collateral-expected": Cl.uint(0),
        })
      ),
      ...new Array(19).fill(Cl.none()),
    ];
    const res = simnet.callPublicFn(
      "liquidator-v1",
      "batch-liquidate",
      [Cl.buffer(build_price_update()), Cl.contractPrincipal(deployer, MARKET), Cl.list(batch)],
      liquidator
    );
    expect(res.result, "batch market-token-as-collateral liquidation succeeds").toBeOk(
      Cl.bool(true)
    );
    expect(collateralBook(borrower, MARKET)).toBe(bookBefore - seized);
    expect(balanceOf(MARKET, STATE)).toBe(stateBefore + repayTokens - seized);
  });
});
