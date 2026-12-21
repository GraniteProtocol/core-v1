;; SPDX-License-Identifier: BUSL-1.1
;; TITLE: kinked-interest-rate-module
;; VERSION: 1.0

  
;; ERROR VALUES
(define-constant SUCCESS (ok true))
(define-constant ERR-CONTRACT-ALREADY-INITIATED (err u70000))
(define-constant ERR-NEED-TO-INIT-FROM-LAUNCH-PRINCIPAL (err u70001))
(define-constant ERR-NOT-INITIALIZED (err u70002))
(define-constant ERR-NOT-GOVERNANCE (err u70003))
(define-constant ERR-INVALID-UTILIZATION-KINK (err u70004))
(define-constant ERR-INVALID-IR-PARAMS (err u70005))
(define-constant ERR-TAYLOR-INPUT-TOO-LARGE (err u70006))
(define-constant ERR-INTEREST-OVERFLOW (err u70007))
(define-constant ERR-INVALID-PERCENTAGE (err u70008))

;; CONSTANTS
(define-constant one-8 u100000000)
(define-constant one-12 u1000000000000)
(define-constant fact_2 u2000000000000)
(define-constant fact_3 u6000000000000)
(define-constant fact_4 u24000000000000)
(define-constant fact_5 u120000000000000)
(define-constant fact_6 u720000000000000)
(define-constant seconds-in-year u31536000)
(define-constant MAX-IR-PARAM u100000000000000)
(define-constant MAX-TAYLOR-INPUT u2000000000000)
;; 10x (1000%) in 12-fixed. Caps effective interest-rate output so the
;; Taylor input guard at MAX-TAYLOR-INPUT cannot brick accrue-interest
;; under stressed (open-interest > total-assets) conditions.
(define-constant MAX-UTILIZATION u10000000000000)
(define-constant MAX-U128 u340282366920938463463374607431768211455)
(define-constant UTILIZATION-DIGITS (list true true true true true true true true true true true true))
(define-constant STACKS_BLOCK_TIME (contract-call? .constants-v1 get-stacks-block-time ))

;; DATA-VARS 
(define-constant contract-deployer contract-caller)
(define-data-var is-initialized bool false)
(define-data-var ir-slope-1 uint u0)
(define-data-var ir-slope-2 uint u0)
(define-data-var utilization-kink uint u0)
(define-data-var base-ir uint u0) ;; interest when utilization is 0


;; PUBLIC FUNCTIONS 
(define-public (update-ir-params (ir-slope-1-val uint) (ir-slope-2-val uint) (utilization-kink-val uint) (base-ir-val uint))
  (begin 
    ;; guard clauses
    (if (not (var-get is-initialized)) 
      (begin
        (asserts! (is-eq contract-caller contract-deployer) ERR-NEED-TO-INIT-FROM-LAUNCH-PRINCIPAL)
        (var-set is-initialized true)
      )
      (begin
        (asserts! (not (is-eq contract-caller contract-deployer)) ERR-CONTRACT-ALREADY-INITIATED)
        (asserts! (is-eq contract-caller (contract-call? .state-v1 get-governance)) ERR-NOT-GOVERNANCE)
      )
    )

    (asserts! (< utilization-kink-val one-12) ERR-INVALID-UTILIZATION-KINK)
    (asserts! (<= ir-slope-1-val MAX-IR-PARAM) ERR-INVALID-IR-PARAMS)
    (asserts! (<= ir-slope-2-val MAX-IR-PARAM) ERR-INVALID-IR-PARAMS)
    (asserts! (<= base-ir-val MAX-IR-PARAM) ERR-INVALID-IR-PARAMS)
    (print {
        old-ir-slope-1: (var-get ir-slope-1),
        new-ir-slope-1: ir-slope-1-val,
        old-ir-slope-2: (var-get ir-slope-2),
        new-ir-slope-2: ir-slope-2-val,
        old-utilization-kink: (var-get utilization-kink),
        new-utilization-kink: utilization-kink-val,
        old-base-ir: (var-get base-ir),
        new-base-ir: base-ir-val,
        user: contract-caller,
        action: "update-ir-params"
    })

    ;; set data-vars
    (var-set ir-slope-1 ir-slope-1-val)
    (var-set ir-slope-2 ir-slope-2-val)
    (var-set utilization-kink utilization-kink-val)
    (var-set base-ir base-ir-val)

    ;; return val
    SUCCESS
))

;; READ-ONLY FUNCTIONS 

;; Accrues interest based on the the last accrued block
;; returns updated lp interest, staked interest, protocol interest, total assets, and last accrued block
(define-read-only (accrue-interest (last-accrued-block-time uint) (lp-open-interest uint) (staked-open-interest uint) (staking-reward-percentage uint) (protocol-open-interest uint) (protocol-reserve-percentage uint) (total-assets uint))
  (let (
    (percentages-check (asserts!
      (and (<= protocol-reserve-percentage one-8) (<= staking-reward-percentage one-8))
      ERR-INVALID-PERCENTAGE))
    (time-now (+ (unwrap-panic (get-stacks-block-info? time (- stacks-block-height u1))) STACKS_BLOCK_TIME))
    (elapsed-block-time (if (> time-now last-accrued-block-time) (- time-now last-accrued-block-time) u0))
    (premature-return (asserts!
      (not (or (is-eq u0 elapsed-block-time) (not (contract-call? .state-v1 is-interest-accrual-enabled))))
      (ok {
        last-accrued-block-time: last-accrued-block-time,
        lp-open-interest: lp-open-interest,
        protocol-open-interest: protocol-open-interest,
        staked-open-interest: staked-open-interest,
        total-assets: total-assets
      })))
    (lp-and-protocol-interest (try! (checked-add lp-open-interest protocol-open-interest)))
    (open-interest (try! (checked-add lp-and-protocol-interest staked-open-interest)))
    (interest-rate-per-block (try! (get-ir total-assets open-interest)))
    (compounded-interest-rate (try! (compounded-interest interest-rate-per-block elapsed-block-time)))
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

;; total-assets and open-interest are fixed to u8 precision
(define-read-only (utilization-calc (total-assets uint) (open-interest uint))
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

(define-read-only (get-ir (total-assets uint) (open-interest uint))
  (begin
  	(asserts! (var-get is-initialized) ERR-NOT-INITIALIZED)
  	(ok (ir-calc (utilization-calc total-assets open-interest)))
))

(define-read-only (compounded-interest (current-interest-rate uint) (elapsed-block-time uint))
  (begin
    (asserts! (var-get is-initialized) ERR-NOT-INITIALIZED)
    (let ((raw-rt (get-rt-by-block current-interest-rate elapsed-block-time))
          (max-rt (* MAX-TAYLOR-INPUT u4)))
      (let ((rt (if (<= raw-rt max-rt) raw-rt max-rt)))
        (if (<= rt (/ MAX-TAYLOR-INPUT u2))
          (ok (taylor-6 rt))
          (if (<= rt MAX-TAYLOR-INPUT)
            (let ((f (taylor-6 (/ rt u2))))
              (ok (mul f f))
            )
            (if (<= rt (* MAX-TAYLOR-INPUT u2))
              (let ((f (taylor-6 (/ rt u4))))
                (let ((f2 (mul f f)))
                  (ok (mul f2 f2))
                )
              )
              (let ((f0 (taylor-6 (/ rt u8))))
                (let ((f1 (mul f0 f0)))
                  (let ((f2 (mul f1 f1)))
                    (ok (mul f2 f2))
                  )
                )
              )
            )
          )
        )
      )
    )
))

(define-read-only (get-ir-params)
  {
    ir-slope-1: (var-get ir-slope-1),
    ir-slope-2: (var-get ir-slope-2),
    utilization-kink: (var-get utilization-kink),
    base-ir: (var-get base-ir)
})
  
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

(define-read-only (calc-total-interest (ir uint) (open-ir uint))
  (mul-div open-ir (if (>= ir one-12) (- ir one-12) u0) one-12 true)
)

(define-private (interest-util-less-than-kink (util-with-res uint)) 
  (+ (/ (* (var-get ir-slope-1) util-with-res) one-12) (var-get base-ir))
)

(define-private (interest-util-geq-kink (util-with-res uint)) 
  (+ 
    (/
      (+ 
        (* (var-get ir-slope-2) (- util-with-res (var-get utilization-kink))) 
        (* (var-get ir-slope-1) (var-get utilization-kink))
      )
      one-12
    ) 
    (var-get base-ir)
))

(define-private (ir-calc (util-with-res uint))
  (if (is-eq util-with-res u0)
    u0
    (if
      (>= util-with-res (var-get utilization-kink))
        (interest-util-geq-kink util-with-res)
        (interest-util-less-than-kink util-with-res)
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
(define-read-only (get-rt-by-block (rate uint) (elapsed-block-time uint))
  (if (is-eq rate u0)
    u0
    (if (> elapsed-block-time (/ MAX-U128 rate))
      MAX-U128
      (/ (* rate elapsed-block-time) seconds-in-year)
    )
  )
)

;; taylor series expansion to the 6th degree to estimate e^x
(define-read-only (taylor-6 (x uint))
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
