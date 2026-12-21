;; SPDX-License-Identifier: BUSL-1.1
;; TITLE: kinked-interest-rate-utility
;; VERSION: 1.0

;; CONSTANTS
(define-constant one-8 u100000000)
(define-constant one-12 u1000000000000)
(define-constant fact_2 u2000000000000)
(define-constant fact_3 u6000000000000)
(define-constant fact_4 u24000000000000)
(define-constant fact_5 u120000000000000)
(define-constant fact_6 u720000000000000)
(define-constant seconds-in-year u31536000)
;; Matches MAX-UTILIZATION in linear-kinked-ir-v1.clar -- keep in sync.
(define-constant MAX-UTILIZATION u10000000000000)
(define-constant MAX-TAYLOR-INPUT u2000000000000)
(define-constant MAX-U128 u340282366920938463463374607431768211455)
(define-constant UTILIZATION-DIGITS (list true true true true true true true true true true true true))
(define-constant MAX-IR-PARAM u100000000000000)
(define-constant ERR-INTEREST-OVERFLOW (err u70007))
(define-constant ERR-INVALID-PERCENTAGE (err u70008))
(define-constant ERR-INVALID-PARAMS (err u70009))


;; READ-ONLY FUNCTIONS

;; Accrues interest based on the the last accrued block
;; returns updated lp interest, staked interest, protocol interest, total assets, and last accrued block
(define-read-only (accrue-interest 
    (last-accrued-block-time uint)
    (lp-open-interest uint)
    (staked-open-interest uint)
    (staking-reward-percentage uint)
    (protocol-open-interest uint)
    (protocol-reserve-percentage uint)
    (total-assets uint)
    (time-now uint)
    (ir-slope-1 uint) (ir-slope-2 uint) (utilization-kink uint) (base-ir uint)
  )
  (let (
    (percentages-check (asserts!
      (and (<= protocol-reserve-percentage one-8) (<= staking-reward-percentage one-8))
      ERR-INVALID-PERCENTAGE))
    (params-check (asserts!
      (and (< utilization-kink one-12)
        (<= ir-slope-1 MAX-IR-PARAM)
        (<= ir-slope-2 MAX-IR-PARAM)
        (<= base-ir MAX-IR-PARAM))
      ERR-INVALID-PARAMS))
    (elapsed-block-time (if (> time-now last-accrued-block-time) (- time-now last-accrued-block-time) u0))
    (premature-return (asserts!
      (not (is-eq u0 elapsed-block-time))
      (ok {
        last-accrued-block-time: last-accrued-block-time,
        lp-open-interest: lp-open-interest,
        protocol-open-interest: protocol-open-interest,
        staked-open-interest: staked-open-interest,
        total-assets: total-assets
      })))
    (lp-and-protocol-interest (try! (checked-add lp-open-interest protocol-open-interest)))
    (open-interest (try! (checked-add lp-and-protocol-interest staked-open-interest)))
    (interest-rate-per-block (get-ir total-assets open-interest ir-slope-1 ir-slope-2 utilization-kink base-ir))
    (compounded-interest-rate (compounded-interest interest-rate-per-block elapsed-block-time))
    (total-interest (try! (calc-total-interest compounded-interest-rate open-interest)))
    (protocol-interest (try! (mul-div total-interest protocol-reserve-percentage one-8 false)))
    (lp-interest (- total-interest protocol-interest))
    (staked-interest (try! (mul-div lp-interest staking-reward-percentage one-8 false)))
    (lp-interest-after-staked (if (>= lp-interest staked-interest) (- lp-interest staked-interest) u0))
    (new-lp-open-interest (try! (checked-add lp-open-interest lp-interest-after-staked)))
    (new-staked-open-interest (try! (checked-add staked-open-interest staked-interest)))
    (new-protocol-open-interest (try! (checked-add protocol-open-interest protocol-interest)))
    (new-total-assets (try! (checked-add total-assets lp-interest)))
  )
    (print {
        interest-rate-per-block: interest-rate-per-block,
        compounded-interest-rate: compounded-interest-rate,
        total-interest: total-interest,
        lp-open-interest: lp-interest,
        protocol-open-interest: protocol-interest,
      })
    (ok {
      last-accrued-block-time: time-now,
      lp-open-interest: new-lp-open-interest,
      staked-open-interest: new-staked-open-interest,
      protocol-open-interest: new-protocol-open-interest,
      total-assets: new-total-assets,
    })
  )
)

;; PRIVATE HELPER FUNCTIONS
(define-private (double-mod (x uint) (den uint))
  (let ((room (- den x)))
    (if (>= x room)
      { carry: true, rem: (- x room) }
      { carry: false, rem: (+ x x) }
    )
  )
)

(define-private (utilization-digit (ignore bool) (state {rem: uint, acc: uint, den: uint}))
  (let (
      (rem (get rem state))
      (acc (get acc state))
      (den (get den state))
      (d2 (double-mod rem den))
      (r2 (get rem d2))
      (d4 (double-mod r2 den))
      (r4 (get rem d4))
      (d8 (double-mod r4 den))
      (r8 (get rem d8))
      (c2 (if (get carry d2) u1 u0))
      (c4 (if (get carry d4) u1 u0))
      (c8 (if (get carry d8) u1 u0))
      (add-carry (if (>= r8 (- den r2)) u1 u0))
      (digit (+ (+ (* u5 c2) (* u2 c4)) (+ c8 add-carry)))
      (new-rem (if (is-eq add-carry u1) (- r8 (- den r2)) (+ r8 r2)))
    )
    {
      rem: new-rem,
      acc: (+ (* acc u10) digit),
      den: den,
    }
  )
)

;; total-assets and open-interest are fixed to u8 precision
(define-private (utilization-calc (total-assets uint) (open-interest uint))
  (if (> total-assets u0)
    (if (<= open-interest (/ MAX-U128 one-12))
      (let ((u (/ (* open-interest one-12) total-assets)))
        (if (<= u MAX-UTILIZATION) u MAX-UTILIZATION))
      (if (>= (/ open-interest u10) total-assets)
        MAX-UTILIZATION
        (let (
            (whole (/ open-interest total-assets))
            (rem (mod open-interest total-assets))
            (frac (get acc (fold utilization-digit UTILIZATION-DIGITS { rem: rem, acc: u0, den: total-assets })))
          )
          (+ (* whole one-12) frac)
        )
      )
    )
    u0)
)

(define-private (get-ir (total-assets uint) (open-interest uint) (ir-slope-1 uint) (ir-slope-2 uint) (utilization-kink uint) (base-ir uint))
  (ir-calc (utilization-calc total-assets open-interest) ir-slope-1 ir-slope-2 utilization-kink base-ir))

(define-private (compounded-interest (current-interest-rate uint) (elapsed-block-time uint))
  (let ((raw-rt (get-rt-by-block current-interest-rate elapsed-block-time))
        (max-rt (* MAX-TAYLOR-INPUT u4)))
    (let ((rt (if (<= raw-rt max-rt) raw-rt max-rt)))
      (if (<= rt (/ MAX-TAYLOR-INPUT u2))
        (taylor-6 rt)
        (if (<= rt MAX-TAYLOR-INPUT)
          (let ((f (taylor-6 (/ rt u2))))
            (mul f f)
          )
          (if (<= rt (* MAX-TAYLOR-INPUT u2))
            (let ((f (taylor-6 (/ rt u4))))
              (let ((f2 (mul f f)))
                (mul f2 f2)
              )
            )
            (let ((f0 (taylor-6 (/ rt u8))))
              (let ((f1 (mul f0 f0)))
                (let ((f2 (mul f1 f1)))
                  (mul f2 f2)
                )
              )
            )
          )
        )
      )
    )
))

(define-private (checked-mul (a uint) (b uint))
  (if (is-eq a u0)
    (ok u0)
    (if (<= b (/ MAX-U128 a))
      (ok (* a b))
      ERR-INTEREST-OVERFLOW
    )
  )
)

(define-private (checked-add (a uint) (b uint))
  (if (> a (- MAX-U128 b))
    ERR-INTEREST-OVERFLOW
    (ok (+ a b))
  )
)

(define-private (mul-div (n uint) (d uint) (den uint) (round-up bool))
  (if (is-eq d u0)
    (ok u0)
    (let (
        (qn (/ n den))
        (rn (mod n den))
        (qd (/ d den))
        (rd (mod d den))
      )
      (let (
          (t1 (try! (checked-mul (try! (checked-mul qn qd)) den)))
          (t2 (try! (checked-mul qn rd)))
          (t3 (try! (checked-mul rn qd)))
          (lo-raw (* rn rd))
          (t4 (/ lo-raw den))
          (rem (mod lo-raw den))
          (s1 (try! (checked-add t1 t2)))
          (s2 (try! (checked-add s1 t3)))
          (base (try! (checked-add s2 t4)))
        )
        (if (and round-up (> rem u0))
          (if (>= base MAX-U128) ERR-INTEREST-OVERFLOW (ok (+ base u1)))
          (ok base)
        )
      )
    )
  )
)

(define-private (calc-total-interest (ir uint) (open-ir uint))
  (mul-div open-ir (if (>= ir one-12) (- ir one-12) u0) one-12 true)
)

(define-private (divide-round-up (numerator uint) (denominator uint))
  (if (> (mod numerator denominator) u0)
    (+ u1 (/ numerator denominator))
    (/ numerator denominator)
))

(define-private (interest-util-less-than-kink (util-with-res uint) (ir-slope-1 uint) (base-ir uint)) 
  (+ (/ (* ir-slope-1 util-with-res) one-12) base-ir)
)

(define-private (interest-util-geq-kink (util-with-res uint) (ir-slope-1 uint) (ir-slope-2 uint) (utilization-kink uint) (base-ir uint)) 
  (+ 
    (/
      (+ 
        (* ir-slope-2 (- util-with-res utilization-kink)) 
        (* ir-slope-1 utilization-kink)
      )
      one-12
    ) 
    base-ir
))

(define-private (ir-calc (util-with-res uint) (ir-slope-1 uint) (ir-slope-2 uint) (utilization-kink uint) (base-ir uint))
  (if (is-eq util-with-res u0)
    u0
    (if
      (>= util-with-res utilization-kink)
        (interest-util-geq-kink util-with-res ir-slope-1 ir-slope-2 utilization-kink base-ir)
        (interest-util-less-than-kink util-with-res ir-slope-1 base-ir)
    )
))

(define-private (mul (x uint) (y uint))
	(/ (* x y) one-12)
)

(define-private (div (x uint) (y uint))
	(/ (+ (* x one-12) (/ y u2)) y)
)

;; rate in 12-fixed
;; n-blocks
(define-private (get-rt-by-block (rate uint) (elapsed-block-time uint))
  (if (is-eq rate u0)
    u0
    (if (> elapsed-block-time (/ MAX-U128 rate))
      MAX-U128
      (/ (* rate elapsed-block-time) seconds-in-year)
    )
  )
)

;; taylor series expansion to the 6th degree to estimate e^x
(define-private (taylor-6 (x uint))
  (let (
      (x_2 (mul x x))
      (x_3 (mul x x_2))
      (x_4 (mul x x_3))
      (x_5 (mul x x_4))
      (x_6 (mul x x_5))
    )
    (+
      one-12 
      x
      (div x_2 fact_2)
      (div x_3 fact_3)
      (div x_4 fact_4)
      (div x_5 fact_5)
      (div x_6 fact_6)
    )
))
