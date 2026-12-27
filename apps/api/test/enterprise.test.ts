import { describe, expect, it } from "vitest";
import { availableBatch,bestQuote,customerSegment,maskEmail,memberLevel,splitSubOrders } from "../src/enterprise-service.js";
describe("enterprise center",()=>{it("crm and masking",()=>{expect(maskEmail("abcd@example.com")).toBe("ab***@example.com");expect(customerSegment(1,100,100)).toBe("流失预警");expect(memberLevel(600000)).toBe("钻石")});
it("quotes batches suborders",()=>{expect(bestQuote([{supplierName:"A",unitCostMinor:200,leadDays:1},{supplierName:"B",unitCostMinor:100,leadDays:9}])?.supplierName).toBe("B");expect(availableBatch(10,3)).toBe(7);expect(splitSubOrders([{merchantName:"A",quantity:2,lineTotalMinor:100},{merchantName:"A",quantity:1,lineTotalMinor:50},{merchantName:"B",quantity:1,lineTotalMinor:80}])).toEqual([{merchantName:"A",itemCount:3,totalMinor:150},{merchantName:"B",itemCount:1,totalMinor:80}])})});
import { isDue, monthlySummary, nextRun, transferPlan } from "../src/enterprise-service.js";
describe("remaining closure",()=>{it("automation due and next",()=>{const now=new Date("2026-12-25T00:00:00Z");expect(isDue(true,null,now)).toBe(true);expect(isDue(true,new Date("2026-12-26T00:00:00Z"),now)).toBe(false);expect(nextRun(now,60).toISOString()).toBe("2026-12-25T01:00:00.000Z")});
it("monthly and transfer",()=>{expect(monthlySummary([{direction:"INCOME",category:"SPLIT",amountMinor:1000},{direction:"EXPENSE",category:"COST",amountMinor:200},{direction:"EXPENSE",category:"REFUND_REVERSAL",amountMinor:100}])).toEqual({incomeMinor:1000,expenseMinor:200,refundMinor:100,netMinor:700,entryCount:3});expect(transferPlan(10,3)).toEqual({fromDelta:-3,toDelta:3});expect(()=>transferPlan(2,3)).toThrow()})});
import { automationScan, inventoryTurnover, lifecycleStage, priceHistory, productProfit, purchaseTrend, replenishmentSuggestions, stocktakeDifferences, supplierRatings } from "../src/enterprise-service.js";
describe("commercial features 1-5",()=>{
 it("replenishment and stocktake",()=>{expect(replenishmentSuggestions([{warehouseId:"w",productId:"p",quantity:0,warningQuantity:5}])[0]).toMatchObject({suggestedQuantity:10,urgency:"OUT_OF_STOCK"});
  expect(stocktakeDifferences([{warehouseId:"w",productId:"p",systemQuantity:10,countedQuantity:8}])[0]).toMatchObject({difference:-2,status:"SHORTAGE"})});
 it("supplier rating and price history",()=>{expect(supplierRatings([{supplierName:"A",score:5}],[{supplierName:"A",totalMinor:1000,quantity:10,receivedQuantity:10}])[0]).toMatchObject({averageScore:5,fulfillmentRate:100,grade:"A"});
  expect(priceHistory([{supplierName:"A",productName:"P",unitCostMinor:100,createdAt:"2026-01-01"},{supplierName:"A",productName:"P",unitCostMinor:120,createdAt:"2026-02-01"}])[1]).toMatchObject({changeMinor:20,changePercent:20})});
 it("crm lifecycle",()=>{expect(lifecycleStage(1,100,1,1)).toBe("新客");expect(lifecycleStage(6,100,100,1)).toBe("忠诚客户");expect(lifecycleStage(2,100,300,200)).toBe("流失")});
 it("bi profit turnover trend",()=>{expect(productProfit([{productId:"p",productName:"P",quantity:2,lineTotalMinor:1000}],{p:300})[0]).toMatchObject({profitMinor:400,marginPercent:40});
  expect(productProfit([{productId:"x",productName:"X",quantity:1,lineTotalMinor:100}],{})[0].profitMinor).toBeNull();
  expect(inventoryTurnover(50,25)).toBe(2);expect(purchaseTrend([{totalMinor:100,quantity:2,createdAt:"2026-01-02"}])[0]).toMatchObject({month:"2026-01",totalMinor:100})});
 it("automation scan",()=>{const r=automationScan([{productId:"p",quantity:1,warningQuantity:5}],[{orderNo:"o1",status:"PENDING",createdAt:"2026-01-01T00:00:00Z"}],new Date("2026-01-03T00:00:00Z"),24);
  expect(r.total).toBe(2);expect(r.timeoutOrders[0].ageHours).toBe(48)})});
