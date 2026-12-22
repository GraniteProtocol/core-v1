;; SPDX-License-Identifier: BUSL-1.1

;; TRAITS
(use-trait token-trait .trait-sip-010.sip-010-trait)

;; CONSTANTS
(define-constant SUCCESS (ok true))
(define-constant MARKET-TOKEN-DECIMALS (contract-call? .constants-v2 get-market-token-decimals))
(define-constant SCALING-FACTOR (contract-call? .constants-v2 get-scaling-factor))
(define-constant PRICE-SCALING-FACTOR (contract-call? .constants-v2 get-price-scaling-factor))
(define-constant DEFAULT-COLLATERAL-DECIMALS u8)
;; Must have the same precision as SCALING-FACTOR
(define-constant MINIMUM_HEALTH_RATIO u100000000)
;; Liquidation buffer of 2.00%
(define-constant LIQUIDATION-BUFFER u2000000)
;; Minimum number of Stacks blocks between borrow and liquidation. Prevents
;; same-block borrow-then-liquidate sandwich attacks against oracle updates.
(define-constant MINIMUM-LIQUIDATION-BLOCK-GAP u6)

;; ERROR VALUES
(define-constant ERR-DIVIDE-BY-ZERO (err u30000))
(define-constant ERR-INTEREST-PARAMS (err u30001))
(define-constant ERR-NO-POSITION (err u30002))
(define-constant ERR-USER-POSITION-HEALTHY (err u30003))
(define-constant ERR-COLLATERAL-NOT-SUPPORTED (err u30005))
(define-constant ERR-INSUFFICIENT-BALANCE (err u30006))
(define-constant ERR-SLIPPAGE (err u30007))
(define-constant ERR-INVALID-ORACLE-PRICE (err u30008))
(define-constant ERR-MISSING-MARKET-PRICE (err u30009))
(define-constant ERR-NON-ZERO-REPAY-AMOUNT (err u30010))
(define-constant ERR-LIQUIDATION-NOT-ALLOWED (err u30011))
(define-constant ERR-UNEXPECTED-BALANCE-CHANGE (err u30012))
(define-constant ERR-INVALID-LIQUIDATION-PARAMS (err u30013))
(define-constant MAX-U128 u340282366920938463463374607431768211455)
(define-constant MAX-COLLATERAL-DECIMALS u18)

;; PUBLIC FUNCTIONS
(define-public (batch-liquidate (update (buff 8192)) (collateral <token-trait>) (batch (list 20 (optional {
  user: principal,
  liquidator-repay-amount: uint,
  min-collateral-expected: uint
}))))
  (begin
  (try! (accrue-interest))
  ;; Verify the signed update once for the whole batch, then price each liquidation from it.
  (let ((verified (try! (contract-call? .pyth-adapter-v1 verify-update update))))
    (try! (get res (fold fold-execute-liquidation batch {verified: verified, collateral: collateral, res: (ok true)})))
    SUCCESS
  )
))

(define-public (liquidate-collateral (update (buff 8192)) (collateral <token-trait>) (user principal) (liquidator-repay-amount uint) (min-collateral-expected uint))
  (begin
    (try! (accrue-interest))
    (let ((verified (try! (contract-call? .pyth-adapter-v1 verify-update update))))
      (execute-liquidation verified user collateral liquidator-repay-amount min-collateral-expected)
    )
))

;; READ-ONLY FUNCTIONS
(define-read-only (user-collateral-repayment-info
    (collateral <token-trait>)
    (user principal)
    (user-debt uint)
    (market-asset-price uint)
    (collateral-prices (list 10 uint))
  )
  (let (
      (position-data (unwrap! (try! (check-account-unhealthy user market-asset-price collateral-prices)) ERR-USER-POSITION-HEALTHY))
      (total-liquid-ltv (get total-liquid-ltv position-data))
      (collateral-token (contract-of collateral))
      (collateral-price (unwrap! (collateral-price-for collateral-token (get collaterals position-data) collateral-prices) ERR-INVALID-ORACLE-PRICE))
      (collateral-value (get-collateral-value collateral-token user collateral-price))
      (collateral-info (unwrap! (contract-call? .state-v1 get-collateral collateral-token) ERR-COLLATERAL-NOT-SUPPORTED))
      (liquidation-premium (get liquidation-premium collateral-info))
      (collateral-liquidation-ltv (get liquidation-ltv collateral-info))
      (repayment-info (try! (calculate-repayment-info user-debt total-liquid-ltv collateral-value liquidation-premium collateral-liquidation-ltv)))
    )
    (ok (get repay-allowed repayment-info))
  )
)

(define-read-only (account-health (user principal) (market-asset-price uint) (collateral-prices (list 10 uint)))
  (let (
      (borrow-params (contract-call? .state-v1 get-borrow-repay-params user))
      (position (unwrap! (get user-position borrow-params) ERR-NO-POSITION))
      ;; get user current debt
      (debt-params (contract-call? .state-v1 get-debt-params))
      (current-debt (contract-call? .math-v1 convert-to-debt-assets debt-params (get debt-shares position) true))
      (current-debt-adjusted (contract-call? .math-v1 get-market-asset-value market-asset-price current-debt))
      (position-collaterals (get collaterals position))
      (total-liquid-ltv (if (is-eq (len position-collaterals) u0)
        u0
        (fold + (map iterate-collateral-value-ltv position-collaterals (
          list user user user user user user user user user user
        ) collateral-prices) u0)))
      (position-health (if (> current-debt-adjusted u0) (/ (* total-liquid-ltv SCALING-FACTOR) current-debt-adjusted) MINIMUM_HEALTH_RATIO))
    )
    (ok {
      position-health: position-health,
      total-liquid-ltv: total-liquid-ltv,
      current-debt: current-debt,
      borrowed-amount: (get borrowed-amount position),
      current-debt-adjusted: current-debt-adjusted,
      collaterals: (get collaterals position),
      total-borrowed-amount: (get total-borrowed-amount borrow-params)
    })
))

(define-read-only (get-liquidation-data
  (user principal)
  (collateral <token-trait>)
  (liquidator-repay-amount uint)
  (market-asset-price uint)
  (collateral-prices (list 10 uint)))

  (let (
    (liquidation-info (try! (get-liquidation-info
      user
      collateral
      liquidator-repay-amount
      market-asset-price
      collateral-prices
    ))))
    (try! (ensure-non-zero-repay-amount liquidator-repay-amount))
    (ok (get liquidation-info liquidation-info))))

(define-read-only
  (liquidate
    (debt uint)
    (total-collaterals-liquid-value uint)
    (collateral-value uint)
    (liquidation-discount uint)
    (collateral-liquid-ltv uint)
    (deposited-collateral-amount uint)
    (collateral-price uint)
    (liquidator-repay-amount uint)
    (collateral-decimals uint)
  )
  (let
    (
      (decimals-check (asserts! (<= collateral-decimals MAX-COLLATERAL-DECIMALS) ERR-INVALID-LIQUIDATION-PARAMS))
      (repayment-info (try! (calculate-repayment-info debt total-collaterals-liquid-value collateral-value liquidation-discount collateral-liquid-ltv)))
      (repay-allowed (get repay-allowed repayment-info))
      ;; if the total repay amount is <= liquidator repay amount, return total repay amount
      ;; else return liquidator repay amount
      (repay-amount (if (<= repay-allowed liquidator-repay-amount) repay-allowed liquidator-repay-amount))
      (collateral-to-give (if (is-eq u0 repay-amount)
        (if (> debt total-collaterals-liquid-value)
          deposited-collateral-amount
          u0
        )
        (try! (calc-collateral-to-give repay-amount liquidation-discount collateral-price collateral-decimals deposited-collateral-amount))
      ))
    )
    (ok {
      repay-amount: repay-amount,
      collateral-to-give: collateral-to-give,
      repayment-info: repayment-info,
      collateral-price: collateral-price 
    })
))


;; PRIVATE FUNCTIONS

;; A hostile collateral must not move the market token; when the collateral is the market token
;; itself, the shared balance moves by repay-amount-tokens minus collateral-to-give.
(define-private (assert-liquidation-deltas
    (collateral <token-trait>)
    (collateral-token principal)
    (before-market-balance uint)
    (before-collateral-balance uint)
    (repay-amount uint)
    (collateral-to-give uint)
  )
  (begin
    (asserts!
      (is-eq
        (unwrap! (contract-call? .mock-usdc get-balance .state-v1) ERR-UNEXPECTED-BALANCE-CHANGE)
        (if (is-eq collateral-token .mock-usdc)
          (- (+ before-market-balance repay-amount) collateral-to-give)
          (+ before-market-balance repay-amount)
        )
      )
      ERR-UNEXPECTED-BALANCE-CHANGE
    )
    (asserts!
      (is-eq
        (+ (unwrap! (contract-call? collateral get-balance .state-v1) ERR-UNEXPECTED-BALANCE-CHANGE) collateral-to-give)
        (if (is-eq collateral-token .mock-usdc)
          (+ before-collateral-balance repay-amount)
          before-collateral-balance
        )
      )
      ERR-UNEXPECTED-BALANCE-CHANGE
    )
    SUCCESS
  )
)

(define-private (get-liquidate-params
  (user principal)
  (collateral <token-trait>)
  (market-asset-price uint)
  (collateral-prices (list 10 uint))
)
  (let (
    (position-data (unwrap! (try! (check-account-unhealthy user market-asset-price collateral-prices)) ERR-USER-POSITION-HEALTHY))
    (collateral-token (contract-of collateral))
    (collateral-price (unwrap! (collateral-price-for collateral-token (get collaterals position-data) collateral-prices) ERR-INVALID-ORACLE-PRICE))
    (collateral-value (get-collateral-value collateral-token user collateral-price))
    (collateral-info (unwrap! (contract-call? .state-v1 get-collateral collateral-token) ERR-COLLATERAL-NOT-SUPPORTED))
    (user-balance (unwrap! (get amount (contract-call? .state-v1 get-user-collateral user collateral-token))  ERR-INSUFFICIENT-BALANCE))
  )
    (ok {
      position-data: position-data,
      collateral-value: collateral-value,
      collateral-info: collateral-info,
      user-balance: user-balance,
      collateral-price: collateral-price
    })
  )
)

(define-private (get-liquidation-info
  (user principal)
  (collateral <token-trait>)
  (liquidator-repay-amount uint)
  (market-asset-price uint)
  (collateral-prices (list 10 uint))
)
  (let (
    (liquidation-params (try! (get-liquidate-params user collateral market-asset-price collateral-prices)))
    ;; check position is unhealthy
    (position-data (get position-data liquidation-params))
    (user-borrowed-amount (get borrowed-amount position-data))
    ;; get user current debt
    (current-debt (get current-debt position-data))
    (current-debt-adjusted (get current-debt-adjusted position-data))
    (user-collaterals (get collaterals position-data))
    (bad-debt (is-bad-debt current-debt-adjusted (get-user-total-collateral-value-and-reward user user-collaterals collateral-prices)))
    (total-liquid-ltv (get total-liquid-ltv position-data))
    (collateral-value (get collateral-value liquidation-params))
    (collateral-info (get collateral-info liquidation-params))
    (collateral-decimals (get decimals collateral-info))
    (liquidation-premium (get liquidation-premium collateral-info))
    (liquidation-ltv (get liquidation-ltv collateral-info))
    (user-balance (get user-balance liquidation-params))
    (collateral-price (get collateral-price liquidation-params))
    (liquidation-info (try! (liquidate
        current-debt-adjusted
        total-liquid-ltv
        collateral-value
        liquidation-premium
        liquidation-ltv
        user-balance
        collateral-price
        liquidator-repay-amount
        collateral-decimals
    )))
    (computed-collateral-to-give (get collateral-to-give liquidation-info))
    (swept-collateral-to-give (try! (sweep-unseizable-remainder
      computed-collateral-to-give
      user-balance
      bad-debt
      (get repay-amount liquidation-info)
      (get repay-allowed (get repayment-info liquidation-info))
      liquidation-premium
      collateral-price
      collateral-decimals
    )))
    (repay-amount-value (get repay-amount liquidation-info))
    (repay-amount-raw (contract-call? .math-v1 divide-round-up (* repay-amount-value PRICE-SCALING-FACTOR) market-asset-price))
    (repay-amount-tokens (if (< repay-amount-raw current-debt) repay-amount-raw current-debt))
    )
    (ok {
      liquidation-info: (merge liquidation-info {collateral-to-give: swept-collateral-to-give, repay-amount-tokens: repay-amount-tokens}),
      current-debt: current-debt,
      user-borrowed-amount: user-borrowed-amount,
      position-data: position-data,
      user-balance: user-balance,
      bad-debt: bad-debt,
      swept: (if (> swept-collateral-to-give computed-collateral-to-give)
        (some {computed: computed-collateral-to-give, given: swept-collateral-to-give})
        none),
      collateral-price: collateral-price
    })
  )
)

(define-private (execute-liquidation (verified { timestamp: uint, feeds: (list 16 { feed-id: uint, price: int, exponent: int, confidence: (optional uint) }) }) (user principal) (collateral <token-trait>) (liquidator-repay-amount uint) (min-collateral-expected uint))
  (let
      (
        (collateral-token (contract-of collateral))
        (user-position-data (contract-call? .state-v1 get-borrow-repay-params user))
        (position-for-block-check (unwrap! (get user-position user-position-data) ERR-NO-POSITION))
        ;; Price the market asset and this position's collaterals from the verified update.
        (market-asset-price (unwrap! (element-at? (try! (contract-call? .pyth-adapter-v1 prices-for verified (list .mock-usdc))) u0) ERR-MISSING-MARKET-PRICE))
        (collateral-prices (try! (contract-call? .pyth-adapter-v1 prices-for verified (get collaterals position-for-block-check))))
        (liquidation-res (try! (get-liquidation-info user collateral liquidator-repay-amount market-asset-price collateral-prices)))
        (liquidation-info (get liquidation-info liquidation-res))
        (current-debt (get current-debt liquidation-res))
        (user-borrowed-amount (get user-borrowed-amount liquidation-res))
        (position-data (get position-data liquidation-res))
        (user-balance (get user-balance liquidation-res))
        (bad-debt (get bad-debt liquidation-res))
        ;; get open interest
        (open-interest-info (contract-call? .state-v1 get-open-interest))
        (open-interest (+ (get lp-open-interest open-interest-info) (get staked-open-interest open-interest-info) (get protocol-open-interest open-interest-info)))
        ;; get collateral to give to liquidator
        (collateral-to-give (get collateral-to-give liquidation-info))
        (repay-amount (get repay-amount-tokens liquidation-info))
        ;; convert repay amount to debt shares
        (debt-params (contract-call? .state-v1 get-debt-params))
        (paid-shares (contract-call? .math-v1 convert-to-debt-shares debt-params repay-amount false))
        (effective-borrowed-amount (if (< current-debt user-borrowed-amount) current-debt user-borrowed-amount))
        (interest-portion (try! (contract-call? .math-v1 calculate-interest-portions current-debt effective-borrowed-amount repay-amount)))
        (principal-part (get principal-part interest-portion))
        (interest-part (get interest-part interest-portion))
        (total-borrowed-amount (get total-borrowed-amount position-data))
        (open-interest-without-principal (contract-call? .math-v1 safe-sub open-interest total-borrowed-amount))
        (lp-open-interest-without-principal (contract-call? .math-v1 safe-sub (get lp-open-interest open-interest-info) total-borrowed-amount))
        ;; calculate liquidity provider and protocol debt repaid
        (lp-part-raw (clamp-to-bucket (contract-call? .math-v1 safe-div (* interest-part lp-open-interest-without-principal) open-interest-without-principal) lp-open-interest-without-principal))
        (protocol-part-raw (clamp-to-bucket (contract-call? .math-v1 safe-div (* interest-part (get protocol-open-interest open-interest-info)) open-interest-without-principal) (get protocol-open-interest open-interest-info)))
        (staked-part-raw (clamp-to-bucket (contract-call? .math-v1 safe-div (* interest-part (get staked-open-interest open-interest-info)) open-interest-without-principal) (get staked-open-interest open-interest-info)))
        (split (conserve-interest-split interest-part lp-part-raw staked-part-raw protocol-part-raw lp-open-interest-without-principal (get staked-open-interest open-interest-info) (get protocol-open-interest open-interest-info)))
        (lp-part (get lp-part split))
        (staked-part (get staked-part split))
        (protocol-part (get protocol-part split))
        (asset-params (contract-call? .state-v1 get-lp-params))
        (staked-lp-tokens (contract-call? .math-v1 convert-to-shares asset-params staked-part false))
        (is-wiped (contract-call? .staking-v1 is-staking-wiped-out))
        (effective-staked-lp-tokens (if is-wiped u0 staked-lp-tokens))
        (updated-borrowed-amount (contract-call? .math-v1 safe-sub effective-borrowed-amount principal-part))
        ;; The global principal must move by what the user's stored principal actually moved.
        (user-principal-delta (contract-call? .math-v1 safe-sub user-borrowed-amount updated-borrowed-amount))
        (updated-total-borrowed-amount (contract-call? .math-v1 safe-sub total-borrowed-amount user-principal-delta))
        (remaining-collateral-balance (- user-balance collateral-to-give))
        (updated-collaterals-list (if (is-eq remaining-collateral-balance u0)
          (get new-list (contract-call? .state-v1 remove-item (get collaterals position-data) collateral-token))
          (get collaterals position-data)
        ))
        (before-market-balance (unwrap! (contract-call? .mock-usdc get-balance .state-v1) ERR-UNEXPECTED-BALANCE-CHANGE))
        (before-collateral-balance (unwrap! (contract-call? collateral get-balance .state-v1) ERR-UNEXPECTED-BALANCE-CHANGE))
      )
      ;; Enforce minimum block gap between borrowing and liquidation
      (asserts! (>= stacks-block-height (+ (get borrowed-block position-for-block-check) MINIMUM-LIQUIDATION-BLOCK-GAP)) ERR-LIQUIDATION-NOT-ALLOWED)
      (try! (ensure-non-zero-repay-amount liquidator-repay-amount))
      (try! (contract-call? .withdrawal-caps-v1 repay repay-amount))
      ;; update state
      (try! (contract-call? .state-v1 update-liquidate-collateral-state collateral {
        liquidator: contract-caller,
        user: user,
        collateral-to-give: collateral-to-give,
        repay-amount: repay-amount,
        paid-shares: paid-shares,
        lp-part: (+ principal-part lp-part),
        protocol-part: protocol-part,
        staked-part: staked-part,
        staked-lp-tokens: effective-staked-lp-tokens,
        borrowed-amount: updated-borrowed-amount,
        total-borrowed-amount: updated-total-borrowed-amount,
        staking-contract: .staking-v1,
        remaining-balance: remaining-collateral-balance,
        updated-collaterals: updated-collaterals-list
      }))
      (try! (assert-liquidation-deltas collateral collateral-token before-market-balance before-collateral-balance repay-amount collateral-to-give))
      (try! (contract-call? .staking-v1 increase-lp-staked-balance effective-staked-lp-tokens))
      ;; slippage check
      (asserts! (>= collateral-to-give min-collateral-expected) ERR-SLIPPAGE)
      (let (
          ;; Re-price against a fresh read of the post-liquidation collateral set, so the prices
          ;; line up one-to-one with what account-health and socialize-bad-debt read back.
          (post-liq-collaterals (get collaterals (unwrap! (get user-position (contract-call? .state-v1 get-borrow-repay-params user)) ERR-NO-POSITION)))
          (post-liq-collateral-prices (try! (contract-call? .pyth-adapter-v1 prices-for verified post-liq-collaterals)))
          (account-health-data (try! (account-health user market-asset-price post-liq-collateral-prices)))
          (position-health (get position-health account-health-data))
        )

        ;; check account health post liquidation
        (asserts! (<= position-health (+ LIQUIDATION-BUFFER MINIMUM_HEALTH_RATIO)) (err position-health))
        ;; socialize debt if bad debt
        (try! (socialize-bad-debt bad-debt user post-liq-collateral-prices))
        (print {
            action: "liquidate-collateral",
            collateral: collateral-token,
            liquidator: contract-caller,
            user: user,
            liquidated-collateral-amount: collateral-to-give,
            swept: (get swept liquidation-res),
            repaid-amount: repay-amount,
            repaid-shares: paid-shares,
            bad-debt: bad-debt,
            account-health: account-health-data,
            liquidation-info: liquidation-res
        })
        SUCCESS
)))

(define-private (fold-execute-liquidation (maybe-liquidation-data (optional {
  user: principal,
  liquidator-repay-amount: uint,
  min-collateral-expected: uint
})) (result {verified: { timestamp: uint, feeds: (list 16 { feed-id: uint, price: int, exponent: int, confidence: (optional uint) }) }, collateral: <token-trait>, res: (response bool uint)}))
  (let (
      (prev-result (get res result))
    )

    (if (is-err prev-result)
      result
      (match maybe-liquidation-data liquidation-data
        (merge result {res: (execute-liquidation (get verified result) (get user liquidation-data) (get collateral result) (get liquidator-repay-amount liquidation-data) (get min-collateral-expected liquidation-data))})
        result
      )
    )
  )
)

(define-private (calculate-repayment-info
    (debt uint)
    (total-collaterals-liquid-value uint)
    (collateral-value uint)
    (liquidation-discount uint)
    (collateral-liquid-ltv uint)
  )
  (begin
    (asserts! (< liquidation-discount SCALING-FACTOR) ERR-INVALID-LIQUIDATION-PARAMS)
    (asserts! (<= collateral-liquid-ltv SCALING-FACTOR) ERR-INVALID-LIQUIDATION-PARAMS)
    (asserts! (<= collateral-value (/ MAX-U128 SCALING-FACTOR)) ERR-INVALID-LIQUIDATION-PARAMS)
    (let
      (
        (weighted (try! (safe-div (* (+ SCALING-FACTOR liquidation-discount) collateral-liquid-ltv) SCALING-FACTOR)))
        (denominator (if (< weighted SCALING-FACTOR) (- SCALING-FACTOR weighted) u0))
        (denominator-check (asserts! (> denominator u0) ERR-INVALID-LIQUIDATION-PARAMS))
        (excess (if (>= debt total-collaterals-liquid-value)
          (- debt total-collaterals-liquid-value)
          u0
        ))
        (excess-check (asserts! (<= excess (/ MAX-U128 SCALING-FACTOR)) ERR-INVALID-LIQUIDATION-PARAMS))
        (total-repay-amount (try! (safe-div (* excess SCALING-FACTOR) denominator)))
        (repay-amount-without-discount (contract-call? .math-v1 divide-round-up (* collateral-value SCALING-FACTOR) (+ liquidation-discount SCALING-FACTOR)))
        (repay-allowed-raw (if (< total-repay-amount repay-amount-without-discount) total-repay-amount repay-amount-without-discount))
        (repay-allowed (if (< repay-allowed-raw debt) repay-allowed-raw debt))
      )
      (ok {
          repay-allowed: repay-allowed,
          repay-amount-without-discount: repay-amount-without-discount,
          denominator: denominator,
          total-repay-amount: total-repay-amount,
          total-collaterals-liquid-value: total-collaterals-liquid-value,
          collateral-value: collateral-value,
          liquidation-discount: liquidation-discount,
          collateral-liquid-ltv: collateral-liquid-ltv,
          debt: debt
        })
    )
))

(define-private (calc-collateral-to-give (repay-amount uint) (liquidation-discount uint) (collateral-price uint) (collateral-decimals uint) (deposited-collateral uint))
  (begin
    (asserts! (< liquidation-discount SCALING-FACTOR) ERR-INVALID-LIQUIDATION-PARAMS)
    (asserts! (<= collateral-decimals MAX-COLLATERAL-DECIMALS) ERR-INVALID-LIQUIDATION-PARAMS)
    (let
      (
        (discount-factor (+ SCALING-FACTOR liquidation-discount))
        (repay-check (asserts! (<= repay-amount (/ MAX-U128 discount-factor)) ERR-INVALID-LIQUIDATION-PARAMS))
        (repay-amount-with-discount (/ (* repay-amount discount-factor) SCALING-FACTOR))
        (scale-check (asserts! (<= repay-amount-with-discount (/ MAX-U128 SCALING-FACTOR)) ERR-INVALID-LIQUIDATION-PARAMS))
        (collateral-amount (try! (safe-div (* repay-amount-with-discount SCALING-FACTOR) collateral-price)))
        (multiplier (if (> collateral-decimals MARKET-TOKEN-DECIMALS) (pow u10 (- collateral-decimals MARKET-TOKEN-DECIMALS)) u1))
        (to-fixed-check (asserts! (<= collateral-amount (/ MAX-U128 multiplier)) ERR-INVALID-LIQUIDATION-PARAMS))
        (decimal-corrected-collateral (contract-call? .math-v1 to-fixed collateral-amount MARKET-TOKEN-DECIMALS collateral-decimals))
      )
      (ok (if (> decimal-corrected-collateral deposited-collateral) deposited-collateral decimal-corrected-collateral))
    )
  )
)

(define-private (safe-div (x uint) (y uint))
  (begin
    (asserts! (> y u0) ERR-DIVIDE-BY-ZERO)
    (ok (/ x y))
))

;; A split part is subtracted from its bucket by state-v1, so it cannot exceed it.
(define-private (clamp-to-bucket (part uint) (bucket uint))
  (if (> part bucket) bucket part)
)

;; Give the split's flooring remainder to the first bucket with interest room for
;; the whole remainder; if none can hold it, distribute it unit by unit across the
;; buckets' remaining room so it cannot stay stranded.
(define-private (conserve-interest-split
    (interest-part uint)
    (lp-part uint)
    (staked-part uint)
    (protocol-part uint)
    (lp-interest uint)
    (staked-interest uint)
    (protocol-interest uint)
  )
  (let (
      (assigned (+ lp-part staked-part protocol-part))
      (remainder (if (>= interest-part assigned) (- interest-part assigned) u0))
    )
    (if (is-eq remainder u0)
      {lp-part: lp-part, staked-part: staked-part, protocol-part: protocol-part}
      (if (>= lp-interest (+ lp-part remainder))
        {lp-part: (+ lp-part remainder), staked-part: staked-part, protocol-part: protocol-part}
        (if (>= staked-interest (+ staked-part remainder))
          {lp-part: lp-part, staked-part: (+ staked-part remainder), protocol-part: protocol-part}
          (if (>= protocol-interest (+ protocol-part remainder))
            {lp-part: lp-part, staked-part: staked-part, protocol-part: (+ protocol-part remainder)}
            (let (
                (lp-room (contract-call? .math-v1 safe-sub lp-interest lp-part))
                (lp-add (if (<= remainder lp-room) remainder lp-room))
                (after-lp (if (>= remainder lp-add) (- remainder lp-add) u0))
                (staked-room (contract-call? .math-v1 safe-sub staked-interest staked-part))
                (staked-add (if (<= after-lp staked-room) after-lp staked-room))
                (after-staked (if (>= after-lp staked-add) (- after-lp staked-add) u0))
                (protocol-room (contract-call? .math-v1 safe-sub protocol-interest protocol-part))
                (protocol-add (if (<= after-staked protocol-room) after-staked protocol-room))
              )
              {
                lp-part: (+ lp-part lp-add),
                staked-part: (+ staked-part staked-add),
                protocol-part: (+ protocol-part protocol-add)
              }
            )
          )
        )
      )
    )
  )
)

(define-private (accrue-interest)
  (let (
    (accrue-interest-params (unwrap! (contract-call? .state-v1 get-accrue-interest-params) ERR-INTEREST-PARAMS))
    (accrued-interest (try! (contract-call? .linear-kinked-ir-v1 accrue-interest
      (get last-accrued-block-time accrue-interest-params)
      (get lp-interest accrue-interest-params)
      (get staked-interest accrue-interest-params)
      (try! (contract-call? .staking-reward-v1 calculate-staking-reward-percentage (contract-call? .staking-v1 get-active-staked-lp-tokens)))
      (get protocol-interest accrue-interest-params)
      (get protocol-reserve-percentage accrue-interest-params)
      (get total-assets accrue-interest-params)))
    )
  )
  (contract-call? .state-v1 set-accrued-interest accrued-interest)
))

(define-private (check-account-unhealthy (user principal) (market-asset-price uint) (collateral-prices (list 10 uint)))
  (let ((health-data (try! (account-health user market-asset-price collateral-prices))))
    (if (< (get position-health health-data) MINIMUM_HEALTH_RATIO)
      (ok (some health-data))
      (ok none)
    )
))

(define-private (collateral-amount-value (amount uint) (collateral-price uint) (collateral-decimals uint))
  (contract-call? .math-v1 to-fixed
    (/ (* amount collateral-price) PRICE-SCALING-FACTOR)
    collateral-decimals
    MARKET-TOKEN-DECIMALS
  )
)

(define-private (get-collateral-value (collateral principal) (user principal) (collateral-price uint))
  (collateral-amount-value
    (default-to u0 (get amount (contract-call? .state-v1 get-user-collateral user collateral)))
    collateral-price
    (default-to DEFAULT-COLLATERAL-DECIMALS (get decimals (contract-call? .state-v1 get-collateral collateral)))
  )
)

;; What a full-value repay could seize from `amount` at the current price.
(define-private (max-seizable-from (amount uint) (liquidation-premium uint) (collateral-price uint) (collateral-decimals uint))
  (let (
      (amount-value (collateral-amount-value amount collateral-price collateral-decimals))
      (repay-without-discount (contract-call? .math-v1 divide-round-up (* amount-value SCALING-FACTOR) (+ liquidation-premium SCALING-FACTOR)))
    )
    (calc-collateral-to-give repay-without-discount liquidation-premium collateral-price collateral-decimals amount)
))

;; Absorb a remainder nothing can seize at the current price, so the balance
;; reaches zero here instead of wedging later attempts on a zero transfer.
(define-private (sweep-unseizable-remainder
    (collateral-to-give uint)
    (user-balance uint)
    (bad-debt bool)
    (repay-amount uint)
    (repay-allowed uint)
    (liquidation-premium uint)
    (collateral-price uint)
    (collateral-decimals uint)
  )
  (let ((remainder (- user-balance collateral-to-give)))
    (if (not (and bad-debt (> remainder u0)))
      (ok collateral-to-give)
      ;; A repay already at the allowed maximum that seized nothing cannot be
      ;; improved on, so the balance is unreachable whatever the predicate says.
      (if (and (is-eq repay-amount repay-allowed) (is-eq collateral-to-give u0))
        (ok user-balance)
        (if (is-eq (try! (max-seizable-from remainder liquidation-premium collateral-price collateral-decimals)) u0)
          (ok user-balance)
          (ok collateral-to-give)
        )
      )
    )
))

(define-private (iterate-collateral-value-ltv (collateral principal) (user principal) (collateral-price uint))
  (let
    (
      (collateral-info (contract-call? .state-v1 get-collateral collateral))
      (user-collateral-value (get-collateral-value collateral user collateral-price))
      (liquidation-ltv (default-to u0 (get liquidation-ltv collateral-info)))
    )
    (/ (* user-collateral-value liquidation-ltv) SCALING-FACTOR)
))

(define-private (iterate-collateral-value-and-reward (collateral principal) (user principal) (collateral-price uint))
  (let
    (
      (collateral-info (contract-call? .state-v1 get-collateral collateral))
      (user-collateral-value (get-collateral-value collateral user collateral-price))
      (liquidation-premium (default-to u0 (get liquidation-premium collateral-info)))
    )
    {collateral-value: user-collateral-value, collateral-reward: (/ (* user-collateral-value liquidation-premium) SCALING-FACTOR)}
))

(define-private (fold-iterate-collateral-value-and-reward (a {collateral-value: uint, collateral-reward: uint}) (b {collateral-value: uint, collateral-reward: uint}))
  {
    collateral-value: (+ (get collateral-value a) (get collateral-value b)),
    collateral-reward: (+ (get collateral-reward a) (get collateral-reward b)),
  }
)

(define-private (get-user-total-collateral-value-and-reward (user principal) (position-collaterals (list 10 principal)) (collateral-prices (list 10 uint)))
  (if (is-eq (len position-collaterals) u0)
    {collateral-value: u0, collateral-reward: u0}
    (fold fold-iterate-collateral-value-and-reward
      (map iterate-collateral-value-and-reward position-collaterals (
          list user user user user user user user user user user
      ) collateral-prices) {collateral-value: u0, collateral-reward: u0})
  )
)

(define-private (is-bad-debt (current-debt uint) (collateral-value-and-reward {collateral-value: uint, collateral-reward: uint}))
  ;; if collateral_value < debt + reward, it is a bad debt
  (let (
      (collateral-value (get collateral-value collateral-value-and-reward))
      (collateral-reward (get collateral-reward collateral-value-and-reward))
    ) 
    (if (< collateral-value (+ current-debt collateral-reward)) true false)
))

(define-private (get-user-total-collateral-value (user principal) (position-collaterals (list 10 principal)) (collateral-prices (list 10 uint)))
  (if (is-eq (len position-collaterals) u0)
    u0
    (fold +
      (map get-collateral-value position-collaterals (
          list user user user user user user user user user user
      ) collateral-prices) u0)
  )
)

(define-private (ensure-non-zero-repay-amount (amount uint))
  (if (> amount u0)
    SUCCESS
    ERR-NON-ZERO-REPAY-AMOUNT
  )
)

(define-private (socialize-bad-debt (bad-debt bool) (user principal) (collateral-prices (list 10 uint)))
  (if (not bad-debt)
    SUCCESS
    (let (
        (repay-params (contract-call? .state-v1 get-borrow-repay-params user))
        (position (unwrap! (get user-position repay-params) ERR-NO-POSITION))
        (total-borrowed-amount (get total-borrowed-amount repay-params))
        (user-collaterals (get collaterals position))
        (total-collateral-value (get-user-total-collateral-value user user-collaterals collateral-prices))
        (debt-params (contract-call? .state-v1 get-debt-params))
        (remaining-debt (contract-call? .math-v1 convert-to-debt-assets debt-params (get debt-shares position) true))
      )
      
      (if (or (> total-collateral-value u0) (is-eq remaining-debt u0))
        SUCCESS
        (let (
            (user-borrowed-amount (get borrowed-amount position))
            (open-interest-data (contract-call? .state-v1 get-open-interest))
            (lp-open-interest-val (get lp-open-interest open-interest-data))
            (protocol-open-interest-val (get protocol-open-interest open-interest-data))
            (staked-open-interest-val (get staked-open-interest open-interest-data))
            (total-open-interest (+ lp-open-interest-val protocol-open-interest-val staked-open-interest-val))
            (interest-portion (if (>= remaining-debt user-borrowed-amount)
              (try! (contract-call? .math-v1 calculate-interest-portions remaining-debt user-borrowed-amount remaining-debt))
              {principal-part: remaining-debt, interest-part: u0}
            ))
            (principal-part (get principal-part interest-portion))
            (interest-part (get interest-part interest-portion))
            (open-interest-without-principal (contract-call? .math-v1 safe-sub total-open-interest total-borrowed-amount))
            (lp-open-interest-without-principal (contract-call? .math-v1 safe-sub lp-open-interest-val total-borrowed-amount))
            (lp-interest-part-raw (clamp-to-bucket (contract-call? .math-v1 safe-div (* interest-part lp-open-interest-without-principal) open-interest-without-principal) lp-open-interest-without-principal))
            (protocol-part-raw (clamp-to-bucket (contract-call? .math-v1 safe-div (* interest-part protocol-open-interest-val) open-interest-without-principal) protocol-open-interest-val))
            (staked-part-raw (clamp-to-bucket (contract-call? .math-v1 safe-div (* interest-part staked-open-interest-val) open-interest-without-principal) staked-open-interest-val))
            (split (conserve-interest-split interest-part lp-interest-part-raw staked-part-raw protocol-part-raw lp-open-interest-without-principal staked-open-interest-val protocol-open-interest-val))
            (lp-interest-part (get lp-part split))
            (staked-part (get staked-part split))
            (protocol-part (get protocol-part split))
            (lp-part (+ principal-part lp-interest-part))
            (updated-total-borrowed-amount (contract-call? .math-v1 safe-sub total-borrowed-amount user-borrowed-amount))
            (staked-lp-tokens (contract-call? .staking-v1 get-total-staked-lp-tokens))
            (is-wiped (contract-call? .staking-v1 is-staking-wiped-out))
            (effective-staked-lp-tokens (if is-wiped u0 staked-lp-tokens))
            (burned-staking-lp-tokens (try! (contract-call? .state-v1 socialize-user-bad-debt user (contract-call? .math-v1 safe-sub remaining-debt protocol-part) lp-part staked-part protocol-part updated-total-borrowed-amount .staking-v1 effective-staked-lp-tokens)))
          )
          (print {
            user: user,
            action: "socialized-bad-debt",
            amount: remaining-debt,
            lp-part: lp-part,
            staked-part: staked-part,
            protocol-part: protocol-part,
            updated-total-borrowed-amount: updated-total-borrowed-amount,
            burned-staking-lp-tokens: burned-staking-lp-tokens
          })
          (if (> burned-staking-lp-tokens u0) (try! (contract-call? .staking-v1 slash-total-staked-lp-tokens burned-staking-lp-tokens)) true)
          SUCCESS
      ))
    )
))

;; The verified price for a specific collateral, taken from an injected list aligned to `collaterals`.
(define-private (collateral-price-for (token principal) (collaterals (list 10 principal)) (collateral-prices (list 10 uint)))
  (match (index-of? collaterals token)
    idx (element-at? collateral-prices idx)
    none
  )
)

