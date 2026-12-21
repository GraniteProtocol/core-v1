;; SPDX-License-Identifier: BUSL-1.1

(use-trait callback-trait .trait-flash-loan-v1.flash-loan)
(impl-trait .trait-flash-loan-v1.flash-loan)


(define-constant ERR-NO-STORAGE (err u60001))

(define-data-var liquidator-data (optional {
  update: (buff 8192),
  repay-amount: uint,
  repay-amount-tokens: uint,
  min-collateral-expected: uint,
  user: principal
}) none)


(define-public (on-granite-flash-loan (amount uint) (fee uint) (data (optional (buff 20480))))
  (let (
      (ldata (unwrap! (var-get liquidator-data) ERR-NO-STORAGE))
      (update (get update ldata))
      (user (get user ldata))
      (repay-amount (get repay-amount ldata))
      (min-collateral-expected (get min-collateral-expected ldata))
    )
    (try! (contract-call? .liquidator-v1 liquidate-collateral update .mock-btc user repay-amount min-collateral-expected))
    (ok true)
  )
)


(define-public (liquidate-collateral
  (update (buff 8192))
  (user principal)
  (liquidator-repay-amount uint)
  (repay-amount-tokens uint)
  (min-collateral-expected uint)
  (callback <callback-trait>)
)
  (begin
    (var-set liquidator-data (some {
      update: update,
      repay-amount: liquidator-repay-amount,
      repay-amount-tokens: repay-amount-tokens,
      min-collateral-expected: min-collateral-expected,
      user: user,
    }))
    ;; A valid zero quote (dust seizure) cannot be flash-loaned: seize directly from the mock's
    ;; own context, which is the same liquidator identity the flash-loan callback path produces.
    (if (is-eq repay-amount-tokens u0)
      (as-contract (try! (contract-call? .liquidator-v1 liquidate-collateral update .mock-btc user liquidator-repay-amount min-collateral-expected)))
      (as-contract (try! (contract-call? .flash-loan-v1 flash-loan repay-amount-tokens callback none)))
    )
    (ok true)
  )
)
