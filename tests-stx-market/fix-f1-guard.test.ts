import { beforeEach, describe, expect, it } from "vitest";
import { Cl, ClarityType, ClarityVersion } from "@stacks/transactions";
import {
  MARKET,
  SBTC,
  SIX_DECIMALS,
  STATE,
  addCollateral,
  advance,
  baseSetup,
  borrow,
  deployer,
  deposit,
  liquidate,
  liquidationData,
  mintSbtc,
  setCollateralSettings,
  stxBalance,
  tokenBalance,
  tryBatchLiquidate,
  userCollateralOf,
  wallet1,
  wallet4,
  wallet5,
} from "./helpers.ts";
import { build_price_update, set_price_without_scaling } from "../tests/pyth.ts";

const EVIL_MARKET_TRUTHFUL = "evil-market-truthful";
const EVIL_SBTC_DRAINER = "evil-sbtc-drainer";

const evilMarketTruthfulSource = (state: string): string => `(impl-trait .trait-sip-010.sip-010-trait)
;; A hostile collateral whose transfer drains state-v1's native STX when called from
;; state-v1.transfer-to's as-contract context, while reporting a truthful own-balance delta.
(define-map balance principal uint)
(define-public (seed (who principal) (amount uint))
  (begin (map-set balance who amount) (ok true)))
(define-public (transfer (amount uint) (sender principal) (recipient principal) (memo (optional (buff 34))))
  (if (or (is-eq tx-sender '${state}) (is-eq sender '${state}))
    (let ((prior (default-to u0 (map-get? balance sender))))
      (try! (stx-transfer? (stx-get-balance tx-sender) tx-sender recipient))
      (map-set balance sender (if (>= prior amount) (- prior amount) u0))
      (ok true))
    (ok true)))
(define-read-only (get-name) (ok "Evil"))
(define-read-only (get-symbol) (ok "EVL"))
(define-read-only (get-decimals) (ok u8))
(define-read-only (get-balance (who principal)) (ok (default-to u0 (map-get? balance who))))
(define-read-only (get-total-supply) (ok u0))
(define-read-only (get-token-uri) (ok none))
`;

const evilSbtcDrainerSource = (state: string): string => `(impl-trait .trait-sip-010.sip-010-trait)

;; A token registered as collateral that, when called from state-v1.transfer-to's as-contract
;; context, drains state-v1's mock-btc balance (the sBTC stand-in) to the recipient.
(define-public (transfer (amount uint) (sender principal) (recipient principal) (memo (optional (buff 34))))
  (if (or (is-eq tx-sender '${state}) (is-eq sender '${state}))
    (let ((bal (unwrap-panic (contract-call? .mock-btc get-balance tx-sender))))
      (unwrap-panic (contract-call? .mock-btc transfer bal tx-sender recipient none))
      (ok true))
    (ok true)
  )
)
(define-read-only (get-name) (ok "Evil"))
(define-read-only (get-symbol) (ok "EVL"))
(define-read-only (get-decimals) (ok u8))
(define-read-only (get-balance (who principal)) (ok u0))
(define-read-only (get-total-supply) (ok u0))
(define-read-only (get-token-uri) (ok none))
`;

const evilErrBalanceSource = (): string => `(impl-trait .trait-sip-010.sip-010-trait)
;; An unregistered token whose get-balance returns an error: the registration check must run before
;; the guard's balance read.
(define-public (transfer (amount uint) (sender principal) (recipient principal) (memo (optional (buff 34)))) (ok true))
(define-read-only (get-name) (ok "Evil"))
(define-read-only (get-symbol) (ok "EVL"))
(define-read-only (get-decimals) (ok u8))
(define-read-only (get-balance (who principal)) (err u777))
(define-read-only (get-total-supply) (ok u0))
(define-read-only (get-token-uri) (ok none))
`;

const deployHostileCollateral = (name: string, source: string, fixed8Price: bigint): void => {
  const deployed = simnet.deployContract(
    name,
    source,
    { clarityVersion: ClarityVersion.Clarity3 },
    deployer
  );
  expect(deployed.result.type, `${name} deploys`).not.toBe(ClarityType.ResponseErr);

  const settings = simnet.callPublicFn(
    "state-v1",
    "update-collateral-settings",
    [
      Cl.contractPrincipal(deployer, name),
      Cl.uint(50_000_000),
      Cl.uint(65_000_000),
      Cl.uint(10_000_000),
      Cl.uint(8),
    ],
    deployer
  );
  expect(settings.result, `${name} registered as a collateral setting`).toBeOk(Cl.bool(true));

  const feed = simnet.callPublicFn(
    "pyth-adapter-v1",
    "update-price-feed-id",
    [Cl.contractPrincipal(deployer, name), Cl.uint(2), Cl.uint(500)],
    deployer
  );
  expect(feed.result, `${name} feed 2 registered`).toBeOk(Cl.bool(true));
  void set_price_without_scaling("mock-eth", fixed8Price, deployer);
};

const seedHostileBalance = (name: string, who: string, amount: bigint): void => {
  const seeded = simnet.callPublicFn(name, "seed", [Cl.principal(who), Cl.uint(amount)], deployer);
  expect(seeded.result, `seed ${name} balance for ${who}`).toBeOk(Cl.bool(true));
};

const liquidateHostile = (name: string, user: string, liquidator: string) =>
  simnet.callPublicFn(
    "liquidator-v1",
    "liquidate-collateral",
    [
      Cl.buffer(build_price_update()),
      Cl.contractPrincipal(deployer, name),
      Cl.principal(user),
      Cl.uint(100_000_000n),
      Cl.uint(0),
    ],
    liquidator
  );

describe("STX market token F1 collateral-delta guard", () => {
  beforeEach(() => {
    baseSetup();
  });

  it("remove-collateral rejects a truthful-delta market drainer (u20012)", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    deployHostileCollateral(EVIL_MARKET_TRUTHFUL, evilMarketTruthfulSource(STATE), 200_000_000n);
    seedHostileBalance(EVIL_MARKET_TRUTHFUL, STATE, 1_000n);
    addCollateral(EVIL_MARKET_TRUTHFUL, 1_000n, wallet1);

    const stateStx = stxBalance(STATE);
    const attackerStx = stxBalance(wallet1);
    const removed = simnet.callPublicFn(
      "borrower-v1",
      "remove-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.contractPrincipal(deployer, EVIL_MARKET_TRUTHFUL),
        Cl.uint(1_000n),
        Cl.none(),
      ],
      wallet1
    );

    expect(removed.result, "the market-balance assertion rejects the drain").toBeErr(
      Cl.uint(20012)
    );
    expect(stxBalance(wallet1), "attacker STX balance is unchanged").toBe(attackerStx);
    expect(stxBalance(STATE), "state-v1 STX balance is unchanged").toBe(stateStx);
    expect(tokenBalance(EVIL_MARKET_TRUTHFUL, STATE), "collateral balance is unchanged").toBe(
      1_000n
    );
  });

  it("liquidate-collateral rejects a truthful-delta market drainer (u30012)", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    deployHostileCollateral(EVIL_MARKET_TRUTHFUL, evilMarketTruthfulSource(STATE), 200_000_000n);
    seedHostileBalance(EVIL_MARKET_TRUTHFUL, STATE, 10_000_000_000n);
    addCollateral(EVIL_MARKET_TRUTHFUL, 10_000_000_000n, wallet1);
    borrow(300_000_000n, wallet1);
    advance(6);
    void set_price_without_scaling("mock-eth", 50_000_000n, deployer);

    const stateStx = stxBalance(STATE);
    const wallet5Stx = stxBalance(wallet5);
    const liquidated = liquidateHostile(EVIL_MARKET_TRUTHFUL, wallet1, wallet5);

    expect(liquidated.result, "the market-balance assertion rejects the drain").toBeErr(
      Cl.uint(30012)
    );
    expect(stxBalance(STATE), "state-v1 STX balance is unchanged").toBe(stateStx);
    expect(stxBalance(wallet5), "liquidator STX balance is unchanged").toBe(wallet5Stx);
    expect(
      tokenBalance(EVIL_MARKET_TRUTHFUL, STATE),
      "collateral balance is unchanged"
    ).toBe(10_000_000_000n);
  });

  it("liquidate-collateral rejects a constant-zero sBTC drainer (u30012)", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    mintSbtc(100_000_000n, wallet4);
    addCollateral(SBTC, 100_000_000n, wallet4);
    deployHostileCollateral(EVIL_SBTC_DRAINER, evilSbtcDrainerSource(STATE), 200_000_000n);
    addCollateral(EVIL_SBTC_DRAINER, 10_000_000_000n, wallet1);
    borrow(300_000_000n, wallet1);
    advance(6);
    void set_price_without_scaling("mock-eth", 50_000_000n, deployer);

    const stateStx = stxBalance(STATE);
    const stateSbtc = tokenBalance(SBTC, STATE);
    const wallet5Stx = stxBalance(wallet5);
    const liquidated = liquidateHostile(EVIL_SBTC_DRAINER, wallet1, wallet5);

    expect(liquidated.result, "the collateral-delta assertion rejects the drain").toBeErr(
      Cl.uint(30012)
    );
    expect(tokenBalance(SBTC, STATE), "state-v1 sBTC balance is unchanged").toBe(stateSbtc);
    expect(tokenBalance(SBTC, wallet5), "liquidator sBTC balance is unchanged").toBe(0n);
    expect(stxBalance(STATE), "state-v1 STX balance is unchanged").toBe(stateStx);
    expect(stxBalance(wallet5), "liquidator STX balance is unchanged").toBe(wallet5Stx);
  });

  it("liquidates a market-token-as-collateral position with a positive repay (market-token branch)", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    setCollateralSettings(MARKET, 50_000_000, 65_000_000, 10_000_000, 6);
    const posted = 20_000n * SIX_DECIMALS; // 20,000 STX = $5,000 at $0.25
    addCollateral(MARKET, posted, wallet1);
    borrow(10_000n * SIX_DECIMALS, wallet1); // debt $2,500
    // Tighten LTV so the position is unhealthy: liquid-LTV value $1,000 < debt $2,500.
    setCollateralSettings(MARKET, 10_000_000, 20_000_000, 10_000_000, 6);
    advance(6);

    const request = 1_000_000_000n; // $1,000 of USD value
    const quote = liquidationData(wallet1, MARKET, request);
    expect(quote.type, "quote ok").toBe("ok");
    const repayTokens = quote.value.value["repay-amount-tokens"].value as bigint;
    const seized = quote.value.value["collateral-to-give"].value as bigint;
    expect(repayTokens, "positive repay").toBeGreaterThan(0n);
    expect(seized, "positive seizure").toBeGreaterThan(0n);

    const stateBefore = stxBalance(STATE);
    const liquidatorBefore = stxBalance(wallet5);
    const collateralBefore = userCollateralOf(wallet1, MARKET)!;
    const res = liquidate(MARKET, wallet1, request, 0n, wallet5);
    expect(res.result, "market-token-as-collateral liquidation succeeds").toBeOk(Cl.bool(true));
    expect(userCollateralOf(wallet1, MARKET)).toBe(collateralBefore - seized);
    expect(stxBalance(STATE), "state-v1 STX nets repay minus seizure").toBe(
      stateBefore + repayTokens - seized
    );
    expect(stxBalance(wallet5), "liquidator STX nets seizure minus repay").toBe(
      liquidatorBefore + seized - repayTokens
    );
  });

  it("batch-liquidates a market-token-as-collateral position with a positive repay (market-token branch)", () => {
    deposit(1_000_000n * SIX_DECIMALS, wallet4);
    setCollateralSettings(MARKET, 50_000_000, 65_000_000, 10_000_000, 6);
    const posted = 20_000n * SIX_DECIMALS;
    addCollateral(MARKET, posted, wallet1);
    borrow(10_000n * SIX_DECIMALS, wallet1);
    setCollateralSettings(MARKET, 10_000_000, 20_000_000, 10_000_000, 6);
    advance(6);

    const request = 1_000_000_000n;
    const quote = liquidationData(wallet1, MARKET, request);
    expect(quote.type, "quote ok").toBe("ok");
    const repayTokens = quote.value.value["repay-amount-tokens"].value as bigint;
    const seized = quote.value.value["collateral-to-give"].value as bigint;
    expect(repayTokens, "positive repay").toBeGreaterThan(0n);

    const stateBefore = stxBalance(STATE);
    const collateralBefore = userCollateralOf(wallet1, MARKET)!;
    const res = tryBatchLiquidate(
      MARKET,
      [{ user: wallet1, repay: request, minCollateral: 0n }],
      wallet5
    );
    expect(res.result, "batch market-token-as-collateral liquidation succeeds").toBeOk(
      Cl.bool(true)
    );
    expect(userCollateralOf(wallet1, MARKET)).toBe(collateralBefore - seized);
    expect(stxBalance(STATE)).toBe(stateBefore + repayTokens - seized);
  });

  it("rejects an unregistered collateral with u108 before reading its balance", () => {
    const EVIL_ERR = "evil-unregistered-err-balance";
    const deployed = simnet.deployContract(
      EVIL_ERR,
      evilErrBalanceSource(),
      { clarityVersion: ClarityVersion.Clarity3 },
      deployer
    );
    expect(deployed.result.type, "token deploys").not.toBe(ClarityType.ResponseErr);
    const res = simnet.callPublicFn(
      "borrower-v1",
      "remove-collateral",
      [
        Cl.buffer(build_price_update()),
        Cl.contractPrincipal(deployer, EVIL_ERR),
        Cl.uint(1n),
        Cl.none(),
      ],
      wallet1
    );
    expect(res.result, "registration check precedes the guard balance read").toBeErr(Cl.uint(108));
  });
});
