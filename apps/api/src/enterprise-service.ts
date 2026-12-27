export const maskEmail=(v:string)=>{const[a,b]=v.split("@");return b?`${a.slice(0,2)}***@${b}`:"***"};
export const customerSegment=(orders:number,amount:number,days:number)=>days>90?"流失预警":orders>=5||amount>=100000?"高价值":orders>1?"复购":"新客";
export const memberLevel=(amount:number)=>amount>=500000?"钻石":amount>=200000?"金卡":amount>=50000?"银卡":"普通";
export const bestQuote=(q:{supplierName:string;unitCostMinor:number;leadDays:number}[])=>[...q].sort((a,b)=>a.unitCostMinor-b.unitCostMinor||a.leadDays-b.leadDays)[0]??null;
export const availableBatch=(quantity:number,locked:number)=>Math.max(0,quantity-locked);
export const riskLevel=(total:number,items:number)=>total>=100000||items>=20?"HIGH":total>=50000?"MEDIUM":"NORMAL";
export function splitSubOrders(items:{merchantName:string;quantity:number;lineTotalMinor:number}[]){const m=new Map<string,{merchantName:string;itemCount:number;totalMinor:number}>();for(const i of items){const x=m.get(i.merchantName)??{merchantName:i.merchantName,itemCount:0,totalMinor:0};x.itemCount+=i.quantity;x.totalMinor+=i.lineTotalMinor;m.set(i.merchantName,x)}return[...m.values()]}

export const nextRun=(from:Date,intervalMinutes:number)=>new Date(from.getTime()+Math.max(1,intervalMinutes)*60000);
export const isDue=(enabled:boolean,nextRunAt:Date|null,now:Date)=>enabled&&(!nextRunAt||nextRunAt<=now);
export function monthlySummary(entries:{direction:string|null;category:string;amountMinor:number}[]){let incomeMinor=0,expenseMinor=0,refundMinor=0;for(const e of entries){if(e.category==="REFUND_REVERSAL")refundMinor+=e.amountMinor;else if(e.direction==="EXPENSE")expenseMinor+=e.amountMinor;else incomeMinor+=e.amountMinor}return{incomeMinor,expenseMinor,refundMinor,netMinor:incomeMinor-expenseMinor-refundMinor,entryCount:entries.length}}
export function transferPlan(fromQuantity:number,quantity:number){if(quantity<=0)throw new Error("调拨数量无效");if(fromQuantity<quantity)throw new Error("源仓库存不足");return{fromDelta:-quantity,toDelta:quantity}}

export function replenishmentSuggestions(stocks:{warehouseId:string;productId:string;variantId?:string;quantity:number;warningQuantity:number}[]){
 return stocks.filter(s=>s.quantity<=s.warningQuantity).map(s=>({...s,suggestedQuantity:Math.max(1,s.warningQuantity*2-s.quantity),urgency:s.quantity===0?"OUT_OF_STOCK":s.quantity<=Math.ceil(s.warningQuantity/2)?"HIGH":"NORMAL"})).sort((a,b)=>a.quantity-b.quantity)}
export function stocktakeDifferences(items:{warehouseId:string;productId:string;variantId?:string;systemQuantity:number;countedQuantity:number}[]){
 return items.map(i=>({...i,difference:i.countedQuantity-i.systemQuantity,status:i.countedQuantity===i.systemQuantity?"MATCH":i.countedQuantity>i.systemQuantity?"SURPLUS":"SHORTAGE"}))}
export function supplierRatings(reviews:{supplierName:string;score:number}[],purchases:{supplierName:string;totalMinor:number;quantity:number;receivedQuantity:number}[]){
 const names=new Set([...reviews.map(r=>r.supplierName),...purchases.map(p=>p.supplierName)]);
 return [...names].map(supplierName=>{const rs=reviews.filter(r=>r.supplierName===supplierName);const ps=purchases.filter(p=>p.supplierName===supplierName);
  const averageScore=rs.length?Math.round(rs.reduce((s,r)=>s+r.score,0)/rs.length*100)/100:0;
  const ordered=ps.reduce((s,p)=>s+p.quantity,0),received=ps.reduce((s,p)=>s+p.receivedQuantity,0);
  const fulfillmentRate=ordered?Math.round(received/ordered*10000)/100:0;
  const grade=averageScore>=4.5&&fulfillmentRate>=95?"A":averageScore>=4&&fulfillmentRate>=85?"B":averageScore>=3?"C":"D";
  return{supplierName,reviewCount:rs.length,averageScore,purchaseCount:ps.length,purchaseMinor:ps.reduce((s,p)=>s+p.totalMinor,0),fulfillmentRate,grade}}).sort((a,b)=>b.averageScore-a.averageScore)}
export function priceHistory(rows:{supplierName:string;productName:string;unitCostMinor:number;createdAt:Date|string}[]){
 return [...rows].sort((a,b)=>new Date(a.createdAt).getTime()-new Date(b.createdAt).getTime()).map((r,i,all)=>{const prev=[...all.slice(0,i)].reverse().find(x=>x.supplierName===r.supplierName&&x.productName===r.productName);
  return{...r,changeMinor:prev?r.unitCostMinor-prev.unitCostMinor:0,changePercent:prev&&prev.unitCostMinor?Math.round((r.unitCostMinor-prev.unitCostMinor)/prev.unitCostMinor*10000)/100:0}})}
export function lifecycleStage(orders:number,amountMinor:number,daysSinceFirst:number,daysSinceLast:number){
 if(orders===0)return"潜客";if(daysSinceLast>180)return"流失";if(daysSinceLast>90)return"沉睡";
 if(orders>=5||amountMinor>=100000)return"忠诚客户";if(orders>1)return"成长客户";return daysSinceFirst<=30?"新客":"首购客户"}
export function productProfit(items:{productId:string;productName:string;quantity:number;lineTotalMinor:number}[],costs:Record<string,number>){
 const m=new Map<string,any>();for(const i of items){const x=m.get(i.productId)??{productId:i.productId,productName:i.productName,quantity:0,revenueMinor:0,costMinor:0,hasCost:costs[i.productId]!==undefined};
  x.quantity+=i.quantity;x.revenueMinor+=i.lineTotalMinor;x.costMinor+=(costs[i.productId]??0)*i.quantity;m.set(i.productId,x)}
 return [...m.values()].map(x=>({...x,profitMinor:x.hasCost?x.revenueMinor-x.costMinor:null,marginPercent:x.hasCost&&x.revenueMinor?Math.round((x.revenueMinor-x.costMinor)/x.revenueMinor*10000)/100:null})).sort((a,b)=>(b.profitMinor??-Infinity)-(a.profitMinor??-Infinity))}
export const inventoryTurnover=(soldQuantity:number,averageStock:number)=>averageStock>0?Math.round(soldQuantity/averageStock*100)/100:0;
export function purchaseTrend(purchases:{totalMinor:number;quantity:number;createdAt:Date|string}[]){
 const m=new Map<string,{month:string;totalMinor:number;quantity:number;count:number}>();
 for(const p of purchases){const month=new Date(p.createdAt).toISOString().slice(0,7);const x=m.get(month)??{month,totalMinor:0,quantity:0,count:0};x.totalMinor+=p.totalMinor;x.quantity+=p.quantity;x.count++;m.set(month,x)}
 return [...m.values()].sort((a,b)=>a.month.localeCompare(b.month))}
export function automationScan(stocks:{productId:string;quantity:number;warningQuantity:number}[],orders:{orderNo:string;status:string;createdAt:Date|string}[],now=new Date(),timeoutHours=24){
 const lowStock=stocks.filter(s=>s.quantity<=s.warningQuantity).map(s=>({type:"LOW_STOCK",productId:s.productId,quantity:s.quantity,warningQuantity:s.warningQuantity}));
 const timeoutOrders=orders.filter(o=>["PENDING","PENDING_PAYMENT","UNPAID"].includes(o.status)&&now.getTime()-new Date(o.createdAt).getTime()>=timeoutHours*3600000)
  .map(o=>({type:"ORDER_TIMEOUT",orderNo:o.orderNo,status:o.status,ageHours:Math.floor((now.getTime()-new Date(o.createdAt).getTime())/3600000)}));
 return{lowStock,timeoutOrders,total:lowStock.length+timeoutOrders.length}}
