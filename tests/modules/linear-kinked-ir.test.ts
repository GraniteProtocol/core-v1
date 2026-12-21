import { beforeEach, describe, expect, it } from "vitest";
import { Cl } from "@stacks/transactions";
import { state_set_governance_contract } from "../utils";

const accounts = simnet.getAccounts();
const deployer = accounts.get("deployer")!;
const address1 = accounts.get("wallet_1")!;

describe("linear kinked interest rate module update-ir-params tests", () => {
  it("calling update-ir-params once correctly working", () => {
    const slope1 = Cl.uint(750000000000); // 0.75
    const slope2 = Cl.uint(1500000000000); // 1.5
    const utilizationKink = Cl.uint(700000000000); // 0.7
    const baseIR = Cl.uint(5000000000); // 0.5%

    const constructorArgs = [slope1, slope2, utilizationKink, baseIR];
    const init = simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      constructorArgs,
      deployer
    );
    const res = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "get-ir-params",
      [],
      address1
    );
    const returnedBaseIR = res.result.value["base-ir"];
    expect(init.result).toBeOk(Cl.bool(true)); // SUCCESS code

    expect(returnedBaseIR).toStrictEqual(baseIR);
  });

  it("calling update-ir-params with invalid utilisation kink", () => {
    const slope1 = Cl.uint(750000000000); // 0.75
    const slope2 = Cl.uint(1500000000000); // 1.5
    const utilizationKink = Cl.uint(1000000000000); // 1
    const baseIR = Cl.uint(5000000000); // 0.5%

    const constructorArgs = [slope1, slope2, utilizationKink, baseIR];
    const init = simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      constructorArgs,
      deployer
    );
    expect(init.result).toBeErr(Cl.uint(70004));
  });

  it("calling update-ir-params from non launch prinicipal should fail as expected", () => {
    const slope1 = Cl.uint(750000000000); // 0.75
    const slope2 = Cl.uint(1500000000000); // 1.5
    const utilizationKink = Cl.uint(700000000000); // 0.7
    const baseIR = Cl.uint(5000000000); // 0.5%

    const constructorArgs = [slope1, slope2, utilizationKink, baseIR];
    const init = simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      constructorArgs,
      address1
    );

    expect(init.result).toBeErr(Cl.uint(70001)); // FAILURE code
  });

  it("calling update-ir-params twice failing as expected", () => {
    const slope1 = Cl.uint(750000000000); // 0.75
    const slope2 = Cl.uint(1500000000000); // 1.5
    const utilizationKink = Cl.uint(700000000000); // 0.7
    const baseIR = Cl.uint(5000000000); // 0.5%

    const constructorArgs = [slope1, slope2, utilizationKink, baseIR];
    let init = simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      constructorArgs,
      deployer
    );
    expect(init.result).toBeOk(Cl.bool(true)); // SUCCESS code

    state_set_governance_contract(deployer);

    init = simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      constructorArgs,
      deployer
    );
    expect(init.result).toBeErr(Cl.uint(70000)); // FAILURE code
  });
});

describe("linear kinked interest rate module tests", () => {
  beforeEach(() => {
    simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      [
        Cl.uint(750000000000), // 0.75
        Cl.uint(1500000000000), // 1.5
        Cl.uint(700000000000), // 0.7
        Cl.uint(5000000000), // 0.5%
      ],
      deployer
    );
  });

  it("utilization with zero total-assets returns 0 (H-2 div-by-zero guard)", () => {
    const totalAssets = Cl.uint(0);
    const openInterest = Cl.uint(1000);

    const args = [totalAssets, openInterest];
    const ur = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "utilization-calc",
      args,
      address1
    );

    expect(ur.result).toStrictEqual(Cl.uint(0));
  });

  it("utilization should be 0 when 0 open interest", () => {
    const totalAssets = Cl.uint(50000000000); // 500 * 10^8 = 500 usd
    const openInterest = Cl.uint(0);

    const args = [totalAssets, openInterest];
    const ur = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "utilization-calc",
      args,
      address1
    );

    expect(ur.result).toStrictEqual(Cl.uint(0));
  });

  it("utilization should be 100 when open interest is equal to total assets", () => {
    const totalAssets = Cl.uint(50000000000); // 500 * 10^8 = 500 usd
    const openInterest = Cl.uint(50000000000); // 500 * 10^8 = 500 usd

    const args = [totalAssets, openInterest];
    const ur = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "utilization-calc",
      args,
      address1
    );

    expect(ur.result).toStrictEqual(Cl.uint(1000000000000)); // 100 ^ 10^12
  });

  it("utilization should be more than 100 when open interest is greater than total assets", () => {
    const totalAssets = Cl.uint(50000000000); // 500 * 10^8 = 500 usd
    const openInterest = Cl.uint(70000000000); // 700 * 10^8 = 700 usd

    const args = [totalAssets, openInterest];
    const ur = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "utilization-calc",
      args,
      address1
    );

    expect(ur.result).toStrictEqual(Cl.uint(1400000000000)); // 140 ^ 10^12
  });

  it("interest rate with 0 utilization should be zero ir", () => {
    const totalAssets = Cl.uint(50000000000); // 500 * 10^8 = 500 usd
    const openInterest = Cl.uint(0);

    const args = [totalAssets, openInterest];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "get-ir",
      args,
      address1
    );

    expect(IR.result).toBeOk(Cl.uint(0));
  });

  it("interest rate with 100 utilization", () => {
    const totalAssets = Cl.uint(50000000000); // 500 * 10^8 = 500 usd
    const openInterest = Cl.uint(50000000000); // 500 usd

    // utilisation rate
    const args = [totalAssets, openInterest];
    const ur = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "utilization-calc",
      args,
      address1
    );
    expect(ur.result).toStrictEqual(Cl.uint(1000000000000)); // 100% = utilisation-kink

    // ((slope-1 * utilisation-kink) + (slope-2 * (utlisation - utilisation-kink))) + base_ir = ((0.75 * 0.7) + (1.5 * 0.3)) + (0.5%/100) = 0.97 * 10^12
    const interestRateArgs = [totalAssets, openInterest];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "get-ir",
      interestRateArgs,
      address1
    );
    expect(IR.result).toBeOk(Cl.uint(980000000000));
  });

  it("interest rate above 100 utilization", () => {
    const totalAssets = Cl.uint(50000000000); // 500 * 10^8 = 500 usd
    const openInterest = Cl.uint(70000000000); // 700 usd

    // utilisation rate
    const args = [totalAssets, openInterest];
    const ur = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "utilization-calc",
      args,
      address1
    );
    expect(ur.result).toStrictEqual(Cl.uint(1400000000000)); // 140% = utilisation-kink

    // ((slope-1 * utilisation-kink) + (slope-2 * (utlisation - utilisation-kink))) + base_ir = ((0.75 * 0.7) + (1.5 * 0.7)) + (0.5%/100) = 0.97 * 10^12
    const interestRateArgs = [totalAssets, openInterest];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "get-ir",
      interestRateArgs,
      address1
    );
    expect(IR.result).toBeOk(Cl.uint(1580000000000));
  });

  it("interest rate for utilization below kink percent correctly working", () => {
    const totalAssets = Cl.uint(50000000000); // 500 * 10^8 = 500 usd
    const openInterest = Cl.uint(34000000000); // 340 usd

    // utilisation rate
    const args = [totalAssets, openInterest];
    const ur = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "utilization-calc",
      args,
      address1
    );
    expect(ur.result).toStrictEqual(Cl.uint(680000000000)); // 68%

    const interestRateArgs = [totalAssets, openInterest];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "get-ir",
      interestRateArgs,
      address1
    );

    // (slope-1 * utilisation) + base_ir = (0.75 * 0.68) + (0.5%/100) = 0.515 * 10^12
    expect(IR.result).toBeOk(Cl.uint(515000000000));
  });

  it("interest rate for utilization equal to kink percent correctly working", () => {
    const totalAssets = Cl.uint(50000000000); // 500 * 10^8 = 500 usd
    const openInterest = Cl.uint(35000000000); // 350 usd

    // utilisation rate
    const args = [totalAssets, openInterest];
    const ur = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "utilization-calc",
      args,
      address1
    );
    expect(ur.result).toStrictEqual(Cl.uint(700000000000)); // 70% = utilisation-kink

    // ((slope-1 * utilisation-kink) + (slope-2 * (utlisation - utilisation-kink))) + base_ir = ((0.75 * 0.7) + (1.5 * 0)) + (0.5%/100) = 0.53 * 10^12
    const interestRateArgs = [totalAssets, openInterest];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "get-ir",
      interestRateArgs,
      address1
    );
    expect(IR.result).toBeOk(Cl.uint(530000000000));
  });

  it("interest rate for utilization above kink percent correctly working", () => {
    const totalAssets = Cl.uint(50000000000); // 500 * 10^8 = 500 usd
    const openInterest = Cl.uint(40000000000); // 400 usd

    // utilisation rate
    const args = [totalAssets, openInterest];
    const ur = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "utilization-calc",
      args,
      address1
    );
    expect(ur.result).toStrictEqual(Cl.uint(800000000000)); // 80% = utilisation-kink

    // ((slope-1 * utilisation-kink) + (slope-2 * (utlisation - utilisation-kink))) + base_ir = ((0.75 * 0.7) + (1.5 * 0.1)) + (0.5%/100) = 0.68 * 10^12
    const interestRateArgs = [totalAssets, openInterest];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "get-ir",
      interestRateArgs,
      address1
    );
    expect(IR.result).toBeOk(Cl.uint(680000000000));
  });

  it("calculate interest accrual with no elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(0);

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // 1*(1 + 0.15/31,536,000)^(31,536,000*(0/31,536,000)) = 100000000
    expect(IR.result).toBeOk(Cl.uint(1000000000000));
  });

  it("calculate interest accrual with one elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(6); // 6 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // ((1 + (0.15/365/24/60/60))^(6)) * 10^8 = 10,00,00,002.8538813125
    expect(IR.result).toBeOk(Cl.uint(1000000028538));
  });

  it("calculate interest accrual with 10 elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(60); // 60 seconds
    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // ((1 + (0.15/365/24/60/60))^(60)) * 10^8 = 10,00,00,028.5388167898
    expect(IR.result).toBeOk(Cl.uint(1000000285388));
  });

  it("calculate interest accrual with 100 elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(600); // 600 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // (((1 + (0.15/365/24/60/60))^(600)) - 1) * 100 = 0.0002853885344%
    // ((1 + (0.15/365/24/60/60))^(600)) * 10^8 = 10,00,00,285.3885344075
    expect(IR.result).toBeOk(Cl.uint(1000002853885));
  });

  it("calculate interest accrual with 500 elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(3000); // 3000 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // (((1 + (0.15/365/24/60/60))^(3000)) - 1) * 100 = 0.001426950817%
    // ((1 + (0.15/365/24/60/60))^(3000)) * 10^8 = 10,00,01,426.9508167221
    expect(IR.result).toBeOk(Cl.uint(1000014269508));
  });

  it("calculate interest accrual with 1000 elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(6000); // 6000 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // (((1 + (0.15/365/24/60/60))^(6000)) - 1) * 100 = 0.002853921995%
    // ((1 + (0.15/365/24/60/60))^(6000)) * 10^8 = 10,00,02,853.9219953306
    expect(IR.result).toBeOk(Cl.uint(1000028539219));
  });

  it("calculate interest accrual with 5000 elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(30000); // 30,000 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // (((1 + (0.15/365/24/60/60))^(30000)) - 1) * 100 = 0.01427042449%
    // ((1 + (0.15/365/24/60/60))^(30000)) * 10^8 = 10,00,14,270.4244869736
    expect(IR.result).toBeOk(Cl.uint(1000142704244));
  });

  it("calculate interest accrual with 10000 elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(60000); // 60,000 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // (((1 + (0.15/365/24/60/60))^(60000)) - 1) * 100 = 0.02854288542%
    // ((1 + (0.15/365/24/60/60))^(60000)) * 10^8 = 10,00,28,542.8854240976
    expect(IR.result).toBeOk(Cl.uint(1000285428854));
  });

  it("calculate interest accrual with 50000 elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(300000); // 3,00,000 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // (((1 + (0.15/365/24/60/60))^(300000)) - 1) * 100 = 0.14279592%
    // ((1 + (0.15/365/24/60/60))^(300000)) * 10^8 = 10,01,42,795.9200084235
    expect(IR.result).toBeOk(Cl.uint(1001427959203));
  });

  it("calculate interest accrual with 100000 elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(600000); // 6,00,000 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // (((1 + (0.15/365/24/60/60))^(600000)) - 1) * 100 = 0.2857957468%
    // ((1 + (0.15/365/24/60/60))^(600000)) * 10^8 = 10,02,85,795.7467645575
    expect(IR.result).toBeOk(Cl.uint(1002857957474));
  });

  it("calculate interest accrual with 1000000 elapsed blocks", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(6000000); // 60,00,000 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // (((1 + (0.15/365/24/60/60))^(6000000)) - 1) * 100 = 2.8949946403%
    // ((1 + (0.15/365/24/60/60))^(6000000)) * 10^8 = 10,28,94,994.6403122908
    expect(IR.result).toBeOk(Cl.uint(1028949946474));
  });

  it("calculate interest accrual with 26,28,000 elapsed blocks, 6 months", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(15768000); // 1,57,68,000 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // (((1 + (0.15/365/24/60/60))^(15768000)) - 1) * 100 = 7.7884150692%
    // ((1 + (0.15/365/24/60/60))^(15768000)) * 10^8 = 10,77,88,415.06923719489
    expect(IR.result).toBeOk(Cl.uint(1077884150881));
  });

  it("calculate interest accrual with 52,56,000 elapsed blocks, 1 year, APY", () => {
    const ir = Cl.uint(150000000000); // 15%
    const elapsedBlockTime = Cl.uint(31536000); // 3,15,36,000 seconds

    const args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );

    // (((1 + (0.15/365/24/60/60))^(31536000)) - 1) * 100 = 16.1834242314%
    // ((1 + (0.15/365/24/60/60))^(31536000)) * 10^8 = 11,61,83,424.2313816
    expect(IR.result).toBeOk(Cl.uint(1161834242383));
  });

  it("minimum interest rate for 1 block to acrcue", () => {
    const ir = Cl.uint(5000000000); // 0.5%
    const elapsedBlockTime = Cl.uint(6); // 6 seconds

    let args = [ir, elapsedBlockTime];
    const IR = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      args,
      address1
    );
    expect(IR.result).toBeOk(Cl.uint(1000000000951));

    const open_ir = Cl.uint(100000000); // 1 USDC
    args = [Cl.uint(IR.result.value.value), open_ir];
    const interestFactor = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "calc-total-interest",
      args,
      address1
    );
    expect(interestFactor.result).toBeOk(Cl.uint(1));
  });
});

describe("linear kinked interest rate window tests", () => {
  beforeEach(() => {
    simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      [
        Cl.uint(750000000000), // 0.75
        Cl.uint(1500000000000), // 1.5
        Cl.uint(700000000000), // 0.7
        Cl.uint(5000000000), // 0.5%
      ],
      deployer
    );
  });

  it("Max accrual windows for 10,000% APR", () => {
    const ir = Cl.uint(100000000000000); // 10,000%

    let elapsedBlocks = 1;
    for (let index = 0; ; index++) {
      elapsedBlocks += elapsedBlocks * 10;
      try {
        let args = [ir, Cl.uint(elapsedBlocks)];
        const IR = simnet.callReadOnlyFn(
          "linear-kinked-ir-v1",
          "compounded-interest",
          args,
          address1
        );

        const open_ir = Cl.uint(9900000000000000000n); // 99,00,00,00,000.00000000 USDC
        args = [Cl.uint(IR.result.value.value), open_ir];
        simnet.callReadOnlyFn(
          "linear-kinked-ir-v1",
          "calc-total-interest",
          args,
          address1
        );
      } catch (err) {
        console.log("Failed to accrue interest for window: ", elapsedBlocks);
        break;
      }
    }
  });

  it("Max accrual windows for 100,000% APR", () => {
    const ir = Cl.uint(1000000000000000); // 100,000%

    let elapsedBlocks = 1;
    for (let index = 0; ; index++) {
      elapsedBlocks += elapsedBlocks * 10;
      try {
        let args = [ir, Cl.uint(elapsedBlocks)];
        const IR = simnet.callReadOnlyFn(
          "linear-kinked-ir-v1",
          "compounded-interest",
          args,
          address1
        );

        const open_ir = Cl.uint(9900000000000000000n); // 99,00,00,00,000.00000000 USDC
        args = [Cl.uint(IR.result.value.value), open_ir];
        simnet.callReadOnlyFn(
          "linear-kinked-ir-v1",
          "calc-total-interest",
          args,
          address1
        );
      } catch (err) {
        console.log("Failed to accrue interest for window: ", elapsedBlocks);
        break;
      }
    }
  });

  it("compounds rt above the old Taylor guard with chunked squaring", () => {
    // Rate 4e12 (12-fixed) over one year gives rt = 4e12, twice the old 2e12 guard.
    const res = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      [Cl.uint(4000000000000), Cl.uint(31536000)],
      address1
    ).result as any;
    expect(res.type, "rt above the old guard still compounds").toBe("ok");
    const factor = res.value.value as bigint;
    expect(factor, "e^4 rounded by the Taylor chunks").toBeGreaterThan(54000000000000n);
    expect(factor, "e^4 rounded by the Taylor chunks").toBeLessThan(55200000000000n);
  });

  it("compounds rt in the third branch (4e12 < rt <= 8e12)", () => {
    const res = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      [Cl.uint(6000000000000), Cl.uint(31536000)],
      address1
    ).result as any;
    expect(res.type, "rt = 6e12 still compounds").toBe("ok");
    const factor = res.value.value as bigint;
    expect(factor, "e^6 rounded by the Taylor chunks").toBeGreaterThan(400000000000000n);
    expect(factor, "e^6 rounded by the Taylor chunks").toBeLessThan(408000000000000n);
  });

  it("keeps adjacent rt values continuous across the chunk boundaries", () => {
    const boundaries = [1_000_000_000_000n, 2_000_000_000_000n, 4_000_000_000_000n, 8_000_000_000_000n];
    const read = (rate: bigint): bigint => {
      const res = simnet.callReadOnlyFn(
        "linear-kinked-ir-v1",
        "compounded-interest",
        [Cl.uint(rate), Cl.uint(31536000)],
        address1
      ).result as any;
      expect(res.type, `rate ${rate} compounds`).toBe("ok");
      return res.value.value as bigint;
    };
    for (const boundary of boundaries) {
      const below = read(boundary - 1n);
      const at = read(boundary);
      const above = read(boundary + 1n);
      const diffBelow = below > at ? below - at : at - below;
      const diffAbove = above > at ? above - at : at - above;
      expect(diffBelow * 1000n, `relative change below ${boundary} <= 0.1%`).toBeLessThanOrEqual(
        at
      );
      expect(diffAbove * 1000n, `relative change above ${boundary} <= 0.1%`).toBeLessThanOrEqual(
        at
      );
    }
    const capped = read(8_000_000_000_000n);
    expect(read(8_000_000_000_000n + 1n), "rt above the cap saturates").toBe(capped);
    expect(capped, "saturation is e^8").toBeGreaterThan(2_950_000_000_000_000n);
    expect(capped, "saturation is e^8").toBeLessThan(3_010_000_000_000_000n);
  });

  it("saturates instead of erroring for an extreme elapsed window", () => {
    const res = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      [Cl.uint(100000000000000), Cl.uint(3153600000)],
      address1
    ).result as any;
    expect(res.type, "extreme elapsed saturates rather than bricking accrual").toBe("ok");
    expect(res.value.value as bigint).toBeGreaterThan(2_950_000_000_000_000n);
    expect(res.value.value as bigint).toBeLessThan(3_010_000_000_000_000n);
  });

  it("computes total interest without an intermediate overflow and errors when unrepresentable", () => {
    const large = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "calc-total-interest",
      [Cl.uint(3000000000000000), Cl.uint(100000000000000000000000000n)],
      address1
    );
    expect(large.result.type, "representable product avoids u128 intermediate overflow").toBe(
      "ok"
    );
    expect((large.result as any).value.value as bigint).toBeGreaterThan(0n);

    const largeFactor = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "calc-total-interest",
      [Cl.uint(340282366920938463463374607431768211455n), Cl.uint(2)],
      address1
    ).result as any;
    expect(largeFactor.type, "large factor with small open interest is representable").toBe("ok");
    expect(largeFactor.value.value as bigint).toBe(680564733841876926926749213n);

    const unrepresentable = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "calc-total-interest",
      [Cl.uint(3000000000000000), Cl.uint(1000000000000000000000000000000000000n)],
      address1
    );
    expect(unrepresentable.result, "unrepresentable total interest returns a handled error").toBeErr(
      Cl.uint(70007)
    );
  });

  it("utility mirror compounds past the old Taylor guard and saturates", () => {
    const accrue = (base: bigint, elapsed: bigint) =>
      simnet.callReadOnlyFn(
        "linear-linked-ir-utility",
        "accrue-interest",
        [
          Cl.uint(0),
          Cl.uint(1),
          Cl.uint(0),
          Cl.uint(0),
          Cl.uint(0),
          Cl.uint(0),
          Cl.uint(100000000),
          Cl.uint(elapsed),
          Cl.uint(0),
          Cl.uint(0),
          Cl.uint(0),
          Cl.uint(base),
        ],
        address1
      );
    const aboveGuard = accrue(4000000000000n, 31536000n);
    expect(aboveGuard.result.type, "utility accrues past the old Taylor guard").toBe("ok");
    const aboveState = (aboveGuard.result as any).value.value;
    expect(
      aboveState["lp-open-interest"].value as bigint,
      "utility interest accrued beyond the old guard"
    ).toBeGreaterThan(1n);
    const saturated = accrue(100000000000000n, 31536000n);
    expect(saturated.result.type, "utility saturates instead of zeroing").toBe("ok");
    expect(
      (saturated.result as any).value.value["lp-open-interest"].value as bigint,
      "utility saturated interest is positive"
    ).toBeGreaterThan(1000n);
  });

  it("compounded-interest saturates when rate times elapsed would overflow", () => {
    const extreme = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      [Cl.uint(340282366920938463463374607431768211455n), Cl.uint(2)],
      address1
    ).result as any;
    const atCap = simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "compounded-interest",
      [Cl.uint(8000000000000), Cl.uint(31536000)],
      address1
    ).result as any;
    expect(extreme.type, "extreme rate*elapsed saturates instead of aborting").toBe("ok");
    expect(atCap.type).toBe("ok");
    expect(extreme.value.value, "extreme rt lands on the saturation factor").toBe(
      atCap.value.value
    );
  });

  it("utility accrual rejects invalid percentages and out-of-bound IR params", () => {
    const baseArgs = [
      Cl.uint(0),
      Cl.uint(1),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(100000000),
      Cl.uint(31536000),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(0),
    ];
    const badPctArgs = baseArgs.slice();
    badPctArgs[5] = Cl.uint(200000000);
    const badPct = simnet.callReadOnlyFn(
      "linear-linked-ir-utility",
      "accrue-interest",
      badPctArgs,
      address1
    );
    expect(badPct.result, "reserve percentage above one-8 returns u70008").toBeErr(Cl.uint(70008));

    const badParamArgs = baseArgs.slice();
    badParamArgs[8] = Cl.uint(100000000000001);
    const badParam = simnet.callReadOnlyFn(
      "linear-linked-ir-utility",
      "accrue-interest",
      badParamArgs,
      address1
    );
    expect(badParam.result, "IR slope above MAX-IR-PARAM returns u70009").toBeErr(Cl.uint(70009));

    const reserveAtBoundary = baseArgs.slice();
    reserveAtBoundary[5] = Cl.uint(100000000);
    expect(
      simnet.callReadOnlyFn("linear-linked-ir-utility", "accrue-interest", reserveAtBoundary, address1)
        .result.type,
      "reserve percentage at one-8 is accepted"
    ).toBe("ok");

    const stakingAtBoundary = baseArgs.slice();
    stakingAtBoundary[3] = Cl.uint(100000000);
    expect(
      simnet.callReadOnlyFn("linear-linked-ir-utility", "accrue-interest", stakingAtBoundary, address1)
        .result.type,
      "staking reward percentage at one-8 is accepted"
    ).toBe("ok");
  });

  it("v1 accrual rejects percentages above one-8 with u70008", () => {
    const baseArgs = [
      Cl.uint(0),
      Cl.uint(1),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(0),
      Cl.uint(100000000),
    ];
    const badStaking = baseArgs.slice();
    badStaking[3] = Cl.uint(100000001);
    expect(
      simnet.callReadOnlyFn("linear-kinked-ir-v1", "accrue-interest", badStaking, address1).result,
      "staking reward percentage above one-8 returns u70008"
    ).toBeErr(Cl.uint(70008));

    const badReserve = baseArgs.slice();
    badReserve[5] = Cl.uint(200000000);
    expect(
      simnet.callReadOnlyFn("linear-kinked-ir-v1", "accrue-interest", badReserve, address1).result,
      "protocol reserve percentage above one-8 returns u70008"
    ).toBeErr(Cl.uint(70008));

    const stakingAtBoundary = baseArgs.slice();
    stakingAtBoundary[3] = Cl.uint(100000000);
    expect(
      simnet.callReadOnlyFn("linear-kinked-ir-v1", "accrue-interest", stakingAtBoundary, address1)
        .result.type,
      "staking reward percentage at one-8 is accepted"
    ).toBe("ok");

    const reserveAtBoundary = baseArgs.slice();
    reserveAtBoundary[5] = Cl.uint(100000000);
    expect(
      simnet.callReadOnlyFn("linear-kinked-ir-v1", "accrue-interest", reserveAtBoundary, address1)
        .result.type,
      "protocol reserve percentage at one-8 is accepted"
    ).toBe("ok");
  });

  it("utility clamps utilization for huge open interest and handles unrepresentable additions", () => {
    const hugeOpen = simnet.callReadOnlyFn(
      "linear-linked-ir-utility",
      "accrue-interest",
      [
        Cl.uint(0),
        Cl.uint(400000000000000000000000000n),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(1000000000000000000000000000n),
        Cl.uint(31536000),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(0),
      ],
      address1
    );
    expect(hugeOpen.result.type, "huge open interest clamps utilization instead of aborting").toBe(
      "ok"
    );
    expect(
      (hugeOpen.result as any).value.value["lp-open-interest"].value as bigint,
      "zero-rate accrual leaves open interest unchanged"
    ).toBe(400000000000000000000000000n);

    const overflowAdd = simnet.callReadOnlyFn(
      "linear-linked-ir-utility",
      "accrue-interest",
      [
        Cl.uint(0),
        Cl.uint(340282366920938463463374607n),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(340282366920938463463374607000000000000n),
        Cl.uint(31536000),
        Cl.uint(0),
        Cl.uint(0),
        Cl.uint(999999999999),
        Cl.uint(100000000000000),
      ],
      address1
    );
    expect(overflowAdd.result, "unrepresentable total-assets addition returns u70007").toBeErr(
      Cl.uint(70007)
    );
  });
});

describe("linear kinked interest rate utilization exactness tests", () => {
  const maxU128 = 340282366920938463463374607431768211455n;
  const one12 = 1000000000000n;
  const maxUtilization = 10000000000000n;
  const threshold = maxU128 / one12;

  beforeEach(() => {
    simnet.callPublicFn(
      "linear-kinked-ir-v1",
      "update-ir-params",
      [
        Cl.uint(750000000000), // 0.75
        Cl.uint(1500000000000), // 1.5
        Cl.uint(700000000000), // 0.7
        Cl.uint(5000000000), // 0.5%
      ],
      deployer
    );
  });

  const utilization = (total: bigint, open: bigint) =>
    simnet.callReadOnlyFn(
      "linear-kinked-ir-v1",
      "utilization-calc",
      [Cl.uint(total), Cl.uint(open)],
      address1
    ).result;

  it("computes utilization exactly when open interest exceeds MAX_U128 / one-12", () => {
    expect(
      utilization(10n ** 27n, 4n * 10n ** 26n),
      "(1e27, 4e26) is 40%"
    ).toStrictEqual(Cl.uint(400000000000n));
    expect(
      utilization(10n ** 30n, 4n * 10n ** 26n),
      "(1e30, 4e26) is 0 with 12-digit precision truncated from 4e-4"
    ).toStrictEqual(Cl.uint(400000000n));
    expect(
      utilization(10n ** 30n, 10n * 10n ** 30n),
      "(1e30, 1e31) caps at MAX-UTILIZATION"
    ).toStrictEqual(Cl.uint(10000000000000n));
    expect(
      utilization(10n ** 30n, 10n * 10n ** 30n - 1n),
      "just below the cap is MAX-UTILIZATION - 1"
    ).toStrictEqual(Cl.uint(9999999999999n));
    expect(
      utilization(maxU128, maxU128),
      "equal max values are 100%"
    ).toStrictEqual(Cl.uint(1000000000000n));
    expect(
      utilization(maxU128, maxU128 - 1n),
      "one below max is 100% - 1 unit at 12-fixed"
    ).toStrictEqual(Cl.uint(999999999999n));
    expect(utilization(maxU128, threshold), "threshold value on fast path").toStrictEqual(
      Cl.uint(0n)
    );
    expect(utilization(maxU128, threshold + 1n), "threshold + 1 on long-division path").toStrictEqual(
      Cl.uint(1n)
    );
  });

  it("matches floor(open * 10^12 / total) capped at 10^13 across a seeded spread", () => {
    let state = 0x12345678 >>> 0;
    const next32 = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (t ^ (t >>> 14)) >>> 0;
    };
    const rand128 = () =>
      (BigInt(next32()) << 96n) |
      (BigInt(next32()) << 64n) |
      (BigInt(next32()) << 32n) |
      BigInt(next32());

    const cases: Array<[bigint, bigint]> = [];
    for (let i = 0; i < 10; i++) {
      const total = (rand128() % maxU128) + 1n;
      const open = rand128() % (threshold + 1n);
      cases.push([total, open]);
    }
    for (let i = 0; i < 10; i++) {
      const total = (rand128() % (maxU128 / 10n - threshold / 10n)) + threshold / 10n + 1n;
      const upper = 10n * total - 1n;
      const open = threshold + 1n + (rand128() % (upper - threshold));
      cases.push([total, open]);
    }
    for (let i = 0; i < 10; i++) {
      const total = (rand128() % (maxU128 / 10n)) + 1n;
      const low = 10n * total;
      const open = low + (rand128() % (maxU128 - low + 1n));
      cases.push([total, open]);
    }

    expect(cases.length, "spread size").toBe(30);
    for (const [total, open] of cases) {
      const raw = (open * one12) / total;
      const expected = raw > maxUtilization ? maxUtilization : raw;
      const actual = utilization(total, open);
      expect(actual, `total=${total} open=${open}`).toStrictEqual(Cl.uint(expected));
    }
  });

  it("get-ir agrees at equal utilization below and above the overflow threshold", () => {
    const rateFor = (total: bigint, open: bigint) =>
      simnet.callReadOnlyFn(
        "linear-kinked-ir-v1",
        "get-ir",
        [Cl.uint(total), Cl.uint(open)],
        address1
      ).result;

    const big40 = rateFor(10n ** 27n, 4n * 10n ** 26n);
    const small40 = rateFor(10n ** 18n, 4n * 10n ** 17n);
    expect(big40, "40% utilization matches across the threshold").toStrictEqual(small40);
    expect(big40).toBeOk(Cl.uint(305000000000n));

    const bigTiny = rateFor(10n ** 30n, 4n * 10n ** 26n);
    const smallTiny = rateFor(10n ** 18n, 4n * 10n ** 14n);
    expect(bigTiny, "0.04% utilization matches across the threshold").toStrictEqual(smallTiny);
    expect(bigTiny).toBeOk(Cl.uint(5300000000n));
  });

  it("utility accrue-interest computes the same rate at equal utilization for huge totals", () => {
    const accrue = (total: bigint, open: bigint) => {
      const res = simnet.callReadOnlyFn(
        "linear-linked-ir-utility",
        "accrue-interest",
        [
          Cl.uint(0),
          Cl.uint(open),
          Cl.uint(0),
          Cl.uint(0),
          Cl.uint(0),
          Cl.uint(0),
          Cl.uint(total),
          Cl.uint(31536000),
          Cl.uint(750000000000),
          Cl.uint(1500000000000),
          Cl.uint(700000000000),
          Cl.uint(5000000000),
        ],
        address1
      ).result as any;
      expect(res.type, "accrual succeeds").toBe("ok");
      return (res.value.value["lp-open-interest"].value as bigint) - open;
    };

    const smallDelta = accrue(10n ** 18n, 4n * 10n ** 17n);
    const bigDelta = accrue(10n ** 27n, 4n * 10n ** 26n);

    expect(smallDelta, "small accrual grows").toBeGreaterThan(0n);
    expect(bigDelta).toBeGreaterThanOrEqual(smallDelta * 1_000_000_000n);
    expect(bigDelta).toBeLessThanOrEqual(smallDelta * 1_000_000_000n + 999_999_999n);
  });
});
