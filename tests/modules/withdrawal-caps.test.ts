import { tx } from "@stacks/clarinet-sdk";
import { Cl, ClarityType } from "@stacks/transactions";
import { beforeEach, describe, expect, it } from "vitest";
import {
  init_pyth,
  set_initial_price,
  set_price,
  set_pyth_time_delta,
  build_price_update,
} from "../pyth";
import {
  add_collateral,
  deposit,
  initialize_governance,
  initialize_ir,
  initialize_lp,
  initialize_staking_reward,
  mint_token,
  minedResult,
  set_allowed_contracts,
  set_asset_cap,
  state_set_governance_contract,
  update_supported_collateral,
} from "../utils";

const accounts = simnet.getAccounts();
const deployer = accounts.get("deployer")!;
const depositor = accounts.get("wallet_1")!;
const borrower = accounts.get("wallet_2")!;

const ACTION_SET_LP_CAP = 30;
const ACTION_SET_DEBT_CAP = 31;
const ACTION_SET_COLLATERAL_CAP = 32;
const ACTION_SET_REFILL_TIME_WINDOW = 33;
const ACTION_SET_DECAY_TIME_WINDOW = 34;

const SCALING_FACTOR = 100000000;

function execute_proposal(response: any) {
  const proposal_id = response.result.value.value;
  simnet.mineEmptyBlocks(21600);
  const res = simnet.callPublicFn(
    "governance-v1",
    "execute",
    [Cl.bufferFromHex(proposal_id)],
    deployer
  );
  expect(res.result).toBeOk(Cl.bool(true));
}

describe("withdrawal caps tests", () => {
  beforeEach(async () => {
    init_pyth(deployer);
    set_pyth_time_delta(7200, deployer);
    set_allowed_contracts(deployer);
    set_asset_cap(deployer, 2n ** 128n - 1n);
    initialize_ir(deployer);
    initialize_staking_reward(deployer);
    initialize_lp(deployer);
    initialize_governance(deployer, deployer, deployer);
    update_supported_collateral(
      "mock-btc",
      70000000,
      80000000,
      10000000,
      8,
      deployer
    );
    update_supported_collateral(
      "mock-eth",
      50000000,
      70000000,
      10000000,
      8,
      deployer
    );
    await set_initial_price("mock-usdc", 1n, deployer);
    await set_initial_price("mock-btc", 10n, deployer);
    await set_initial_price("mock-eth", 1n, deployer);
    state_set_governance_contract(deployer);
  });

  it("public functions should be gated", () => {
    let res = simnet.callPublicFn(
      "withdrawal-caps-v1",
      "check-withdrawal-debt-cap",
      [Cl.uint(0)],
      deployer
    );
    expect(res.result).toBeErr(Cl.uint(120000)); // ERR-RESTRICTED

    res = simnet.callPublicFn(
      "withdrawal-caps-v1",
      "check-withdrawal-collateral-cap",
      [Cl.contractPrincipal(deployer, "mock-btc"), Cl.uint(0)],
      deployer
    );
    expect(res.result).toBeErr(Cl.uint(120000)); // ERR-RESTRICTED
  });

  it("lp cap should block withdrawing above the limit", () => {
    const res = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_LP_CAP),
        Cl.tuple({
          collateral: Cl.none(),
          factor: Cl.uint(0.8 * SCALING_FACTOR),
        }),
        Cl.uint(1),
      ],
      deployer
    );
    expect(res.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(res);

    const lp_cap_factor = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-cap-factor",
      [],
      deployer
    ).result;
    expect(lp_cap_factor).toEqual(Cl.uint(0.8 * SCALING_FACTOR));

    let lp_bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-bucket",
      [],
      deployer
    ).result;
    expect(lp_bucket).toBeUint(0);

    // Deposit 500 USDC
    let amount = 500_000_000_00;
    mint_token("mock-usdc", amount, depositor);
    deposit(amount, depositor);

    lp_bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-bucket",
      [],
      deployer
    ).result;
    // H-01 burn dust adds to total-assets which feeds the cap-factor scaling.
    expect(lp_bucket).toBeUint(50000000800);

    // let the extra amount to decay to bring to max bucket
    simnet.mineEmptyBlocks(20);

    // Withdraw 410 USDC, it should be bloked
    let resp = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(410_000_000_00), Cl.principal(depositor)],
      depositor
    ).result;
    expect(resp).toBeErr(Cl.uint(120002));

    resp = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(150_000_000_00), Cl.principal(depositor)],
      depositor
    ).result;
    expect(resp).toBeOk(Cl.bool(true));
  });

  it("lp cap ceiling ignores a direct token donation and stays on tracked total-assets", () => {
    const SCALING = 100_000_000n;
    const USDC = 100_000_000n;
    const LP_CAP_FACTOR = 20_000_000n;

    const proposal = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_LP_CAP),
        Cl.tuple({ collateral: Cl.none(), factor: Cl.uint(LP_CAP_FACTOR) }),
        Cl.uint(1),
      ],
      deployer
    );
    expect(proposal.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(proposal);

    // Deposit 500 USDC.
    const amount = 500n * USDC;
    mint_token("mock-usdc", Number(amount), depositor);
    deposit(Number(amount), depositor);

    // Let the bucket decay to its ceiling, then sync with a dust withdrawal.
    simnet.mineEmptyBlocks(20);
    const dust = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(1n), Cl.principal(depositor)],
      depositor
    );
    expect(dust.result).toBeOk(Cl.bool(true));

    const rawStateBalance = () =>
      (
        simnet.callReadOnlyFn(
          "mock-usdc",
          "get-balance",
          [Cl.contractPrincipal(deployer, "state-v1")],
          deployer
        ).result as any
      ).value.value as bigint;
    const totalAssets = () =>
      (
        simnet.callReadOnlyFn("state-v1", "get-lp-params", [], deployer).result as any
      ).value["total-assets"].value as bigint;

    const totalAssets0 = totalAssets(); // already net of the dust unit
    const ceiling = (totalAssets0 * LP_CAP_FACTOR) / SCALING;
    const rawBefore = rawStateBalance();
    expect(rawBefore).toBe(totalAssets0);

    // Mint 100 USDC directly to state-v1: it raises the raw balance only.
    const donation = 100n * USDC;
    const donate = simnet.callPublicFn(
      "mock-usdc",
      "mint",
      [Cl.uint(donation), Cl.contractPrincipal(deployer, "state-v1")],
      deployer
    );
    expect(donate.result).toBeOk(Cl.bool(true));
    expect(rawStateBalance(), "raw balance rose by the exact donation").toBe(rawBefore + donation);
    expect(totalAssets(), "total-assets stayed unchanged").toBe(totalAssets0);

    // After the decay window the utility preview still sizes the LP ceiling from total-assets.
    simnet.mineEmptyBlocks(20);
    const caps = simnet.callReadOnlyFn(
      "utility",
      "get-market-withdrawal-caps",
      [Cl.uint(0)],
      deployer
    ).result as any;
    const lpMax = caps.value.value.lp.value["max-bucket"].value as bigint;
    expect(lpMax).toBe(ceiling);
    expect(lpMax).not.toBe((rawStateBalance() * LP_CAP_FACTOR) / SCALING);

    // A withdrawal above the tracked ceiling fails; the ceiling itself succeeds.
    const over = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(ceiling + 1n), Cl.principal(depositor)],
      depositor
    );
    expect(over.result).toBeErr(Cl.uint(120002));

    const atCeiling = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(ceiling), Cl.principal(depositor)],
      depositor
    );
    expect(atCeiling.result).toBeOk(Cl.bool(true));
    expect(totalAssets(), "total-assets moved only by the withdrawal").toBe(totalAssets0 - ceiling);
  });

  it("debt cap should allow & block borrowing & update itself correctly", async () => {
    let res = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_DEBT_CAP),
        Cl.tuple({
          collateral: Cl.none(),
          factor: Cl.uint(0.8 * SCALING_FACTOR),
        }),
        Cl.uint(1),
      ],
      deployer
    );
    expect(res.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(res);

    await set_price("mock-usdc", 1n, deployer);
    await set_price("mock-btc", 10n, deployer);
    await set_price("mock-eth", 1n, deployer);

    // Deposit 500 USDC. lp-deposit syncs the debt bucket against the pre-deposit
    // balance, so the stored bucket is sized on the 1,000-unit init dust only.
    let amount = 500_000_000_00;
    mint_token("mock-usdc", amount, depositor);
    deposit(amount, depositor);

    let debt_bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-debt-bucket",
      [],
      deployer
    ).result;
    expect(debt_bucket).toBeUint(800);

    // Refill window is 86,400 s and simnet advances 600 s per block; the next borrow
    // syncs the bucket up to the post-deposit ceiling.
    simnet.mineEmptyBlocks(8_640);

    // Add collateral
    mint_token("mock-btc", 800_000_000_0, borrower);
    add_collateral("mock-btc", 800_000_000_0, deployer, borrower);

    // Borrow 410 USDC. It should be bloked
    res = simnet.callPublicFn(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(410_000_000_00), Cl.none()],
      borrower
    );
    expect(res.result).toBeErr(Cl.uint(120003));

    // Borrow 150 USDC
    res = simnet.callPublicFn(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(150_000_000_00), Cl.none()],
      borrower
    );
    expect(res.result).toBeOk(Cl.bool(true));

    debt_bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-debt-bucket",
      [],
      deployer
    ).result;
    // H-01 burn dust adds to total-assets which feeds the cap-factor scaling.
    expect(debt_bucket).toBeUint(25000000800n);

    // Borrow 200 USDC
    res = simnet.callPublicFn(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(200_000_000_00), Cl.none()],
      borrower
    );
    expect(res.result).toBeOk(Cl.bool(true));

    debt_bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-debt-bucket",
      [],
      deployer
    ).result;
    // H-01 burn dust adds to total-assets which feeds the cap-factor scaling.
    expect(debt_bucket).toBeUint(5003241540n);

    // Borrow 51 USDC. It should be blocked bc debt bucker is aroun ~50 USDC
    res = simnet.callPublicFn(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(51_000_000_00), Cl.none()],
      borrower
    );
    expect(res.result).toBeErr(Cl.uint(120003));

    // Mine some blocks enlarge debt bucket
    for (let x = 0; x < 100; x++) {
      simnet.mineBlock([]);
    }

    // Borrow 51 USDC. This time it should work
    res = simnet.callPublicFn(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(51_000_000_00), Cl.none()],
      borrower
    );

    expect(res.result).toBeOk(Cl.bool(true));

    debt_bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-debt-bucket",
      [],
      deployer
    ).result;
    // H-01 burn dust adds to total-assets which feeds the cap-factor scaling.
    expect(debt_bucket).toBeUint(44908216n);
  });

  it("collateral cap should allow / block removing collateral & update itself correctly", async () => {
    const btcCV = Cl.contractPrincipal(deployer, "mock-btc");

    const res = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_COLLATERAL_CAP),
        Cl.tuple({
          collateral: Cl.some(btcCV),
          factor: Cl.uint(0.8 * SCALING_FACTOR),
        }),
        Cl.uint(1),
      ],
      deployer
    );
    expect(res.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(res);

    await set_price("mock-usdc", 1n, deployer);
    await set_price("mock-btc", 10n, deployer);
    await set_price("mock-eth", 1n, deployer);

    const collateral_cap_factor = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-collateral-cap-factor",
      [btcCV],
      deployer
    ).result;
    expect(collateral_cap_factor).toEqual(Cl.uint(0.8 * SCALING_FACTOR));

    // Add collateral
    const amount = 800_000_000_0; // 80 btc
    mint_token("mock-btc", amount, depositor);
    add_collateral("mock-btc", amount, deployer, depositor);

    let collateral_bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-collateral-bucket",
      [btcCV],
      deployer
    ).result;
    expect(collateral_bucket).toBeUint(8000000000);

    simnet.mineEmptyBlocks(20);

    // refresh prices after mining blocks
    await set_price("mock-usdc", 1n, deployer);
    await set_price("mock-btc", 10n, deployer);

    // Remove 70 btc. It should be bloked
    let resp = simnet.callPublicFn(
      "borrower-v1",
      "remove-collateral",
      [Cl.buffer(build_price_update()), btcCV, Cl.uint(700_000_000_0), Cl.none()],
      depositor
    ).result;
    expect(resp).toBeErr(Cl.uint(120004));

    // Remove 50 btc (while 64 btc can be removed)
    resp = simnet.callPublicFn(
      "borrower-v1",
      "remove-collateral",
      [Cl.buffer(build_price_update()), btcCV, Cl.uint(500_000_000_0), Cl.none()],
      depositor
    ).result;
    expect(resp).toBeOk(Cl.bool(true));

    collateral_bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-collateral-bucket",
      [btcCV],
      deployer
    ).result;
    expect(collateral_bucket).toBeUint(1400000000n); // 14 btc

    // Remove 10 btc (while 14 btc can be removed)
    resp = simnet.callPublicFn(
      "borrower-v1",
      "remove-collateral",
      [Cl.buffer(build_price_update()), btcCV, Cl.uint(100_000_000_0), Cl.none()],
      depositor
    ).result;
    expect(resp).toBeOk(Cl.bool(true));

    collateral_bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-collateral-bucket",
      [btcCV],
      deployer
    ).result;
    expect(collateral_bucket).toBeUint(400277777n); // ~4 btc

    // Remove 4.1 btc (while 4 btc can be removed) Should be blocked
    resp = simnet.callPublicFn(
      "borrower-v1",
      "remove-collateral",
      [Cl.buffer(build_price_update()), btcCV, Cl.uint(41_000_000_0), Cl.none()],
      depositor
    ).result;
    expect(resp).toBeErr(Cl.uint(120004));

    // Mine some blocks enlarge the bucket
    for (let x = 0; x < 100; x++) {
      simnet.mineBlock([]);
    }

    // Now it should remove 4.1 btc
    resp = simnet.callPublicFn(
      "borrower-v1",
      "remove-collateral",
      [Cl.buffer(build_price_update()), btcCV, Cl.uint(41_000_000_0), Cl.none()],
      depositor
    ).result;
    expect(resp).toBeOk(Cl.bool(true));

    collateral_bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-collateral-bucket",
      [btcCV],
      deployer
    ).result;
    expect(collateral_bucket).toBeUint(9166665n); // ~0.091 btc
  });

  it("non governance members should fail to propose a change", () => {
    const response = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_DEBT_CAP),
        Cl.tuple({
          collateral: Cl.none(),
          factor: Cl.uint(0.01 * SCALING_FACTOR),
        }),
        Cl.uint(1),
      ],
      borrower
    );
    expect(response.result).toBeErr(Cl.uint(50000)); // ERR-NOT-GOVERNANCE
  });

  it("correctly update the lp cap", () => {
    let value = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-cap-factor",
      [],
      deployer
    );
    expect(value.result.value).toBe(0n);

    const response = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_LP_CAP),
        Cl.tuple({
          collateral: Cl.none(),
          factor: Cl.uint(0.05 * SCALING_FACTOR),
        }),
        Cl.uint(100),
      ],
      deployer
    );
    expect(response.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(response);

    value = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-cap-factor",
      [],
      deployer
    );
    expect(value.result.value).toBe(BigInt(0.05 * SCALING_FACTOR));
  });

  it("correctly update the debt cap", () => {
    let value = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-debt-cap-factor",
      [],
      deployer
    );
    expect(value.result.value).toBe(0n);

    const response = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_DEBT_CAP),
        Cl.tuple({
          collateral: Cl.none(),
          factor: Cl.uint(0.05 * SCALING_FACTOR),
        }),
        Cl.uint(100),
      ],
      deployer
    );
    expect(response.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(response);

    value = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-debt-cap-factor",
      [],
      deployer
    );
    expect(value.result.value).toBe(BigInt(0.05 * SCALING_FACTOR));
  });

  it("correctly update the refill time window", () => {
    let value = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-refill-time-window",
      [],
      deployer
    );
    expect(value.result.value).toBe(86400n);

    const response = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_REFILL_TIME_WINDOW),
        Cl.tuple({
          collateral: Cl.none(),
          factor: Cl.uint(100),
        }),
        Cl.uint(1),
      ],
      deployer
    );
    expect(response.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(response);

    value = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-refill-time-window",
      [],
      deployer
    );
    expect(value.result.value).toBe(100n);
  });

  it("correctly update the decay time window", () => {
    let value = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-decay-time-window",
      [],
      deployer
    );
    expect(value.result.value).toBe(10800n);

    const response = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_DECAY_TIME_WINDOW),
        Cl.tuple({
          collateral: Cl.none(),
          factor: Cl.uint(100),
        }),
        Cl.uint(1),
      ],
      deployer
    );
    expect(response.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(response);

    value = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-decay-time-window",
      [],
      deployer
    );
    expect(value.result.value).toBe(100n);
  });

  it("correctly update the collateral cap", () => {
    const mockBtc = Cl.contractPrincipal(deployer, "mock-btc");

    let value = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-collateral-cap-factor",
      [Cl.contractPrincipal(deployer, "mock-btc")],
      deployer
    );
    expect(value.result.value).toBe(0n);

    const response = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_COLLATERAL_CAP),
        Cl.tuple({
          collateral: Cl.some(mockBtc),
          factor: Cl.uint(0.05 * SCALING_FACTOR),
        }),
        Cl.uint(1),
      ],
      deployer
    );
    expect(response.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(response);

    value = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-collateral-cap-factor",
      [mockBtc],
      deployer
    );
    expect(value.result.value).toBe(BigInt(0.05 * SCALING_FACTOR));
  });

  // overflow
  it("lp cap should not overflow", () => {
    const res = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_LP_CAP),
        Cl.tuple({
          collateral: Cl.none(),
          factor: Cl.uint(0.1 * SCALING_FACTOR),
        }),
        Cl.uint(1),
      ],
      deployer
    );
    expect(res.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(res);

    const factor = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-cap-factor",
      [],
      deployer
    ).result;
    expect(factor).toBeUint(0.1 * SCALING_FACTOR);

    // Initial liquidity 1bn USDC
    const amount = 1_000_000_000_000_000;
    mint_token("mock-usdc", amount, depositor);
    deposit(amount, depositor);

    let bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-bucket",
      [],
      deployer
    ).result;
    // H-01 burn dust adds to total-assets which feeds the cap-factor scaling.
    expect(bucket).toBeUint(1000000000000100);

    simnet.mineEmptyBlocks(20);

    // Withdraw 10% of the USDC balance
    let withdraw = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(amount / 10), Cl.principal(depositor)],
      depositor
    );
    expect(withdraw.result).toBeOk(Cl.bool(true));

    bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-bucket",
      [],
      deployer
    ).result;
    // H-01 dust leaves 100 worth of headroom in the bucket here.
    expect(bucket).toBeUint(100n);

    // Mine a large number of blocks
    for (let x = 0; x < 1_000_000; x++) {
      simnet.mineBlock([]);
    }

    const balance = simnet.callReadOnlyFn(
      "mock-usdc",
      "get-balance",
      [Cl.contractPrincipal(deployer, "state-v1")],
      deployer
    );
    // +1000 H-01 burn dust still parked in state-v1.
    expect(balance.result.value.value).toBe(BigInt((amount * 9) / 10 + 1000));

    // Withdraw full cap again
    withdraw = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint((amount * 9) / 10 / 10), Cl.principal(depositor)],
      depositor
    );
    expect(withdraw.result).toBeOk(Cl.bool(true));

    bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-bucket",
      [],
      deployer
    ).result;
    // H-01 dust leaves 100 worth of headroom in the bucket here too.
    expect(bucket).toBeUint(100);
  });

  it("should handle maximum Clarity uint values without overflow", () => {
    const balance = 2n ** 65n;
    const amount = balance / 10n;

    let response = simnet.callPublicFn(
      "mock-usdc",
      "mint",
      [Cl.uint(amount), Cl.principal(depositor)],
      depositor
    );
    expect(response.result).toBeOk(Cl.bool(true));
    response = simnet.callPublicFn(
      "liquidity-provider-v1",
      "deposit",
      [Cl.uint(amount), Cl.principal(depositor)],
      depositor
    );
    expect(response.result).toBeOk(Cl.bool(true));
    response = simnet.callPublicFn(
      "governance-v1",
      "initiate-proposal-to-update-withdrawal-caps-param",
      [
        Cl.uint(ACTION_SET_LP_CAP),
        Cl.tuple({
          collateral: Cl.none(),
          factor: Cl.uint(0.99 * SCALING_FACTOR),
        }),
        Cl.uint(1),
      ],
      deployer
    );
    expect(response.result.type).toBe(ClarityType.ResponseOk);
    execute_proposal(response);

    let bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-bucket",
      [],
      deployer
    );
    expect(bucket.result).toBeUint(0);

    let withdraw = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint((amount * 99n) / 100n), Cl.principal(depositor)],
      depositor
    );
    expect(withdraw.result).toBeOk(Cl.bool(true));

    bucket = simnet.callReadOnlyFn(
      "withdrawal-caps-v1",
      "get-lp-bucket",
      [],
      deployer
    );
    // H-01 dust leaves 990 worth of headroom in the bucket after the test
    // withdraws 10% of the cap.
    expect(bucket.result).toBeUint(990);

    for (let x = 0; x < 100; x++) {
      simnet.mineBlock([]);
    }

    withdraw = simnet.callPublicFn(
      "liquidity-provider-v1",
      "withdraw",
      [Cl.uint(100), Cl.principal(depositor)],
      depositor
    );
    expect(withdraw.result).toBeOk(Cl.bool(true));
  });
});

// Immunefi 97175/97264: lp-deposit ran before state-v1 credited the deposit, so the
// next borrow sized the debt cap from an inflated borrowable balance.
describe("withdrawal caps: lp-deposit syncs the debt bucket", () => {
  const USDC = 100_000_000n; // simnet mock-usdc has 8 decimals
  const SCALING = 100_000_000n;
  const DEBT_CAP_FACTOR = 20_000_000n;

  const ro = (fn: string) =>
    simnet.callReadOnlyFn("withdrawal-caps-v1", fn, [], deployer).result.value as bigint;
  const borrowable = () =>
    simnet.callReadOnlyFn("state-v1", "get-borrowable-balance", [], deployer).result
      .value as bigint;

  beforeEach(async () => {
    init_pyth(deployer);
    set_pyth_time_delta(7200, deployer);
    set_allowed_contracts(deployer);
    set_asset_cap(deployer, 2n ** 128n - 1n);
    initialize_ir(deployer);
    initialize_staking_reward(deployer);
    initialize_lp(deployer);
    await set_initial_price("mock-usdc", 1n, deployer);
    await set_initial_price("mock-btc", 1n, deployer);

    const params = [
      ["set-debt-cap", DEBT_CAP_FACTOR],
      ["set-lp-cap", DEBT_CAP_FACTOR],
      ["set-refill-time-window", 36_000n],
      ["set-decay-time-window", 10_800n],
    ] as const;
    for (const [fn, value] of params) {
      const res = simnet.callPublicFn("withdrawal-caps-v1", fn, [Cl.uint(value)], deployer);
      expect(res.result).toBeOk(Cl.bool(true));
    }

    update_supported_collateral("mock-btc", 70_000_000, 80_000_000, 10_000_000, 8, deployer);
  });

  const seed = () => {
    mint_token("mock-usdc", Number(1_000n * USDC), depositor);
    deposit(Number(1_000n * USDC), depositor);
    mint_token("mock-btc", Number(2_000n * USDC), borrower);
    add_collateral("mock-btc", Number(2_000n * USDC), deployer, borrower);
    // Refill window is 36,000 s and simnet advances 600 s per block, so the attack
    // deposit's sync refills the bucket to its ceiling.
    simnet.mineEmptyBlocks(3_600);
  };

  it("control: borrowing the full pre-deposit cap succeeds", () => {
    seed();
    const cap = (borrowable() * DEBT_CAP_FACTOR) / SCALING;
    const res = simnet.callPublicFn(
      "borrower-v1",
      "borrow",
      [Cl.buffer(build_price_update()), Cl.uint(cap), Cl.none()],
      borrower
    );
    expect(res.result).toBeOk(Cl.bool(true));
    expect(ro("get-debt-bucket")).toBe(0n);
  });

  it("a same-block deposit cannot raise the ceiling above the pre-deposit balance", () => {
    seed();
    const preDepositCap = (borrowable() * DEBT_CAP_FACTOR) / SCALING;
    const depositAmount = 10_000n * USDC;
    // 5x the real per-window cap, still inside the ceiling the deposit would create.
    const borrowAmount = preDepositCap * 5n;
    mint_token("mock-usdc", Number(depositAmount), depositor);

    const block = simnet.mineBlock([
      tx.callPublicFn(
        "liquidity-provider-v1",
        "deposit",
        [Cl.uint(depositAmount), Cl.principal(depositor)],
        depositor
      ),
      tx.callPublicFn(
        "borrower-v1",
        "borrow",
        [Cl.buffer(build_price_update()), Cl.uint(borrowAmount), Cl.none()],
        borrower
      ),
      tx.callPublicFn(
        "liquidity-provider-v1",
        "withdraw",
        [Cl.uint(depositAmount - 1_000n), Cl.principal(depositor)],
        depositor
      ),
    ]);

    expect(minedResult(block[0])).toBeOk(Cl.bool(true));
    // The deposit pinned the ceiling to the balance it saw, not the post-deposit one.
    expect(ro("get-debt-bucket")).toBe(preDepositCap);
    expect(minedResult(block[1])).toBeErr(Cl.uint(120003)); // ERR-WITHDRAWAL-DEBT-CAP-EXCEEDED
    expect(minedResult(block[2])).toBeOk(Cl.bool(true));
  });
});
