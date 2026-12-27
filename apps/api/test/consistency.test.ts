import { describe, expect, it } from "vitest";
import { availableStock, calculateMerchantSplit, calculateMultiMerchantSplits, calculateRefundReversal, reconcileBalance, validatePurchaseReturn, validateReceiving, planSplitPosting, planRefundReversal, summarizeFinance } from "../src/consistency-service.js";

describe("Milestone1一致性", () => {
  it("多商家分别分账且合计一致", () => {
    const r = calculateMultiMerchantSplits([
      { merchantName: "商家A", totalMinor: 10000, costMinor: 3000 },
      { merchantName: "商家B", totalMinor: 5000, costMinor: 1000 },
    ]);
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ platformMinor: 1000, branchMinor: 2000, merchantMinor: 4000, status: "PENDING" });
    expect(r[1].platformMinor + r[1].branchMinor + r[1].merchantMinor + r[1].costMinor).toBe(5000);
  });
  it("估算成本明确标记且禁止最终结算，缺成本不默认0", () => {
    expect(calculateMerchantSplit({ merchantName: "A", totalMinor: 10000, estimatedCostMinor: 2500 })).toMatchObject({ costEstimated: true, status: "ESTIMATED", finalSettlementAllowed: false });
    expect(() => calculateMerchantSplit({ merchantName: "A", totalMinor: 10000 })).toThrow("禁止默认0");
  });
  it("部分退款按比例冲正，尾差归最大项", () => {
    const r = calculateRefundReversal([{ key: "platform", amountMinor: 1000 }, { key: "branch", amountMinor: 2000 }, { key: "merchant", amountMinor: 4000 }, { key: "cost", amountMinor: 3000 }], 333);
    expect(r.parts.reduce((s, x) => s + x.reversalMinor, 0)).toBe(333);
    expect(r.parts.find((x) => x.key === "merchant")?.roundingAdjustmentMinor).toBeGreaterThan(0);
    expect(() => calculateRefundReversal([{ key: "a", amountMinor: 100 }], 101)).toThrow("超过");
  });
  it("余额对账区分冻结和可用", () => {
    expect(reconcileBalance(7000, 2000, [{ direction: "INCOME", amountMinor: 10000 }, { direction: "EXPENSE", amountMinor: 3000 }])).toMatchObject({ ledgerBalanceMinor: 7000, availableMinor: 5000, balanced: true });
  });
  it("采购部分入库、历史单拒绝、超收拒绝", () => {
    expect(validateReceiving({ quantity: 10, receivedQuantity: 4, receiveQuantity: 3, productId: "p", warehouseId: "w" })).toMatchObject({ remainingAfter: 3, fullyReceived: false });
    expect(() => validateReceiving({ quantity: 10, receivedQuantity: 0, receiveQuantity: 1 })).toThrow("未人工映射");
    expect(() => validateReceiving({ quantity: 10, receivedQuantity: 9, receiveQuantity: 2, productId: "p", warehouseId: "w" })).toThrow("超过剩余");
  });
  it("采购退货和可用库存", () => {
    expect(validatePurchaseReturn({ receivedQuantity: 10, returnedQuantity: 2, returnQuantity: 3 }).returnableAfter).toBe(5);
    expect(() => validatePurchaseReturn({ receivedQuantity: 10, returnedQuantity: 9, returnQuantity: 2 })).toThrow("超过");
    expect(availableStock({ physical: 100, reserved: 20, unavailable: 5 })).toBe(75);
    });
  it("分账过账计划校验履约和估算成本", () => {
    const split={id:"s1",merchantName:"商家A",platformMinor:1000,branchMinor:2000,merchantMinor:4000,costEstimated:false,status:"PENDING"};
    expect(planSplitPosting(split,"FULFILLED").map(x=>x.businessKey)).toEqual(["split:s1:platform","split:s1:branch","split:s1:merchant"]);
    expect(()=>planSplitPosting(split,"PAID")).toThrow("未履约");
    expect(()=>planSplitPosting({...split,costEstimated:true,status:"READY"})).toThrow("估算成本");
  });

  it("退款冲正计划校验累计和幂等业务键", () => {
    const split={id:"s1",status:"POSTED",platformMinor:1000,branchMinor:2000,merchantMinor:4000};
    const r=planRefundReversal(split,"r1",333,0);
    expect(r.parts.reduce((s,x)=>s+x.reversalMinor,0)).toBe(333);
    expect(r.parts.map(x=>x.businessKey)).toEqual(["refund:r1:s1:platform","refund:r1:s1:branch","refund:r1:s1:merchant"]);
    expect(()=>planRefundReversal(split,"r2",100,6950)).toThrow("累计");
    expect(()=>planRefundReversal({...split,status:"PENDING"},"r3",100)).toThrow("未过账");
  });
  it("财务汇总区分收入支出退款", () => {
    expect(summarizeFinance([{direction:"INCOME",amountMinor:10000},{direction:"EXPENSE",amountMinor:2000,category:"REFUND_REVERSAL"},{direction:"EXPENSE",amountMinor:500}])).toMatchObject({incomeMinor:10000,expenseMinor:2500,refundMinor:2000,netMinor:7500});
  });
});
