;; SPDX-License-Identifier: BUSL-1.1

(define-constant scaling-factor (contract-call? .constants-v1 get-scaling-factor))
(define-constant MAX-U128 u340282366920938463463374607431768211455)
(define-constant ERR-MATH-OVERFLOW (err u150001))
(define-constant HIGH-BIT u170141183460469231731687303715884105728)
(define-constant BITS-16 (list true true true true true true true true true true true true true true true true))
(define-constant BITS-8 (list true true true true true true true true))

(define-read-only (divide-round-up (numerator uint) (denominator uint))
  (if (> (mod numerator denominator) u0)
    (+ u1 (/ numerator denominator))
    (/ numerator denominator)
))

;; true indicates rounding up (ceiling), and false indicates rounding down (floor)
(define-read-only (divide (round-up bool) (num uint) (den uint))
  (if round-up (divide-round-up num den) (/ num den))
)

(define-read-only (sub (a uint) (b uint))
  (if (> b a) none (some (- a b)))
)

(define-read-only (safe-sub (a uint) (b uint))
  (if (> b a) u0 (- a b))
)

(define-read-only (safe-div (a uint) (b uint))
  (if (is-eq b u0) u0 (/ a b))
)

(define-private (checked-mul (a uint) (b uint))
  (if (is-eq a u0)
    (ok u0)
    (if (<= b (/ MAX-U128 a))
      (ok (* a b))
      ERR-MATH-OVERFLOW
    )
  )
)

(define-private (checked-add (a uint) (b uint))
  (if (> a (- MAX-U128 b))
    ERR-MATH-OVERFLOW
    (ok (+ a b))
  )
)

(define-private (mul-div-bit
    (ignore bool)
    (state {remaining: uint, weight: uint, q: uint, rem: uint, bmod: uint, den: uint, valid: bool})
  )
  (let (
      (remaining (get remaining state))
      (weight (get weight state))
      (q (get q state))
      (rem (get rem state))
      (bmod (get bmod state))
      (den (get den state))
      (valid (get valid state))
    )
    (if (or (not valid) (is-eq weight u0))
      state
      (let (
          (bit (if (>= remaining weight) u1 u0))
          (new-remaining (if (is-eq bit u1) (- remaining weight) remaining))
          (d-rem (- den rem))
          (dbl-carry (if (>= rem d-rem) u1 u0))
          (rem2 (if (is-eq dbl-carry u1) (- rem d-rem) (+ rem rem)))
          (d-bmod (- den bmod))
          (add-carry (if (and (is-eq bit u1) (>= rem2 d-bmod)) u1 u0))
          (rem3 (if (is-eq add-carry u1) (- rem2 d-bmod) (if (is-eq bit u1) (+ rem2 bmod) rem2)))
          (carry (+ dbl-carry add-carry))
          (q-safe (<= q (/ (- MAX-U128 carry) u2)))
          (new-q (if q-safe (+ (+ q q) carry) q))
        )
        {
          remaining: new-remaining,
          weight: (/ weight u2),
          q: new-q,
          rem: rem3,
          bmod: bmod,
          den: den,
          valid: (and valid q-safe),
        }
      )
    )
  )
)

(define-private (mul-div-ceil (n uint) (d uint) (den uint))
  (let (
      (d-quot (/ d den))
      (d-rem (mod d den))
      (initial {
        remaining: n,
        weight: HIGH-BIT,
        q: u0,
        rem: u0,
        bmod: d-rem,
        den: den,
        valid: true,
      })
      (final (fold mul-div-bit BITS-8 (fold mul-div-bit BITS-16 (fold mul-div-bit BITS-16 (fold mul-div-bit BITS-16 (fold mul-div-bit BITS-16 (fold mul-div-bit BITS-16 (fold mul-div-bit BITS-16 (fold mul-div-bit BITS-16 (fold mul-div-bit BITS-16 initial))))))))))
      (quotient-part (try! (checked-mul n d-quot)))
      (binary-q (get q final))
      (binary-rem (get rem final))
      (ok-final (get valid final))
      (base (try! (checked-add quotient-part binary-q)))
    )
    (if ok-final
      (if (> binary-rem u0)
        (if (>= base MAX-U128) ERR-MATH-OVERFLOW (ok (+ base u1)))
        (ok base)
      )
      ERR-MATH-OVERFLOW
    )
  )
)

(define-read-only (calculate-interest-portions (current-debt uint) (borrowed-amount uint) (repay-amount uint))
  (let (
      (interest-accrued (if (>= current-debt borrowed-amount) (- current-debt borrowed-amount) u0))
    )
    (if (is-eq current-debt u0)
      (ok {principal-part: repay-amount, interest-part: u0})
      (let ((interest-part (try! (mul-div-ceil interest-accrued repay-amount current-debt))))
        (if (>= repay-amount interest-part)
          (ok {principal-part: (- repay-amount interest-part), interest-part: interest-part})
          ERR-MATH-OVERFLOW
        )
      )
    )
  )
)

(define-read-only (convert-to-debt-shares (debt-params {open-interest: uint, total-debt-shares: uint}) (assets uint) (round-up bool))
  (if (is-eq (get open-interest debt-params) u0)
    assets
    (divide round-up (* assets (get total-debt-shares debt-params)) (get open-interest debt-params))
))

(define-read-only (convert-to-debt-assets (debt-params {open-interest: uint, total-debt-shares: uint}) (shares uint) (round-up bool))
  (if (is-eq (get total-debt-shares debt-params) u0)
    shares
    (divide round-up (* (get open-interest debt-params) shares) (get total-debt-shares debt-params))
))

;; assets * total shares / total assets
(define-read-only (convert-to-shares (asset-params {total-assets: uint, total-shares: uint}) (assets uint) (round-up bool))
  (if (is-eq (get total-assets asset-params) u0)
    assets
    (divide round-up (* assets (get total-shares asset-params)) (get total-assets asset-params))
))

;; shares * total assets / total shares
(define-read-only (convert-to-assets (asset-params {total-assets: uint, total-shares: uint}) (shares uint) (round-up bool))
  (if (is-eq (get total-shares asset-params) u0)
    shares
    (divide round-up (* shares (get total-assets asset-params)) (get total-shares asset-params))
))

(define-read-only (get-market-asset-value (market-asset-price uint) (amount uint))
  (divide-round-up (* amount market-asset-price) scaling-factor)
)

(define-read-only (to-fixed (a uint) (decimals-a uint) (fixed-precision uint))
  (if (> decimals-a fixed-precision)
    (/ a (pow u10 (- decimals-a fixed-precision)))
    (* a (pow u10 (- fixed-precision decimals-a)))
))
