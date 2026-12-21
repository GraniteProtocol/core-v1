// Read-only entry points must return values or response errors, never runtime arithmetic aborts
// for caller-supplied inputs.
import { describe, expect, it } from "vitest";
import { Cl, ClarityType } from "@stacks/transactions";

const accounts = simnet.getAccounts();
const caller = accounts.get("wallet_1")!;

describe("read-only arithmetic guards", () => {
  it("math-v1.calculate-interest-portions clamps inverted debt and zero-debt inputs", () => {
    const inverted = simnet.callReadOnlyFn(
      "math-v1",
      "calculate-interest-portions",
      [Cl.uint(4), Cl.uint(5), Cl.uint(1)],
      caller
    );
    expect(inverted.result.type, "inverted borrowed amount returns ok").toBe(ClarityType.ResponseOk);
    const invertedFields = (inverted.result as any).value.value;
    expect(invertedFields["interest-part"].value, "no negative interest").toBe(0n);
    expect(invertedFields["principal-part"].value, "full payment is principal").toBe(1n);

    const zeroDebt = simnet.callReadOnlyFn(
      "math-v1",
      "calculate-interest-portions",
      [Cl.uint(0), Cl.uint(1), Cl.uint(0)],
      caller
    );
    const zeroFields = (zeroDebt.result as any).value.value;
    expect(zeroFields["interest-part"].value).toBe(0n);
    expect(zeroFields["principal-part"].value).toBe(0n);

    const zeroDebtPositiveRepay = simnet.callReadOnlyFn(
      "math-v1",
      "calculate-interest-portions",
      [Cl.uint(0), Cl.uint(0), Cl.uint(1)],
      caller
    );
    const zeroPositiveFields = (zeroDebtPositiveRepay.result as any).value.value;
    expect(zeroPositiveFields["interest-part"].value, "no interest on zero debt").toBe(0n);
    expect(zeroPositiveFields["principal-part"].value, "payment is principal").toBe(1n);

    const normal = simnet.callReadOnlyFn(
      "math-v1",
      "calculate-interest-portions",
      [Cl.uint(110), Cl.uint(100), Cl.uint(50)],
      caller
    );
    const normalFields = (normal.result as any).value.value;
    expect(normalFields["interest-part"].value, "normal split unchanged").toBe(5n);
    expect(normalFields["principal-part"].value, "normal split unchanged").toBe(45n);
  });

  it("liquidator-v1.liquidate clamps debt below the liquidation collateral value", () => {
    const res = simnet.callReadOnlyFn(
      "liquidator-v1",
      "liquidate",
      [
        Cl.uint(4),
        Cl.uint(5),
        Cl.uint(5),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(1),
        Cl.uint(100_000_000),
        Cl.uint(1),
        Cl.uint(6),
      ],
      caller
    );
    expect(res.result.type, "inverted debt does not abort").toBe(ClarityType.ResponseOk);
    const out = (res.result as any).value.value;
    expect(out["repay-amount"].value, "nothing to repay").toBe(0n);
    expect(out["repayment-info"].value["repay-allowed"].value).toBe(0n);
    expect(out["collateral-to-give"].value, "no collateral seized for a healthy debt").toBe(0n);
  });

  it("liquidator-v1.liquidate rejects impossible liquidation parameters with a response error", () => {
    const equalDiscount = simnet.callReadOnlyFn(
      "liquidator-v1",
      "liquidate",
      [
        Cl.uint(10),
        Cl.uint(0),
        Cl.uint(10),
        Cl.uint(100_000_000),
        Cl.uint(100_000_000),
        Cl.uint(10),
        Cl.uint(100_000_000),
        Cl.uint(0),
        Cl.uint(6),
      ],
      caller
    );
    expect(equalDiscount.result, "discount at SCALE returns u30013").toBeErr(Cl.uint(30013));

    const highLtv = simnet.callReadOnlyFn(
      "liquidator-v1",
      "liquidate",
      [
        Cl.uint(10),
        Cl.uint(0),
        Cl.uint(10),
        Cl.uint(50_000_000),
        Cl.uint(90_000_000),
        Cl.uint(10),
        Cl.uint(100_000_000),
        Cl.uint(10),
        Cl.uint(6),
      ],
      caller
    );
    expect(highLtv.result, "weighted discount/LTV at/above SCALE returns u30013").toBeErr(
      Cl.uint(30013)
    );

    for (const decimals of [19n, 45n, 47n]) {
      const tooDecimals = simnet.callReadOnlyFn(
        "liquidator-v1",
        "liquidate",
        [
          Cl.uint(1),
          Cl.uint(0),
          Cl.uint(1),
          Cl.uint(0),
          Cl.uint(0),
          Cl.uint(1),
          Cl.uint(100_000_000),
          Cl.uint(1),
          Cl.uint(decimals),
        ],
        caller
      );
      expect(tooDecimals.result, `collateral decimals ${decimals} returns u30013`).toBeErr(
        Cl.uint(30013)
      );
    }

    const boundaryOverflow = simnet.callReadOnlyFn(
      "liquidator-v1",
      "liquidate",
      [
        Cl.uint(3093476062917622395121587340289n),
        Cl.uint(0),
        Cl.uint(3402823669209384634633746074317n),
        Cl.uint(10_000_000),
        Cl.uint(0),
        Cl.uint(1),
        Cl.uint(100_000_000),
        Cl.uint(3093476062917622395121587340289n),
        Cl.uint(8),
      ],
      caller
    );
    expect(boundaryOverflow.result, "overflowing collateral-to-give returns u30013").toBeErr(
      Cl.uint(30013)
    );
  });

  it("liquidator-v1.liquidate guards to-fixed with the collateral decimals multiplier", () => {
    const oneE30 = 1_000_000_000_000_000_000_000_000_000_000n;
    const largeArgs = (decimals: bigint) => [
      Cl.uint(oneE30),
      Cl.uint(0),
      Cl.uint(oneE30),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(100_000_000),
      Cl.uint(oneE30),
      Cl.uint(decimals),
    ];

    for (const decimals of [18n, 17n]) {
      const res = simnet.callReadOnlyFn(
        "liquidator-v1",
        "liquidate",
        largeArgs(decimals),
        caller
      );
      expect(res.result, `decimals ${decimals} overflows after scaling, so u30013`).toBeErr(
        Cl.uint(30013)
      );
    }

    for (let decimals = 0n; decimals <= 16n; decimals++) {
      const res = simnet.callReadOnlyFn(
        "liquidator-v1",
        "liquidate",
        largeArgs(decimals),
        caller
      );
      expect(res.result.type, `decimals ${decimals} never aborts`).toBe(ClarityType.ResponseOk);
    }

    const smallDecimals = simnet.callReadOnlyFn(
      "liquidator-v1",
      "liquidate",
      [
        Cl.uint(2_000_000_000_000_000_000_000_000_000_000n),
        Cl.uint(0),
        Cl.uint(2_000_000_000_000_000_000_000_000_000_000n),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(1),
        Cl.uint(2_000_000_000_000_000_000_000_000_000_000n),
        Cl.uint(6),
      ],
      caller
    );
    expect(
      smallDecimals.result.type,
      "a large amount at decimals below the market token decimals stays legal"
    ).toBe(ClarityType.ResponseOk);

    const zeroRepay = simnet.callReadOnlyFn(
      "liquidator-v1",
      "liquidate",
      [
        Cl.uint(1),
        Cl.uint(0),
        Cl.uint(1),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(1),
        Cl.uint(100_000_000),
        Cl.uint(0),
        Cl.uint(45),
      ],
      caller
    );
    expect(zeroRepay.result, "out-of-range decimals rejected on the zero-repay branch").toBeErr(
      Cl.uint(30013)
    );
  });

  it("math-v1.calculate-interest-portions matches the exact ceiling over a deterministic spread", () => {
    const explicit: Array<[bigint, bigint, bigint, bigint]> = [
      [20_000_000_000_000_000_000n, 0n, 20_000_000_000_000_000_000n, 20_000_000_000_000_000_000n],
      [200_000_000_000_000_000_000n, 100_000_000_000_000_000_000n, 200_000_000_000_000_000_000n, 100_000_000_000_000_000_000n],
      [20_000_000_000_000_000_000n, 1n, 19_999_999_999_999_999_999n, 19_999_999_999_999_999_999n],
    ];
    for (const [debt, borrowed, repay, expectedInterest] of explicit) {
      const res = simnet.callReadOnlyFn(
        "math-v1",
        "calculate-interest-portions",
        [Cl.uint(debt), Cl.uint(borrowed), Cl.uint(repay)],
        caller
      ).result as any;
      expect(res.type, `explicit case debt=${debt} returns ok`).toBe(ClarityType.ResponseOk);
      expect(res.value.value["interest-part"].value, `explicit interest debt=${debt}`).toBe(
        expectedInterest
      );
      expect(res.value.value["principal-part"].value, `explicit principal debt=${debt}`).toBe(
        repay - expectedInterest
      );
    }
    let seed = 12345678901234567890n;
    const MASK = (1n << 128n) - 1n;
    const next = () => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) & MASK;
      return seed;
    };
    for (let i = 0; i < 40; i++) {
      const debt = (next() % MASK) + 1n;
      const borrowed = next() % (debt + 1n);
      const repay = next() % (MASK + 1n);
      const accrued = debt - borrowed;
      const interest = accrued === 0n ? 0n : (accrued * repay + debt - 1n) / debt;
      const res = simnet.callReadOnlyFn(
        "math-v1",
        "calculate-interest-portions",
        [Cl.uint(debt), Cl.uint(borrowed), Cl.uint(repay)],
        caller
      ).result as any;
      expect(res.type, `case ${i} returns ok`).toBe(ClarityType.ResponseOk);
      const fields = res.value.value;
      expect(fields["interest-part"].value, `interest case ${i}`).toBe(interest);
      expect(fields["principal-part"].value, `principal case ${i}`).toBe(repay - interest);
    }
  });
});
