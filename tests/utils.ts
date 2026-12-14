import { expect } from "vitest";
import { Cl, ClarityType, ClarityValue } from "@stacks/transactions";
import { build_price_update } from "./pyth";

export const scalingFactor = 100000000n;

// The NULL principal the staking module mints dead shares to; matches
// NULL_ADDRESS in staking-v1.clar on simnet.
export const NULL_ADDRESS = "ST000000000000000000002AMW42H";

// Only abort_by_response carries the contract's committed `(err ...)`; the other included kinds
// rolled back or produced no value, so their error string is the only truth.
export const minedExecution = (txn: ReturnType<typeof simnet.mineBlock>[number]) => {
  if (txn.status === "rejected") throw new Error(`transaction rejected: ${txn.error}`);
  if (txn.status === "included_failure" && txn.kind !== "abort_by_response")
    throw new Error(`transaction ${txn.kind}: ${txn.error}`);
  return txn.execution;
};

export const minedResult = (txn: ReturnType<typeof simnet.mineBlock>[number]) =>
  minedExecution(txn).result;

export const update_supported_collateral = (
  collateral: string,
  max_ltv: number,
  liq_ltv: number,
  liq_discount: number,
  decimals: number,
  deployer: any
) => {
  const response = simnet.callPublicFn(
    "state-v1",
    "update-collateral-settings",
    [
      Cl.contractPrincipal(deployer, collateral),
      Cl.uint(max_ltv),
      Cl.uint(liq_ltv),
      Cl.uint(liq_discount),
      Cl.uint(decimals),
    ],
    deployer
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const update_supported_collateral_governance = (
  collateral: string,
  max_ltv: number,
  liq_ltv: number,
  liq_discount: number,
  deployer: any,
  governance_account: any
) => {
  const response = simnet.callPublicFn(
    "governance-v1",
    "initiate-proposal-to-update-collateral-settings",
    [
      Cl.contractPrincipal(deployer, collateral),
      Cl.uint(max_ltv),
      Cl.uint(liq_ltv),
      Cl.uint(liq_discount),
      Cl.uint(10),
    ],
    governance_account
  );
  expect(response.result.type).toBe(ClarityType.ResponseOk);
  const proposal_id = response.result.value.value;
  simnet.mineEmptyBlocks(21600);
  const res = simnet.callPublicFn(
    "governance-v1",
    "execute",
    [Cl.bufferFromHex(proposal_id)],
    governance_account
  );
  expect(res.result).toBeOk(Cl.bool(true));
};

export const mint_token = (token: string, amount: number, to: any) => {
  const response = simnet.callPublicFn(
    token,
    "mint",
    [Cl.uint(amount), Cl.principal(to)],
    to
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const transfer_token = (
  token: string,
  amount: number,
  from: any,
  to: ClarityValue
) => {
  const response = simnet.callPublicFn(
    token,
    "transfer",
    [Cl.uint(amount), Cl.principal(from), to, Cl.none()],
    from
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const mint_token_to_contract = (
  token: string,
  amount: number,
  contract: any,
  to: any
) => {
  const response = simnet.callPublicFn(
    token,
    "mint",
    [Cl.uint(amount), contract],
    to
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const deposit = (amount: number, user: any) => {
  const response = simnet.callPublicFn(
    "liquidity-provider-v1",
    "deposit",
    [Cl.uint(amount), Cl.principal(user)],
    user
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const borrow = (amount: number, user: any) => {
  const response = simnet.callPublicFn(
    "borrower-v1",
    "borrow",
    [Cl.buffer(build_price_update()), Cl.uint(amount), Cl.none()],
    user
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const repay = (amount: number, user: any) => {
  const response = simnet.callPublicFn(
    "borrower-v1",
    "repay",
    [Cl.uint(amount), Cl.none()],
    user
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const add_collateral = (
  collateral: string,
  amount: number,
  deployer: any,
  user: any
) => {
  const response = simnet.callPublicFn(
    "borrower-v1",
    "add-collateral",
    [Cl.contractPrincipal(deployer, collateral), Cl.uint(amount), Cl.none()],
    user
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const remove_collateral = (
  collateral: string,
  amount: number,
  deployer: any,
  user: any
) => {
  const response = simnet.callPublicFn(
    "borrower-v1",
    "remove-collateral",
    [
      Cl.buffer(build_price_update()),
      Cl.contractPrincipal(deployer, collateral),
      Cl.uint(amount),
      Cl.none(),
    ],
    user
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const initialize_ir = (deployer: any) => {
  const response = simnet.callPublicFn(
    "linear-kinked-ir-v1",
    "update-ir-params",
    [
      Cl.uint(750000000000), // 0.75
      Cl.uint(1500000000000), // 1.5
      Cl.uint(700000000000), // 0.7
      Cl.uint(300000000000), // 30%
    ],
    deployer
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const initialize_staking_reward = (deployer: any) => {
  const response = simnet.callPublicFn(
    "staking-reward-v1",
    "update-reward-params",
    [
      Cl.int(-50000000), // -0.5
      Cl.int(-70000000), // -0.7
      Cl.uint(70000000), // 0.7
      Cl.uint(30000000), // 30%
    ],
    deployer
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

// H-01: MINIMUM_INITIAL_DEPOSIT in liquidity-provider-v1.clar — the dust
// amount burned to NULL_ADDRESS during initialize. Single source of truth
// for tests so a future tuning of the contract constant only needs to be
// reflected here.
export const MINIMUM_INITIAL_DEPOSIT = 1000n;

// H-01: governance must call initialize before any deposit. Mints
// MINIMUM_INITIAL_DEPOSIT to deployer so the burn dust can be transferred
// into NULL_ADDRESS during init.
export const initialize_lp = (deployer: any) => {
  mint_token("mock-usdc", Number(MINIMUM_INITIAL_DEPOSIT), deployer);
  const response = simnet.callPublicFn(
    "liquidity-provider-v1",
    "initialize",
    [],
    deployer
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const MINIMUM_INITIAL_STAKE = 1000n;

export const initialize_staking = (deployer: any, minStake: bigint = 0n) => {
  if (minStake > 0n) {
    mint_token("mock-usdc", Number(minStake), deployer);
    deposit(Number(minStake), deployer);
  }
  const response = simnet.callPublicFn(
    "staking-v1",
    "initialize",
    [Cl.some(Cl.uint(minStake))],
    deployer
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const set_allowed_contracts = (deployer: any) => {
  let contracts = [
    Cl.contractPrincipal(deployer, "liquidity-provider-v1"),
    Cl.contractPrincipal(deployer, "borrower-v1"),
    Cl.contractPrincipal(deployer, "liquidator-v1"),
    Cl.contractPrincipal(deployer, "staking-v1"),
    Cl.contractPrincipal(deployer, "test-gifter"),
    Cl.contractPrincipal(deployer, "flash-loan-v1"),
  ];
  contracts.forEach((contract) => {
    const response = simnet.callPublicFn(
      "state-v1",
      "set-allowed-contract",
      [contract],
      deployer
    );
    expect(response.result).toBeOk(Cl.bool(true));
  });
};

export const set_asset_cap = (deployer: any, cap: bigint) => {
  const response = simnet.callPublicFn(
    "state-v1",
    "update-asset-cap",
    [Cl.uint(cap)],
    deployer
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const initialize_governance = (
  governance: string,
  guardian: string,
  deployer: any
) => {
  let governance_accounts = [
    Cl.some(Cl.principal(governance)),
    Cl.none(),
    Cl.none(),
    Cl.none(),
    Cl.none(),
  ];
  let response = simnet.callPublicFn(
    "meta-governance-v1",
    "initialize-governance",
    [Cl.list(governance_accounts)],
    deployer
  );
  expect(response.result).toBeOk(Cl.bool(true));

  let guardian_accounts = [
    Cl.some(Cl.principal(guardian)),
    Cl.none(),
    Cl.none(),
    Cl.none(),
    Cl.none(),
  ];
  response = simnet.callPublicFn(
    "governance-v1",
    "initialize-governance",
    [Cl.list(guardian_accounts)],
    deployer
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const state_set_governance_contract = (deployer: any) => {
  const governance_contract = Cl.contractPrincipal(deployer, "governance-v1");
  const response = simnet.callPublicFn(
    "state-v1",
    "update-governance",
    [governance_contract],
    deployer
  );
  expect(response.result).toBeOk(Cl.bool(true));
};

export const deposit_and_borrow = (
  deposit_amount: number,
  depositor: string,
  collateral_amount: number,
  borrow_amount: number,
  borrower: string,
  deployer: any
) => {
  mint_token("mock-usdc", deposit_amount, depositor);
  deposit(deposit_amount, depositor);

  /* borrower flow */
  update_supported_collateral(
    "mock-btc",
    70000000,
    80000000,
    10000000,
    8,
    deployer
  );
  mint_token("mock-btc", collateral_amount, borrower);
  add_collateral("mock-btc", collateral_amount, deployer, borrower);
  let contractBalance = simnet.callReadOnlyFn(
    "mock-btc",
    "get-balance",
    [Cl.contractPrincipal(deployer, "state-v1")],
    borrower
  );
  expect(contractBalance.result.value.value).toBe(BigInt(collateral_amount));

  const borrow = simnet.callPublicFn(
    "borrower-v1",
    "borrow",
    [Cl.buffer(build_price_update()), Cl.uint(borrow_amount), Cl.none()],
    borrower
  );
  expect(borrow.result).toBeOk(Cl.bool(true));

  const userBalancePostBorrow = simnet.callReadOnlyFn(
    "mock-usdc",
    "get-balance",
    [Cl.principal(borrower)],
    borrower
  );
  expect(userBalancePostBorrow.result.value.value).toBe(BigInt(borrow_amount));
};

export const expectUserUSDCBalance = (
  user: ClarityValue,
  amount: bigint,
  deployer: any
) => {
  expect(getUserBalance(user, "mock-usdc", deployer)).toBe(amount);
};

export const expectUserBTCBalance = (
  user: ClarityValue,
  amount: bigint,
  deployer: any
) => {
  expect(getUserBalance(user, "mock-btc", deployer)).toBe(amount);
};

export const getUserBalance = (
  user: ClarityValue,
  token: string,
  deployer: any
) => {
  const result = simnet.callReadOnlyFn(token, "get-balance", [user], deployer);

  return result.result.value.value;
};

export const expectUserBalance = (
  user: ClarityValue,
  amount: bigint,
  token: string,
  deployer: any
) => {
  expect(getUserBalance(user, token, deployer)).toBe(amount);
};
