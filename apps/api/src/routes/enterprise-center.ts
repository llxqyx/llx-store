import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { assertCsrf, requireTenantPermission, requireUser, writeTenantAudit } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { resolveTenant } from "../tenant.js";
import { availableBatch, bestQuote, customerSegment, isDue, maskEmail, memberLevel, monthlySummary, nextRun, riskLevel, splitSubOrders, transferPlan, replenishmentSuggestions, stocktakeDifferences, supplierRatings, priceHistory, lifecycleStage, productProfit, inventoryTurnover, purchaseTrend, automationScan } from "../enterprise-service.js";
const text=(m=200)=>z.string().trim().min(1).max(m); const opt=(m=500)=>z.string().trim().max(m).optional().transform(v=>v||undefined);
export function registerEnterpriseCenterRoutes(app:FastifyInstance,prisma:PrismaClient,config:ApiConfig):void{
 async function admin(req:FastifyRequest){const auth=await requireUser(req,prisma);const tenant=await resolveTenant(req,prisma,config);await requireTenantPermission(prisma,tenant,auth,"settings.manage");return{auth,tenant}}
 const create=(path:string,schema:z.ZodTypeAny,handler:(tx:any,t:string,b:any)=>Promise<any>)=>app.post(path,async(req,reply)=>{const{auth,tenant}=await admin(req);assertCsrf(req,auth);const item=await withTenantTransaction(prisma,tenant.id,tx=>handler(tx,tenant.id,schema.parse(req.body)));await writeTenantAudit(prisma,tenant.id,auth.user.id,"enterprise_center.created",path,item.id??tenant.id);return reply.code(201).send(item)});
 // 跨店引用防护：仓库/商品 ID 必须属于当前店铺，他店 ID 一律 404 不泄露存在性。
 async function assertOwnWarehouseProduct(tx:any,tenantId:string,warehouseId:string,productId:string){if(!await tx.warehouse.findFirst({where:{id:warehouseId,tenantId}}))throw notFound("仓库不存在或不属于当前店铺");if(!await tx.product.findFirst({where:{id:productId,tenantId}}))throw notFound("商品不存在或不属于当前店铺")}
 app.get("/v1/admin/enterprise-center",async(req)=>{const{tenant}=await admin(req);const[zones,batches,quotes,rules,logs,events,subs,orders,purchases,payments,stocks,apiKeyCount,webhookCount]=await withTenantTransaction(prisma,tenant.id,async tx=>[
  await tx.warehouseZone.findMany({where:{tenantId:tenant.id},take:100}),await tx.inventoryBatch.findMany({where:{tenantId:tenant.id},take:100}),
  await tx.supplierQuote.findMany({where:{tenantId:tenant.id},orderBy:{unitCostMinor:"asc"},take:100}),await tx.automationRule.findMany({where:{tenantId:tenant.id},take:100}),
  await tx.automationLog.findMany({where:{tenantId:tenant.id},orderBy:{createdAt:"desc"},take:100}),await tx.securityEvent.findMany({where:{tenantId:tenant.id},orderBy:{createdAt:"desc"},take:100}),
  await tx.merchantSubOrder.findMany({where:{tenantId:tenant.id},orderBy:{createdAt:"desc"},take:100}),
  await tx.order.findMany({where:{tenantId:tenant.id},take:1000,select:{email:true,status:true,totalMinor:true,createdAt:true}}),
  await tx.purchaseOrder.findMany({where:{tenantId:tenant.id},take:500}),await tx.supplierPayment.findMany({where:{tenantId:tenant.id},take:500}),
  await tx.warehouseStock.findMany({where:{tenantId:tenant.id},take:500}),await tx.apiKey.count({where:{tenantId:tenant.id,active:true}}),await tx.webhookEndpoint.count({where:{tenantId:tenant.id,active:true}})]);
  const paid=orders.filter(o=>["PAID","PROCESSING","FULFILLED"].includes(o.status));const cust=new Map<string,{orders:number;amountMinor:number;last:Date}>();
  for(const o of paid){const x=cust.get(o.email)??{orders:0,amountMinor:0,last:o.createdAt};x.orders++;x.amountMinor+=o.totalMinor;if(o.createdAt>x.last)x.last=o.createdAt;cust.set(o.email,x)}
  const customers=[...cust].map(([email,x])=>({email:maskEmail(email),orders:x.orders,amountMinor:x.amountMinor,segment:customerSegment(x.orders,x.amountMinor,Math.floor((Date.now()-x.last.getTime())/86400000)),level:memberLevel(x.amountMinor)})).sort((a,b)=>b.amountMinor-a.amountMinor).slice(0,50);
  const payable=purchases.reduce((s,x)=>s+x.totalMinor,0)-payments.reduce((s,x)=>s+x.amountMinor,0);
  return{zones,batches:batches.map(b=>({...b,availableQuantity:availableBatch(b.quantity,b.lockedQuantity)})),quotes,bestQuote:bestQuote(quotes),rules,logs,events,subOrders:subs,customers,
   analytics:{salesMinor:paid.reduce((s,x)=>s+x.totalMinor,0),orderCount:orders.length,paidOrderCount:paid.length,customerCount:cust.size,inventoryQuantity:stocks.reduce((s,x)=>s+x.quantity,0),lowStockCount:stocks.filter(x=>x.quantity<=x.warningQuantity).length,supplierPayableMinor:Math.max(0,payable)},
   openPlatform:{version:"v1",sandbox:"CONFIGURED_STATUS_ONLY",apiKeyCount,webhookCount}}});
 create("/v1/admin/enterprise-center/zones",z.object({warehouseId:text(128),name:text(120),shelf:opt(80),location:opt(120)}),async(tx,t,b)=>{if(!await tx.warehouse.findFirst({where:{id:b.warehouseId,tenantId:t}}))throw notFound("仓库不存在");return tx.warehouseZone.upsert({where:{tenantId_warehouseId_name:{tenantId:t,warehouseId:b.warehouseId,name:b.name}},create:{tenantId:t,...b},update:b})});
 create("/v1/admin/enterprise-center/batches",z.object({warehouseId:text(128),zoneId:opt(128),productId:text(128),variantId:opt(128),batchNo:text(120),quantity:z.number().int().nonnegative(),expiresAt:z.coerce.date().optional()}),async(tx,t,b)=>{await assertOwnWarehouseProduct(tx,t,b.warehouseId,b.productId);if(b.zoneId&&!await tx.warehouseZone.findFirst({where:{id:b.zoneId,tenantId:t,warehouseId:b.warehouseId}}))throw notFound("库区不存在或不属于当前店铺");if(b.variantId&&!await tx.productVariant.findFirst({where:{id:b.variantId,tenantId:t,productId:b.productId}}))throw notFound("规格不存在或不属于当前店铺");return tx.inventoryBatch.upsert({where:{tenantId_warehouseId_productId_batchNo:{tenantId:t,warehouseId:b.warehouseId,productId:b.productId,batchNo:b.batchNo}},create:{tenantId:t,...b},update:{quantity:b.quantity,expiresAt:b.expiresAt,zoneId:b.zoneId}})});
 app.post("/v1/admin/enterprise-center/batches/:id/lock",async(req)=>{const{auth,tenant}=await admin(req);assertCsrf(req,auth);const{id}=z.object({id:text(128)}).parse(req.params);const b=z.object({quantity:z.number().int().positive(),release:z.boolean().default(false)}).parse(req.body);return withTenantTransaction(prisma,tenant.id,async tx=>{const batch=await tx.inventoryBatch.findFirst({where:{id,tenantId:tenant.id}});if(!batch)throw notFound("批次不存在");const locked=batch.lockedQuantity+(b.release?-b.quantity:b.quantity);if(locked<0||locked>batch.quantity)throw badRequest("锁定数量无效");return tx.inventoryBatch.update({where:{id},data:{lockedQuantity:locked}})});});
 create("/v1/admin/enterprise-center/transfers",z.object({fromWarehouseId:text(128),toWarehouseId:text(128),productId:text(128),quantity:z.number().int().positive(),note:opt()}),async(tx,t,b)=>{if(b.fromWarehouseId===b.toWarehouseId)throw badRequest("调出与调入仓库不能相同");await assertOwnWarehouseProduct(tx,t,b.fromWarehouseId,b.productId);if(!await tx.warehouse.findFirst({where:{id:b.toWarehouseId,tenantId:t}}))throw notFound("调入仓库不存在或不属于当前店铺");return tx.inventoryMovement.create({data:{tenantId:t,warehouseId:b.fromWarehouseId,productId:b.productId,type:"TRANSFER_PENDING",quantity:-b.quantity,reference:b.toWarehouseId,note:b.note??"调拨待审批"}})});
 create("/v1/admin/enterprise-center/quotes",z.object({supplierName:text(160),productName:text(200),unitCostMinor:z.number().int().nonnegative(),minQuantity:z.number().int().positive().default(1),leadDays:z.number().int().nonnegative().default(0)}),async(tx,t,b)=>tx.supplierQuote.create({data:{tenantId:t,...b}}));
 create("/v1/admin/enterprise-center/sub-orders/split",z.object({orderId:text(128),items:z.array(z.object({merchantName:text(160),quantity:z.number().int().positive(),lineTotalMinor:z.number().int().nonnegative()})).min(1)}),async(tx,t,b)=>{
   const order=await tx.order.findFirst({where:{id:b.orderId,tenantId:t}});if(!order)throw notFound("订单不存在");
   const parts=splitSubOrders(b.items);const result=[];for(const p of parts)result.push(await tx.merchantSubOrder.upsert({where:{tenantId_orderId_merchantName:{tenantId:t,orderId:b.orderId,merchantName:p.merchantName}},create:{tenantId:t,orderId:b.orderId,orderNo:order.orderNo,...p,riskLevel:riskLevel(p.totalMinor,p.itemCount)},update:{...p,riskLevel:riskLevel(p.totalMinor,p.itemCount)}}));return{id:b.orderId,subOrders:result}});
 create("/v1/admin/enterprise-center/automation-rules",z.object({name:text(160),trigger:text(120),condition:opt(),action:text(200),enabled:z.boolean().default(true),retryLimit:z.number().int().min(0).max(10).default(3)}),async(tx,t,b)=>tx.automationRule.upsert({where:{tenantId_name:{tenantId:t,name:b.name}},create:{tenantId:t,...b},update:b}));
 app.post("/v1/admin/enterprise-center/automation-rules/:id/run",async(req)=>{const{auth,tenant}=await admin(req);assertCsrf(req,auth);const{id}=z.object({id:text(128)}).parse(req.params);return withTenantTransaction(prisma,tenant.id,async tx=>{const rule=await tx.automationRule.findFirst({where:{id,tenantId:tenant.id}});if(!rule)throw notFound("规则不存在");return tx.automationLog.create({data:{tenantId:tenant.id,ruleId:id,status:rule.enabled?"SUCCESS":"SKIPPED",message:rule.enabled?`已执行：${rule.action}`:"规则已停用"}})});});
 create("/v1/admin/enterprise-center/security-events",z.object({type:text(80),detail:opt(1000)}),async(tx,t,b)=>tx.securityEvent.create({data:{tenantId:t,...b}}));

 app.post("/v1/admin/enterprise-center/transfers/:id/approve",async(req)=>{const{auth,tenant}=await admin(req);assertCsrf(req,auth);const{id}=z.object({id:text(128)}).parse(req.params);
  return withTenantTransaction(prisma,tenant.id,async tx=>{const pending=await tx.inventoryMovement.findFirst({where:{id,tenantId:tenant.id}});if(!pending)throw notFound("调拨单不存在");
   if(pending.type==="TRANSFER_APPROVED")return{...pending,alreadyApproved:true};
   if(pending.type!=="TRANSFER_PENDING"||!pending.warehouseId||!pending.reference)throw badRequest("调拨状态无效");
   const quantity=Math.abs(pending.quantity);const from=await tx.warehouseStock.findFirst({where:{tenantId:tenant.id,warehouseId:pending.warehouseId,productId:pending.productId}});
   transferPlan(from?.quantity??0,quantity);
   await tx.warehouseStock.update({where:{id:from!.id},data:{quantity:{decrement:quantity}}});
   await tx.warehouseStock.upsert({where:{tenantId_warehouseId_productId_variantId:{tenantId:tenant.id,warehouseId:pending.reference,productId:pending.productId,variantId:""}},create:{tenantId:tenant.id,warehouseId:pending.reference,productId:pending.productId,quantity},update:{quantity:{increment:quantity}}});
   await tx.inventoryMovement.createMany({data:[{tenantId:tenant.id,warehouseId:pending.warehouseId,productId:pending.productId,type:"TRANSFER_OUT",quantity:-quantity,reference:`${id}:out`,note:"调拨审批出库"},{tenantId:tenant.id,warehouseId:pending.reference,productId:pending.productId,type:"TRANSFER_IN",quantity,reference:`${id}:in`,note:"调拨审批入库"}]});
   const approved=await tx.inventoryMovement.update({where:{id},data:{type:"TRANSFER_APPROVED",note:"调拨已审批"}});
   await tx.auditLog.create({data:{tenantId:tenant.id,actorType:"USER",actorId:auth.user.id,action:"enterprise_center.transfer_approved",targetType:id,targetId:id}});return approved})});
 app.post("/v1/admin/enterprise-center/automation/run-due",async(req)=>{const{auth,tenant}=await admin(req);assertCsrf(req,auth);const now=new Date();
  const rules=await withTenantTransaction(prisma,tenant.id,tx=>tx.automationRule.findMany({where:{tenantId:tenant.id,enabled:true}}));const due=rules.filter(r=>isDue(r.enabled,r.nextRunAt,now));const logs=[];
  for(const rule of due){logs.push(await withTenantTransaction(prisma,tenant.id,async tx=>{const log=await tx.automationLog.create({data:{tenantId:tenant.id,ruleId:rule.id,status:"SUCCESS",message:`到期执行：${rule.action}`}});await tx.automationRule.update({where:{id:rule.id},data:{lastRunAt:now,nextRunAt:nextRun(now,rule.intervalMinutes)}});return log}))}
  await writeTenantAudit(prisma,tenant.id,auth.user.id,"enterprise_center.automation_run_due",String(logs.length),tenant.id);return{executed:logs.length,logs}});
 app.get("/v1/admin/enterprise-center/finance-monthly",async(req)=>{const{tenant}=await admin(req);const{month}=z.object({month:z.string().regex(/^\d{4}-\d{2}$/)}).parse(req.query);
  const start=new Date(`${month}-01T00:00:00.000Z`);const end=new Date(start);end.setUTCMonth(end.getUTCMonth()+1);
  const entries=await withTenantTransaction(prisma,tenant.id,tx=>tx.financeLedgerEntry.findMany({where:{tenantId:tenant.id,createdAt:{gte:start,lt:end}},select:{direction:true,category:true,amountMinor:true}}));
  return{month,...monthlySummary(entries)}});

 app.get("/v1/admin/enterprise-center/replenishment",async(req)=>{const{tenant}=await admin(req);const stocks=await withTenantTransaction(prisma,tenant.id,tx=>tx.warehouseStock.findMany({where:{tenantId:tenant.id},take:1000}));return{suggestions:replenishmentSuggestions(stocks)}});
 app.post("/v1/admin/enterprise-center/stocktake",async(req)=>{const{auth,tenant}=await admin(req);assertCsrf(req,auth);
  const b=z.object({apply:z.boolean().default(false),items:z.array(z.object({warehouseId:text(128),productId:text(128),variantId:opt(128),countedQuantity:z.number().int().nonnegative()})).min(1).max(500)}).parse(req.body);
  const differences=await withTenantTransaction(prisma,tenant.id,async tx=>{
  const rows=[];for(const i of b.items){await assertOwnWarehouseProduct(tx,tenant.id,i.warehouseId,i.productId);if(i.variantId&&!await tx.productVariant.findFirst({where:{id:i.variantId,tenantId:tenant.id,productId:i.productId}}))throw notFound("规格不存在或不属于当前店铺");const stock=await tx.warehouseStock.findFirst({where:{tenantId:tenant.id,warehouseId:i.warehouseId,productId:i.productId,variantId:i.variantId??""}});
   rows.push({...i,systemQuantity:stock?.quantity??0,stockId:stock?.id})}
  const diffs=stocktakeDifferences(rows);
  if(b.apply){for(const d of diffs){if(d.difference===0)continue;
    await tx.warehouseStock.upsert({where:{tenantId_warehouseId_productId_variantId:{tenantId:tenant.id,warehouseId:d.warehouseId,productId:d.productId,variantId:d.variantId??""}},create:{tenantId:tenant.id,warehouseId:d.warehouseId,productId:d.productId,variantId:d.variantId??"",quantity:d.countedQuantity},update:{quantity:d.countedQuantity}});
    await tx.inventoryMovement.create({data:{tenantId:tenant.id,warehouseId:d.warehouseId,productId:d.productId,type:"STOCKTAKE_DIFF",quantity:d.difference,reference:`stocktake:${Date.now()}:${d.warehouseId}:${d.productId}:${d.variantId??""}`,note:`盘点差异 ${d.status}`}})}}
  return diffs});
  await writeTenantAudit(prisma,tenant.id,auth.user.id,"enterprise_center.stocktake",String(differences.filter(d=>d.difference!==0).length),tenant.id);
  return{applied:b.apply,differences}});
 app.get("/v1/admin/enterprise-center/suppliers/insights",async(req)=>{const{tenant}=await admin(req);
  const[reviews,purchases,quotes]=await withTenantTransaction(prisma,tenant.id,async tx=>[await tx.supplierReview.findMany({where:{tenantId:tenant.id},take:1000}),await tx.purchaseOrder.findMany({where:{tenantId:tenant.id},take:1000}),await tx.supplierQuote.findMany({where:{tenantId:tenant.id},take:1000})]);
  return{ratings:supplierRatings(reviews,purchases),priceHistory:priceHistory([...purchases.map(p=>({supplierName:p.supplierName,productName:p.productName,unitCostMinor:p.unitCostMinor,createdAt:p.createdAt})),...quotes.map(q=>({supplierName:q.supplierName,productName:q.productName,unitCostMinor:q.unitCostMinor,createdAt:q.createdAt}))])}});
 app.get("/v1/admin/enterprise-center/crm/lifecycle",async(req)=>{const{tenant}=await admin(req);
  const orders=await withTenantTransaction(prisma,tenant.id,tx=>tx.order.findMany({where:{tenantId:tenant.id,status:{in:["PAID","PROCESSING","FULFILLED"]}},take:2000,select:{email:true,totalMinor:true,createdAt:true}}));
  const m=new Map<string,{orders:number;amountMinor:number;first:Date;last:Date}>();for(const o of orders){const x=m.get(o.email)??{orders:0,amountMinor:0,first:o.createdAt,last:o.createdAt};x.orders++;x.amountMinor+=o.totalMinor;if(o.createdAt<x.first)x.first=o.createdAt;if(o.createdAt>x.last)x.last=o.createdAt;m.set(o.email,x)}
  const now=Date.now();const customers=[...m].map(([email,x])=>({email:maskEmail(email),orders:x.orders,amountMinor:x.amountMinor,stage:lifecycleStage(x.orders,x.amountMinor,Math.floor((now-x.first.getTime())/86400000),Math.floor((now-x.last.getTime())/86400000)),level:memberLevel(x.amountMinor)})).sort((a,b)=>b.amountMinor-a.amountMinor);
  const stages:Record<string,number>={};for(const c of customers)stages[c.stage]=(stages[c.stage]??0)+1;return{stages,customers:customers.slice(0,100)}});
 app.get("/v1/admin/enterprise-center/bi/summary",async(req)=>{const{tenant}=await admin(req);
  const[items,purchases,stocks]=await withTenantTransaction(prisma,tenant.id,async tx=>[
   await tx.orderItem.findMany({where:{tenantId:tenant.id,order:{status:{in:["PAID","PROCESSING","FULFILLED"]}}},take:2000,select:{productId:true,productName:true,quantity:true,lineTotalMinor:true}}),
   await tx.purchaseOrder.findMany({where:{tenantId:tenant.id},take:1000}),await tx.warehouseStock.findMany({where:{tenantId:tenant.id},take:1000})]);
  const costs:Record<string,number>={};for(const p of purchases)if(p.productId)costs[p.productId]=p.unitCostMinor;
  const sold=items.reduce((s,i)=>s+i.quantity,0),stockQty=stocks.reduce((s,x)=>s+x.quantity,0);
  return{productProfit:productProfit(items,costs).slice(0,50),inventoryTurnover:inventoryTurnover(sold,stockQty),soldQuantity:sold,stockQuantity:stockQty,purchaseTrend:purchaseTrend(purchases)}});
 app.post("/v1/admin/enterprise-center/automation/scan",async(req)=>{const{auth,tenant}=await admin(req);assertCsrf(req,auth);
  const b=z.object({timeoutHours:z.number().int().min(1).max(720).default(24)}).parse(req.body??{});
  const{result,log}=await withTenantTransaction(prisma,tenant.id,async tx=>{
  const stocks=await tx.warehouseStock.findMany({where:{tenantId:tenant.id},take:1000});
  const orders=await tx.order.findMany({where:{tenantId:tenant.id},take:1000,select:{orderNo:true,status:true,createdAt:true}});
  const scan=automationScan(stocks,orders,new Date(),b.timeoutHours);
  const scanLog=await tx.automationLog.create({data:{tenantId:tenant.id,ruleId:"system-scan",status:scan.total?"SUCCESS":"SKIPPED",message:`低库存 ${scan.lowStock.length}，订单超时 ${scan.timeoutOrders.length}`}});
  return{result:scan,log:scanLog}});
  await writeTenantAudit(prisma,tenant.id,auth.user.id,"enterprise_center.automation_scan",String(result.total),tenant.id);
  return{...result,log}});
}
