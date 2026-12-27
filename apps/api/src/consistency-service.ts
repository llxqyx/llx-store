export interface MerchantSplitInput { merchantName: string; totalMinor: number; costMinor?: number; estimatedCostMinor?: number; platformRateBps?: number; branchRateBps?: number; }
export interface MerchantSplit { merchantName: string; totalMinor: number; platformMinor: number; branchMinor: number; merchantMinor: number; costMinor: number; costEstimated: boolean; status: "PENDING" | "ESTIMATED"; finalSettlementAllowed: boolean; }
function assertInt(v: number, name: string, min = 0) { if (!Number.isInteger(v) || v < min) throw new Error(`${name}无效`); }
export function calculateMerchantSplit(input: MerchantSplitInput): MerchantSplit {
  assertInt(input.totalMinor, "totalMinor", 1);
  const platformRateBps = input.platformRateBps ?? 1000, branchRateBps = input.branchRateBps ?? 2000;
  assertInt(platformRateBps, "platformRateBps"); assertInt(branchRateBps, "branchRateBps");
  if (platformRateBps + branchRateBps > 10000) throw new Error("分账比例超过100%");
  const estimated = input.costMinor === undefined;
  const costMinor = input.costMinor ?? input.estimatedCostMinor;
  if (costMinor === undefined) throw new Error("成本缺失：必须提供实际成本或明确的估算成本，禁止默认0");
  assertInt(costMinor, "costMinor");
  const platformMinor = Math.floor(input.totalMinor * platformRateBps / 10000);
  const branchMinor = Math.floor(input.totalMinor * branchRateBps / 10000);
  const merchantMinor = input.totalMinor - platformMinor - branchMinor - costMinor;
  if (merchantMinor < 0) throw new Error("成本与分账金额超过订单总额");
  return { merchantName: input.merchantName, totalMinor: input.totalMinor, platformMinor, branchMinor, merchantMinor, costMinor, costEstimated: estimated, status: estimated ? "ESTIMATED" : "PENDING", finalSettlementAllowed: !estimated };
}
export function calculateMultiMerchantSplits(inputs: MerchantSplitInput[]): MerchantSplit[] {
  if (!inputs.length) throw new Error("至少需要一个商家分账明细");
  const names = new Set<string>();
  return inputs.map((x) => { if (!x.merchantName.trim() || names.has(x.merchantName)) throw new Error("商家名称为空或重复"); names.add(x.merchantName); return calculateMerchantSplit(x); });
}
export interface AllocationPart { key: string; amountMinor: number; }
export function calculateRefundReversal(parts: AllocationPart[], refundMinor: number) {
  assertInt(refundMinor, "refundMinor", 1);
  const total = parts.reduce((s, x) => s + x.amountMinor, 0);
  if (total <= 0 || refundMinor > total) throw new Error("退款金额超过可退分账总额");
  const result = parts.map((x) => ({ key: x.key, originalMinor: x.amountMinor, reversalMinor: Math.floor(refundMinor * x.amountMinor / total), roundingAdjustmentMinor: 0 }));
  const diff = refundMinor - result.reduce((s, x) => s + x.reversalMinor, 0);
  if (diff && result.length) {
    let largest = 0; result.forEach((x, i) => { if (x.originalMinor > result[largest].originalMinor) largest = i; });
    result[largest].reversalMinor += diff; result[largest].roundingAdjustmentMinor = diff;
  }
  return { refundMinor, totalMinor: total, parts: result, method: "按原分账比例冲正，尾差归最大分项" };
}
export interface LedgerLike { direction?: string | null; amountMinor: number; status?: string; }
export function reconcileBalance(cachedBalanceMinor: number, frozenMinor: number, entries: LedgerLike[]) {
  const ledgerBalanceMinor = entries.filter((x) => x.status !== "REVERSED").reduce((s, x) => s + (x.direction === "EXPENSE" ? -Math.abs(x.amountMinor) : Math.abs(x.amountMinor)), 0);
  return { cachedBalanceMinor, ledgerBalanceMinor, frozenMinor, availableMinor: cachedBalanceMinor - frozenMinor, differenceMinor: cachedBalanceMinor - ledgerBalanceMinor, balanced: cachedBalanceMinor === ledgerBalanceMinor };
}
export function validateReceiving(input: { quantity: number; receivedQuantity: number; receiveQuantity: number; productId?: string | null; warehouseId?: string | null }) {
  if (!input.productId || !input.warehouseId) throw new Error("历史采购单未人工映射商品和仓库，禁止入库");
  assertInt(input.receiveQuantity, "receiveQuantity", 1);
  const remaining = input.quantity - input.receivedQuantity;
  if (input.receiveQuantity > remaining) throw new Error("入库数量超过剩余可收数量");
  return { remainingBefore: remaining, remainingAfter: remaining - input.receiveQuantity, fullyReceived: input.receivedQuantity + input.receiveQuantity === input.quantity };
}
export function validatePurchaseReturn(input: { receivedQuantity: number; returnedQuantity: number; returnQuantity: number }) {
  assertInt(input.returnQuantity, "returnQuantity", 1);
  const returnable = input.receivedQuantity - input.returnedQuantity;
  if (input.returnQuantity > returnable) throw new Error("退货数量超过已入库未退数量");
  return { returnableBefore: returnable, returnableAfter: returnable - input.returnQuantity };
}
export function availableStock(input: { physical: number; reserved?: number; unavailable?: number }) {
  return Math.max(0, input.physical - (input.reserved ?? 0) - (input.unavailable ?? 0));
}
export function planSplitPosting(split:{id:string;merchantName?:string|null;platformMinor:number;branchMinor:number;merchantMinor:number;costEstimated:boolean;status:string}, orderStatus?:string|null){
  if(split.costEstimated) throw new Error("估算成本禁止最终过账");
  if(split.status!=="READY" && orderStatus!=="FULFILLED") throw new Error("订单未履约完成且分账未就绪，禁止过账");
  const parts=[{component:"platform",ownerType:"PLATFORM",ownerName:"平台",amountMinor:split.platformMinor},{component:"branch",ownerType:"BRANCH",ownerName:"分店",amountMinor:split.branchMinor},{component:"merchant",ownerType:"MERCHANT",ownerName:split.merchantName||"商家",amountMinor:split.merchantMinor}];
  return parts.filter(x=>x.amountMinor>0).map(x=>({...x,businessKey:`split:${split.id}:${x.component}`}));
}

export function planRefundReversal(split:{id:string;status:string;platformMinor:number;branchMinor:number;merchantMinor:number}, refundId:string, refundMinor:number, alreadyReversedMinor=0){
  if(split.status!=="POSTED") throw new Error("分账未过账，禁止退款冲正");
  if(!refundId.trim()) throw new Error("refundId无效");
  const parts=[{key:"platform",amountMinor:split.platformMinor},{key:"branch",amountMinor:split.branchMinor},{key:"merchant",amountMinor:split.merchantMinor}].filter(x=>x.amountMinor>0);
  const allocatable=parts.reduce((sum,x)=>sum+x.amountMinor,0);
  if(alreadyReversedMinor+refundMinor>allocatable) throw new Error("累计退款冲正超过已过账分账总额");
  const calc=calculateRefundReversal(parts,refundMinor);
  return {...calc,allocatableMinor:allocatable,alreadyReversedMinor,remainingAfterMinor:allocatable-alreadyReversedMinor-refundMinor,parts:calc.parts.map(x=>({...x,component:x.key,businessKey:`refund:${refundId}:${split.id}:${x.key}`}))};
}
export function summarizeFinance(entries:{direction?:string|null;amountMinor:number;category?:string;type?:string}[]){
  let incomeMinor=0,expenseMinor=0,refundMinor=0;
  for(const e of entries){const amt=Math.abs(e.amountMinor); if(e.direction==="EXPENSE"||e.type==="EXPENSE"){expenseMinor+=amt; if(e.category==="REFUND_REVERSAL") refundMinor+=amt;} else incomeMinor+=amt;}
  return {incomeMinor,expenseMinor,refundMinor,netMinor:incomeMinor-expenseMinor,entryCount:entries.length};
}
