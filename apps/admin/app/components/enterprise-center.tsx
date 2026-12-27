"use client";

import { readStoredPreferences, t, type SupportedLocale } from "../lib/i18n";

const money = (v: any) => (typeof v === "number" ? `¥${(v / 100).toFixed(2)}` : "-");

function List({
  title,
  items,
  emptyText,
  render,
}: {
  title: string;
  items: any[];
  emptyText: string;
  render: (x: any) => string;
}) {
  return (
    <section className="card">
      <h2>{title}</h2>
      {items?.length ? (
        <ul className="list">
          {items.slice(0, 20).map((x, i) => (
            <li key={x.id ?? i}>
              <div>
                <strong>{render(x)}</strong>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">{emptyText}</p>
      )}
    </section>
  );
}

export function EnterpriseCenter({
  data,
  onAction,
  onCreate,
  locale = readStoredPreferences().locale,
}: {
  data: any;
  onAction: (path: string) => void;
  onCreate?: (event: any, path: string, fields: string[], numeric?: string[]) => void;
  locale?: SupportedLocale;
}) {
  const tr = (key: string, vars?: Record<string, string | number>) => t(locale, key, vars);
  if (!data) {
    return (
      <section className="card">
        <h2>{tr("enterprise.title")}</h2>
        <p className="muted">{tr("enterprise.loading")}</p>
      </section>
    );
  }
  const ent = data.enterprise ?? data.summary ?? {};
  const s = { ...(ent.analytics ?? {}), ...ent };
  const r = data.reconciliation ?? {};
  const m = data.monthly ?? {};
  const bi = data.bi ?? {};
  const empty = tr("common.noData");
  return (
    <>
      <section className="hero-card">
        <p className="eyebrow">ENTERPRISE CENTER</p>
        <h1>{tr("enterprise.title")}</h1>
        <p className="muted">{tr("enterprise.subtitle")}</p>
        <div className="inline-actions">
          <button onClick={() => onAction("/v1/admin/enterprise-center/automation/scan")}>
            {tr("enterprise.scan")}
          </button>
          <button onClick={() => onAction("/v1/admin/enterprise-center/automation/run-due")}>
            {tr("enterprise.runDue")}
          </button>
        </div>
      </section>
      <div className="grid">
        <section className="card">
          <h2>{tr("enterprise.overview")}</h2>
          <p>
            {tr("enterprise.overviewLine", {
              orders: s.orderCount ?? s.orders ?? 0,
              sales: money(s.salesMinor),
              refund: money(s.refundMinor),
            })}
          </p>
          <p className="muted">
            {tr("enterprise.overviewSub", {
              lowStock: s.lowStockCount ?? 0,
              afterSales: s.afterSalesPending ?? 0,
            })}
          </p>
        </section>
        <section className="card">
          <h2>{tr("enterprise.reconciliation")}</h2>
          <p>
            {tr("enterprise.incomeExpenseRefund", {
              income: money(r.incomeMinor),
              expense: money(r.expenseMinor),
              refund: money(r.refundMinor),
            })}
          </p>
          <p className="muted">
            {tr(r.balanced ? "enterprise.differenceBalanced" : "enterprise.differenceCheck", {
              difference: money(r.differenceMinor ?? r.totalDifferenceMinor),
            })}
          </p>
        </section>
        <section className="card">
          <h2>{tr("enterprise.monthly")}</h2>
          <p>
            {tr("enterprise.incomeExpense", {
              income: money(m.incomeMinor),
              expense: money(m.expenseMinor),
            })}
          </p>
          <p className="muted">
            {tr("enterprise.refundNet", { refund: money(m.refundMinor), net: money(m.netMinor) })}
          </p>
        </section>
        <section className="card">
          <h2>{tr("enterprise.bi")}</h2>
          <p>{tr("enterprise.turnover", { value: bi.inventoryTurnover ?? bi.turnoverRate ?? "-" })}</p>
          <p className="muted">{tr("enterprise.biHint")}</p>
        </section>
      </div>
      <div className="grid">
        <List
          title={tr("enterprise.replenishment")}
          emptyText={empty}
          items={data.replenishment?.suggestions ?? data.replenishment ?? []}
          render={(x) =>
            tr("enterprise.replenishmentItem", {
              name: x.productName ?? x.productId ?? "-",
              current: x.quantity ?? x.currentQuantity ?? 0,
              suggested: x.suggestedQuantity ?? x.reorderQuantity ?? 0,
              urgency: x.urgency ?? "",
            })
          }
        />
        <List
          title={tr("enterprise.supplierRating")}
          emptyText={empty}
          items={data.suppliers?.suppliers ?? data.suppliers?.insights ?? data.suppliers ?? []}
          render={(x) =>
            tr("enterprise.supplierItem", {
              name: x.supplierName ?? x.name ?? "-",
              grade: x.grade ?? x.rating ?? "-",
              score: x.averageScore ?? x.score ?? "-",
            })
          }
        />
        <List
          title={tr("enterprise.lifecycle")}
          emptyText={empty}
          items={data.lifecycle?.customers ?? data.lifecycle?.items ?? []}
          render={(x) =>
            tr("enterprise.lifecycleItem", {
              email: x.email ?? x.customerEmail ?? "-",
              stage: x.stage ?? x.lifecycleStage ?? "-",
              amount: money(x.amountMinor ?? x.totalMinor),
            })
          }
        />
        <List
          title={tr("enterprise.productProfit")}
          emptyText={empty}
          items={bi.products ?? bi.productProfits ?? []}
          render={(x) =>
            tr("enterprise.profitItem", {
              name: x.productName ?? x.name ?? "-",
              quantity: x.quantity ?? x.soldQuantity ?? 0,
              profit: x.profitMinor == null ? tr("enterprise.costMissing") : money(x.profitMinor),
            })
          }
        />
        <List
          title={tr("enterprise.purchaseTrend")}
          emptyText={empty}
          items={bi.purchaseTrend ?? bi.purchases ?? []}
          render={(x) =>
            tr("enterprise.purchaseItem", {
              month: x.month ?? "-",
              amount: money(x.amountMinor ?? x.totalMinor),
              count: x.count ?? x.orderCount ?? 0,
            })
          }
        />
        <List
          title={tr("enterprise.automation")}
          emptyText={empty}
          items={data.summary?.automationRules ?? data.enterprise?.automationRules ?? []}
          render={(x) =>
            tr("enterprise.automationItem", {
              name: x.name ?? "-",
              state: tr(x.enabled ? "common.enabled" : "common.disabled"),
              trigger: x.trigger ?? "-",
            })
          }
        />
      </div>

      <section className="card">
        <h2>经营处理</h2>
        <div className="stats-grid">
          <div><small>客户数</small><strong>{s.customerCount ?? 0}</strong></div>
          <div><small>库存总量</small><strong>{s.inventoryQuantity ?? 0}</strong></div>
          <div><small>低库存</small><strong>{s.lowStockCount ?? 0}</strong></div>
          <div><small>供应商应付</small><strong>{money(s.supplierPayableMinor)}</strong></div>
          <div><small>库区 / 批次</small><strong>{ent.zones?.length ?? 0} / {ent.batches?.length ?? 0}</strong></div>
          <div><small>自动化规则</small><strong>{ent.rules?.length ?? 0}</strong></div>
          <div><small>安全事件</small><strong>{ent.events?.length ?? 0}</strong></div>
          <div><small>商家子订单</small><strong>{ent.subOrders?.length ?? 0}</strong></div>
        </div>
        {onCreate ? (
          <div className="grid">
            <form className="compact-form" onSubmit={(e) => onCreate(e, "/v1/admin/enterprise-center/automation-rules", ["name", "trigger", "condition", "action", "retryLimit"], ["retryLimit"])}>
              <h3>新增自动化规则</h3>
              <label>规则名称<input name="name" required /></label>
              <label>触发条件<input name="trigger" required placeholder="如 low-stock" /></label>
              <label>条件说明<input name="condition" /></label>
              <label>执行动作<input name="action" required placeholder="如 通知管理员补货" /></label>
              <label>重试次数<input name="retryLimit" type="number" min="0" max="10" defaultValue="3" /></label>
              <button className="button button-primary">保存规则</button>
            </form>
            <form className="compact-form" onSubmit={(e) => onCreate(e, "/v1/admin/enterprise-center/quotes", ["supplierName", "productName", "unitCostMinor", "minQuantity", "leadDays"], ["unitCostMinor", "minQuantity", "leadDays"])}>
              <h3>新增供应商报价</h3>
              <label>供应商<input name="supplierName" required /></label>
              <label>商品<input name="productName" required /></label>
              <label>单价（元）<input name="unitCostMinor" type="number" min="0" step="0.01" required /></label>
              <label>起订量<input name="minQuantity" type="number" min="1" defaultValue="1" /></label>
              <label>交期（天）<input name="leadDays" type="number" min="0" defaultValue="0" /></label>
              <button className="button button-primary">保存报价</button>
            </form>
            <form className="compact-form" onSubmit={(e) => onCreate(e, "/v1/admin/enterprise-center/security-events", ["type", "detail"])}>
              <h3>登记安全事件</h3>
              <label>类型<input name="type" required placeholder="如 异常登录复核" /></label>
              <label>详情<textarea name="detail" rows={3} /></label>
              <button className="button button-primary">登记事件</button>
            </form>
          </div>
        ) : null}
        {ent.rules?.length ? (
          <ul className="list">{ent.rules.map((x: any) => <li key={x.id}><div><strong>{x.name}</strong><small>{x.trigger} · {x.action} · 重试 {x.retryLimit} 次</small><div className="inline-actions"><button onClick={() => onAction(`/v1/admin/enterprise-center/automation-rules/${x.id}/run`)}>立即执行</button></div></div><span className="status">{x.enabled ? "启用" : "停用"}</span></li>)}</ul>
        ) : <p className="muted">暂无自动化规则，可在上方新增。</p>}
      </section>
      <div className="grid">
        <List title="客户分层" emptyText={empty} items={ent.customers ?? []} render={(x) => `${x.email} · ${x.segment ?? ""} · ${x.level ?? ""} · 订单 ${x.orders} · ${money(x.amountMinor)}`} />
        <List title="供应商报价" emptyText={empty} items={ent.quotes ?? []} render={(x) => `${x.supplierName} · ${x.productName} · ${money(x.unitCostMinor)} · 起订 ${x.minQuantity} · 交期 ${x.leadDays} 天`} />
        <List title="库存批次" emptyText={empty} items={ent.batches ?? []} render={(x) => `${x.batchNo} · 数量 ${x.quantity} · 可用 ${x.availableQuantity ?? x.quantity} · 锁定 ${x.lockedQuantity ?? 0}`} />
        <List title="库区" emptyText={empty} items={ent.zones ?? []} render={(x) => `${x.name}${x.shelf ? ` · ${x.shelf}` : ""}${x.location ? ` · ${x.location}` : ""}`} />
        <List title="自动化执行日志" emptyText={empty} items={ent.logs ?? []} render={(x) => `${x.status} · ${x.message ?? ""}`} />
        <List title="安全事件" emptyText={empty} items={ent.events ?? []} render={(x) => `${x.type} · ${x.detail ?? ""}`} />
        <List title="商家子订单" emptyText={empty} items={ent.subOrders ?? []} render={(x) => `${x.merchantName ?? ""} · ${x.status ?? ""} · ${money(x.lineTotalMinor ?? x.totalMinor)}`} />
      </div>
    </>
  );
}
