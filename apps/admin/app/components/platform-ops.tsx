"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";

/**
 * 合并后的运营页组件：推广员、仓库库存与调拨、财务审批。
 * 三者共用 /v1/admin/next-center 数据，分别挂在
 * /platform/referrals、/platform/warehouse-stock、/platform/finance-ledger
 * （审批与流水、资金账户同页，不再单独占菜单）。
 */

export type PlatformOpsRequest = <T>(path: string, init?: RequestInit) => Promise<T>;
export type PlatformOpsFeature = "referrals" | "warehouse-stock" | "finance-approvals";

interface Referral {
  id: string;
  code: string;
  commissionRateBps: number;
  active: boolean;
  email: string | null;
  displayName: string | null;
  paidOrders: number;
  paidAmountMinor: number;
  commissionMinor: number;
  attributedOrders: number;
}

interface Warehouse { id: string; name: string; active: boolean }
interface ProductLite { id: string; name: string; sku: string; stock: number; status: string }
interface Stock {
  id: string; warehouseId: string; productId: string;
  warehouseName: string; productName: string;
  quantity: number; warningQuantity: number; lowStock: boolean;
}
interface Movement {
  id: string; warehouseId: string | null; productId: string;
  type: string; quantity: number; reference: string | null;
  note: string | null; createdAt: string;
}
interface Approval {
  id: string; type: string; amountMinor: number;
  reference: string | null; reason: string | null;
  status: string; reviewNote: string | null; createdAt: string;
}
interface NextCenter {
  referrals: Referral[];
  warehouses: Warehouse[];
  products: ProductLite[];
  warehouseStocks: Stock[];
  inventoryMovements: Movement[];
  financeApprovals: Approval[];
}

const yuan = (minor: number) => `¥${(minor / 100).toFixed(2)}`;
const approvalTypeLabel: Record<string, string> = {
  WITHDRAWAL: "提现", REFUND: "退款", SETTLEMENT: "结算",
  ADJUSTMENT: "调整", LARGE_TRANSACTION: "大额交易",
};
const approvalStatusLabel: Record<string, string> = {
  PENDING: "待审批", APPROVED: "已批准", REJECTED: "已拒绝",
};
const movementLabel: Record<string, string> = {
  INBOUND: "入库", OUTBOUND: "出库", TRANSFER: "调拨",
  TRANSFER_OUT: "调出", TRANSFER_IN: "调入", COUNT: "盘点", ADJUSTMENT: "调整",
};

export function PlatformOps({ request, feature }: { request: PlatformOpsRequest; feature: PlatformOpsFeature }) {
  const [data, setData] = useState<NextCenter | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    try {
      setData(await request<NextCenter>("/v1/admin/next-center"));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "加载失败，请刷新重试");
    }
  }, [request]);

  useEffect(() => { void load(); }, [load]);

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
      setMessage(done);
      await load();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "操作失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  const post = (path: string, body: unknown) =>
    request(path, { method: "POST", body: JSON.stringify(body) });

  if (!data) {
    return (
      <section className="card">
        {error ? <div className="alert alert-error">{error}</div> : <p className="muted">正在加载…</p>}
      </section>
    );
  }

  const alerts = (
    <>
      {error ? <div className="alert alert-error">{error}</div> : null}
      {message ? <div className="alert alert-success">{message}</div> : null}
    </>
  );

  if (feature === "referrals") {
    const rows = data.referrals.filter((r) =>
      !query || `${r.email ?? ""} ${r.displayName ?? ""} ${r.code}`.toLowerCase().includes(query.toLowerCase()));
    return (
      <section className="card">
        <h2 id="referrals">推广员</h2>
        <p className="muted">
          按已注册用户邮箱开通推广员，生成专属推广码。客户结算时填写推广码（或通过带 ?ref=推广码 的链接进入），
          订单支付后按订单下单时费率计佣；退款订单不计佣，推广员不能用自己的码下单。佣金为应付统计，实际打款走财务流水记录。
        </p>
        {alerts}
        <div className="stats-grid">
          <div><small>推广员</small><strong>{data.referrals.length}</strong></div>
          <div><small>启用中</small><strong>{data.referrals.filter((r) => r.active).length}</strong></div>
          <div><small>已支付归因订单</small><strong>{data.referrals.reduce((s, r) => s + r.paidOrders, 0)}</strong></div>
          <div><small>累计应付佣金</small><strong>{yuan(data.referrals.reduce((s, r) => s + r.commissionMinor, 0))}</strong></div>
        </div>
        <form
          className="compact-form"
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const target = event.currentTarget;
            void run(async () => {
              await post("/v1/admin/next-center/referrals", {
                email: String(form.get("email") ?? "").trim(),
                code: String(form.get("code") ?? "").trim() || undefined,
                commissionRateBps: Math.round(Number(form.get("ratePercent") || 5) * 100),
              });
              target.reset();
            }, "推广员已开通");
          }}
        >
          <h3>开通推广员</h3>
          <label>用户邮箱（须已注册）<input name="email" type="email" required placeholder="对方注册邮箱" /></label>
          <label>推广码（不填自动生成）<input name="code" maxLength={40} placeholder="如 LINXI01" autoComplete="off" /></label>
          <label>佣金率（%）<input name="ratePercent" type="number" min="0" max="100" step="0.01" defaultValue="5" required /></label>
          <button className="button button-primary" type="submit" disabled={busy}>开通</button>
        </form>
        <label>搜索推广员<input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="邮箱、名字或推广码" /></label>
        {rows.length === 0 ? <p className="muted">暂无推广员，按上方表单开通后会显示在这里。</p> : (
          <ul className="list">
            {rows.map((r) => (
              <li key={r.id}>
                <div>
                  <strong>{r.displayName ?? r.email ?? r.code}</strong>
                  <small>
                    {r.email ?? "邮箱未知"} · 推广码 {r.code} · 佣金率 {(r.commissionRateBps / 100).toFixed(2)}%
                    {" "}· 归因订单 {r.attributedOrders}（已支付 {r.paidOrders}，{yuan(r.paidAmountMinor)}）
                    {" "}· 应付佣金 {yuan(r.commissionMinor)}
                  </small>
                  <form
                    className="inline-actions"
                    onSubmit={(event: FormEvent<HTMLFormElement>) => {
                      event.preventDefault();
                      const form = new FormData(event.currentTarget);
                      void run(() => request(`/v1/admin/next-center/referrals/${r.id}`, {
                        method: "PATCH",
                        body: JSON.stringify({
                          code: String(form.get("code") ?? "").trim(),
                          commissionRateBps: Math.round(Number(form.get("ratePercent") || 0) * 100),
                        }),
                      }), "推广员已更新（新费率只影响之后的新订单）");
                    }}
                  >
                    <input name="code" defaultValue={r.code} maxLength={40} aria-label="推广码" />
                    <input name="ratePercent" type="number" min="0" max="100" step="0.01"
                      defaultValue={(r.commissionRateBps / 100).toString()} aria-label="佣金率（%）" />
                    <button type="submit" disabled={busy}>保存</button>
                    <button type="button" disabled={busy} onClick={() => {
                      const link = `${window.location.origin}/checkout?ref=${encodeURIComponent(r.code)}`;
                      void navigator.clipboard?.writeText(link)
                        .then(() => setMessage(`推广链接已复制：${link}`))
                        .catch(() => setMessage(`推广链接：${link}`));
                    }}>复制推广链接</button>
                    <button type="button" disabled={busy} onClick={() => void run(
                      () => request(`/v1/admin/next-center/referrals/${r.id}`, {
                        method: "PATCH", body: JSON.stringify({ active: !r.active }),
                      }), r.active ? "推广员已停用（新订单不能再用该推广码）" : "推广员已启用")}>
                      {r.active ? "停用" : "启用"}
                    </button>
                    <button type="button" disabled={busy} onClick={() => {
                      if (window.confirm(`删除推广员 ${r.code}？已有归因订单时系统会拒绝删除，请改用停用。`)) {
                        void run(() => request(`/v1/admin/next-center/referrals/${r.id}`, { method: "DELETE" }), "推广员已删除");
                      }
                    }}>删除</button>
                  </form>
                </div>
                <span className="status">{r.active ? "启用" : "停用"}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    );
  }

  if (feature === "warehouse-stock") {
    const activeWarehouses = data.warehouses.filter((w) => w.active);
    const rows = data.warehouseStocks.filter((s) =>
      !query || `${s.warehouseName} ${s.productName}`.includes(query));
    const warehouseOptions = activeWarehouses.map((w) => (
      <option key={w.id} value={w.id}>{w.name}</option>
    ));
    const productOptions = data.products.map((p) => (
      <option key={p.id} value={p.id}>{p.name}（{p.sku}）</option>
    ));
    return (
      <section className="card">
        <h2 id="warehouse-stock">仓库库存与调拨</h2>
        <p className="muted">按仓库维护商品库存：入库、出库、盘点调整与仓间调拨都会写库存流水；库存不足时出库/调拨会被拒绝。仓库本身在下方「仓库管理」维护。</p>
        {alerts}
        <div className="stats-grid">
          <div><small>仓库</small><strong>{data.warehouses.length}</strong></div>
          <div><small>库存记录</small><strong>{data.warehouseStocks.length}</strong></div>
          <div><small>库存总件数</small><strong>{data.warehouseStocks.reduce((s, x) => s + x.quantity, 0)}</strong></div>
          <div><small>低库存</small><strong>{data.warehouseStocks.filter((x) => x.lowStock).length}</strong></div>
        </div>
        {activeWarehouses.length === 0 || data.products.length === 0 ? (
          <p className="muted">先在下方新增仓库、并在商品管理中添加商品，才能维护仓库库存。</p>
        ) : (
          <>
            <form
              className="compact-form"
              onSubmit={(event: FormEvent<HTMLFormElement>) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                const kind = String(form.get("kind") ?? "INBOUND");
                const quantity = Math.abs(Number(form.get("quantity") || 0));
                void run(() => post("/v1/admin/next-center/inventory-adjustments", {
                  warehouseId: String(form.get("warehouseId")),
                  productId: String(form.get("productId")),
                  type: kind,
                  quantity: kind === "OUTBOUND" ? -quantity : quantity,
                  warningQuantity: Number(form.get("warningQuantity") || 5),
                  note: String(form.get("note") ?? "").trim() || undefined,
                }), "库存已更新");
              }}
            >
              <h3>入库 / 出库 / 盘点调整</h3>
              <label>仓库<select name="warehouseId" required>{warehouseOptions}</select></label>
              <label>商品<select name="productId" required>{productOptions}</select></label>
              <label>类型
                <select name="kind" defaultValue="INBOUND">
                  <option value="INBOUND">入库（增加）</option>
                  <option value="OUTBOUND">出库（减少）</option>
                  <option value="COUNT">盘点调整（增加差额）</option>
                  <option value="ADJUSTMENT">其他调整（增加）</option>
                </select>
              </label>
              <label>数量<input name="quantity" type="number" min="1" step="1" required /></label>
              <label>低库存预警线<input name="warningQuantity" type="number" min="0" step="1" defaultValue="5" /></label>
              <label>备注<input name="note" placeholder="如 采购入库单号" /></label>
              <button className="button button-primary" type="submit" disabled={busy}>保存库存变动</button>
            </form>
            <form
              className="compact-form"
              onSubmit={(event: FormEvent<HTMLFormElement>) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                void run(() => post("/v1/admin/next-center/inventory-transfers", {
                  fromWarehouseId: String(form.get("fromWarehouseId")),
                  toWarehouseId: String(form.get("toWarehouseId")),
                  productId: String(form.get("productId")),
                  quantity: Number(form.get("quantity") || 0),
                  note: String(form.get("note") ?? "").trim() || undefined,
                }), "调拨已完成");
              }}
            >
              <h3>仓间调拨</h3>
              <label>调出仓<select name="fromWarehouseId" required>{warehouseOptions}</select></label>
              <label>调入仓<select name="toWarehouseId" required>{warehouseOptions}</select></label>
              <label>商品<select name="productId" required>{productOptions}</select></label>
              <label>数量<input name="quantity" type="number" min="1" step="1" required /></label>
              <label>备注<input name="note" /></label>
              <button className="button button-primary" type="submit" disabled={busy}>执行调拨</button>
            </form>
          </>
        )}
        <label>搜索库存<input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="仓库名或商品名" /></label>
        {rows.length === 0 ? <p className="muted">暂无仓库库存记录，入库后会显示在这里。</p> : (
          <ul className="list">
            {rows.map((s) => (
              <li key={s.id}>
                <div>
                  <strong>{s.productName}</strong>
                  <small>{s.warehouseName} · 预警线 {s.warningQuantity} 件</small>
                </div>
                <span className="status">{s.quantity} 件{s.lowStock ? " · 低库存" : ""}</span>
              </li>
            ))}
          </ul>
        )}
        <h3>最近库存流水</h3>
        {data.inventoryMovements.length === 0 ? <p className="muted">暂无库存流水。</p> : (
          <ul className="list">
            {data.inventoryMovements.slice(0, 30).map((m) => (
              <li key={m.id}>
                <div>
                  <strong>{movementLabel[m.type] ?? m.type} {m.quantity > 0 ? `+${m.quantity}` : m.quantity}</strong>
                  <small>
                    {data.products.find((p) => p.id === m.productId)?.name ?? m.productId}
                    {" "}· {data.warehouses.find((w) => w.id === m.warehouseId)?.name ?? ""}
                    {m.note ? ` · ${m.note}` : ""} · {new Date(m.createdAt).toLocaleString("zh-CN")}
                  </small>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    );
  }

  const pending = data.financeApprovals.filter((a) => a.status === "PENDING");
  return (
    <section className="card">
      <h2 id="finance-approvals">财务审批与导出</h2>
      <p className="muted">提现、退款、结算等大额事项先登记审批，批准/拒绝后留痕；审批记录可导出 CSV 对账。批准只代表审批通过，实际打款仍走对应支付/结算流程。</p>
      {alerts}
      <div className="stats-grid">
        <div><small>待审批</small><strong>{pending.length}</strong></div>
        <div><small>待审批金额</small><strong>{yuan(pending.reduce((s, a) => s + a.amountMinor, 0))}</strong></div>
        <div><small>已批准</small><strong>{data.financeApprovals.filter((a) => a.status === "APPROVED").length}</strong></div>
        <div><small>已拒绝</small><strong>{data.financeApprovals.filter((a) => a.status === "REJECTED").length}</strong></div>
      </div>
      <form
        className="compact-form"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const target = event.currentTarget;
          void run(async () => {
            await post("/v1/admin/next-center/finance-approvals", {
              type: String(form.get("type")),
              amountMinor: Math.round(Number(form.get("amountYuan") || 0) * 100),
              reference: String(form.get("reference") ?? "").trim() || undefined,
              reason: String(form.get("reason") ?? "").trim() || undefined,
            });
            target.reset();
          }, "审批单已登记");
        }}
      >
        <h3>登记审批</h3>
        <label>类型
          <select name="type" defaultValue="WITHDRAWAL">
            {Object.entries(approvalTypeLabel).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        <label>金额（元）<input name="amountYuan" type="number" min="0.01" step="0.01" required /></label>
        <label>关联编号<input name="reference" placeholder="订单号 / 提现单号" /></label>
        <label>原因<input name="reason" /></label>
        <button className="button button-primary" type="submit" disabled={busy}>登记</button>
      </form>
      <div className="inline-actions">
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          const slug = new URLSearchParams(window.location.search).get("tenant")
            ?? window.localStorage.getItem("llx-admin-tenant") ?? "";
          const response = await fetch("/v1/admin/next-center/export/finance-approvals.csv", {
            credentials: "include",
            headers: slug ? { "x-tenant-slug": slug } : {},
          });
          if (!response.ok) throw new Error(`导出失败（${response.status}），请刷新后重试`);
          const url = URL.createObjectURL(await response.blob());
          const link = document.createElement("a");
          link.href = url;
          link.download = "finance-approvals.csv";
          link.click();
          URL.revokeObjectURL(url);
        }, "审批记录 CSV 已导出")}>导出审批 CSV</button>
      </div>
      {data.financeApprovals.length === 0 ? <p className="muted">暂无审批记录，登记后会显示在这里。</p> : (
        <ul className="list">
          {data.financeApprovals.map((a) => (
            <li key={a.id}>
              <div>
                <strong>{approvalTypeLabel[a.type] ?? a.type} {yuan(a.amountMinor)}</strong>
                <small>
                  {a.reference ? `关联 ${a.reference} · ` : ""}{a.reason ?? ""}
                  {a.reviewNote ? ` · 审批备注：${a.reviewNote}` : ""}
                  {" "}· {new Date(a.createdAt).toLocaleString("zh-CN")}
                </small>
                {a.status === "PENDING" ? (
                  <form
                    className="inline-actions"
                    onSubmit={(event: FormEvent<HTMLFormElement>) => {
                      event.preventDefault();
                      const form = new FormData(event.currentTarget);
                      const decision = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value");
                      void run(() => request(`/v1/admin/next-center/finance-approvals/${a.id}`, {
                        method: "PATCH",
                        body: JSON.stringify({
                          status: decision === "REJECTED" ? "REJECTED" : "APPROVED",
                          reviewNote: String(form.get("reviewNote") ?? "").trim() || undefined,
                        }),
                      }), decision === "REJECTED" ? "已拒绝" : "已批准");
                    }}
                  >
                    <input name="reviewNote" placeholder="审批备注（可选）" aria-label="审批备注" />
                    <button type="submit" name="decision" value="APPROVED" disabled={busy}>批准</button>
                    <button type="submit" name="decision" value="REJECTED" disabled={busy}>拒绝</button>
                  </form>
                ) : null}
              </div>
              <span className="status">{approvalStatusLabel[a.status] ?? a.status}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
