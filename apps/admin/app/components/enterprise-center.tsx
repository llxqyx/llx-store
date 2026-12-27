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
  locale = readStoredPreferences().locale,
}: {
  data: any;
  onAction: (path: string) => void;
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
  const s = data.summary ?? {};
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
    </>
  );
}
