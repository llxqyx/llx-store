"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, formatPrice } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { asArray, asNumber, commissionText, errorText, label, Notice, PAGE_SIZE, Pagination, settlementStatusLabel, withdrawalStatusLabel } from "../ui";
import { useMerchant } from "../merchant-shell";
import { LlxPayStatusCard } from "../llx-pay-status";

interface Settlement {
  id: string; orderNo: string; grossMinor: number;
  commissionRateBps: number; commissionMinor: number;
  netMinor: number; currency: string; itemCount: number;
  status: string; reviewNote: string | null; createdAt: string;
}
interface LedgerEntry {
  id: string; type: string; status: string; orderNo: string | null;
  grossMinor: number | null; commissionMinor: number | null;
  amountMinor: number; currency: string; createdAt: string;
}
interface BalanceSummary {
  availableMinor: number; frozenMinor: number;
  pendingMinor: number; withdrawnMinor: number; currency: string;
}

export default function MerchantSettlementsPage() {
  const { merchant } = useMerchant();
  const [balance, setBalance] = useState<BalanceSummary | null>(null);
  const [items, setItems] = useState<Settlement[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (status) params.set("status", status);
      const [settlementResult, ledgerResult] = await Promise.all([
        api<{ summary: BalanceSummary; items: Settlement[]; total: number }>(
          `/v1/merchant/settlements?${params}`,
        ),
        api<{ items: LedgerEntry[] }>(`/v1/merchant/ledger?page=1&pageSize=${PAGE_SIZE}`),
      ]);
      setBalance(settlementResult.summary ?? null);
      setItems(asArray(settlementResult.items));
      setTotal(asNumber(settlementResult.total));
      setLedger(asArray(ledgerResult.items));
    } catch (loadError) {
      setError(errorText(loadError, "结算信息加载失败"));
    } finally {
      setLoading(false);
    }
  }, [page, status]);

  useEffect(() => { void load(); }, [load]);

  const currency = balance?.currency ?? "CNY";
  const cards = [
    { label: "可提现余额", value: formatPrice(balance?.availableMinor ?? 0, currency), hint: "已入账且未占用" },
    { label: "待结算金额", value: formatPrice(balance?.pendingMinor ?? 0, currency), hint: "结算单待管理员审核" },
    { label: "提现处理中", value: formatPrice(balance?.frozenMinor ?? 0, currency), hint: "已申请未打款" },
    { label: "累计已提现", value: formatPrice(balance?.withdrawnMinor ?? 0, currency), hint: `平台佣金率 ${commissionText(merchant.commissionRateBps)}` },
  ];

  return (
    <div className="mc-page">
      <Notice error={error} message={null} />
      <section className="mc-stat-grid mc-stat-grid-4" aria-label="结算余额">
        {cards.map((card) => (
          <div key={card.label} className="mc-stat-card">
            <span>{card.label}</span><strong>{card.value}</strong><small>{card.hint}</small>
          </div>
        ))}
      </section>
      <div className="mc-actions">
        <Link className="mc-btn mc-btn-primary" href="/merchant-admin/withdrawals">去提现</Link>
        <button type="button" className="mc-btn" onClick={() => void load()}>刷新</button>
      </div>

      <LlxPayStatusCard />

      <section className="mc-card">
        <div className="mc-card-head"><h2>结算单</h2><small>按订单生成，审核通过后计入可提现余额</small></div>
        <div className="mc-tabs" role="tablist" aria-label="结算状态">
          {[
            { value: "", text: "全部" },
            { value: "PENDING", text: "待审核" },
            { value: "APPROVED", text: "已入账" },
            { value: "REJECTED", text: "已拒绝" },
          ].map((tab) => (
            <button key={tab.value} type="button" role="tab"
              aria-selected={status === tab.value}
              className={status === tab.value ? "active" : ""}
              onClick={() => { setPage(1); setStatus(tab.value); }}>
              {tab.text}
            </button>
          ))}
        </div>
        {loading ? <div className="mc-empty">正在加载结算单…</div> : null}
        {!loading && items.length === 0 ? (
          <div className="mc-empty">暂无结算单。订单付款后由管理员生成结算，审核通过即可提现。</div>
        ) : null}
        {!loading && items.length > 0 ? (
          <div className="mc-table-wrap">
            <table className="mc-table">
              <thead>
                <tr><th>订单号</th><th>生成时间</th><th>商品金额</th><th>平台佣金</th><th>结算净额</th><th>状态</th></tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td>{item.orderNo}<small>{item.itemCount} 件商品</small></td>
                    <td>{formatDateTime(item.createdAt)}</td>
                    <td>{formatPrice(item.grossMinor, item.currency)}</td>
                    <td>{formatPrice(item.commissionMinor, item.currency)}
                      <small>{commissionText(item.commissionRateBps)}</small></td>
                    <td><strong>{formatPrice(item.netMinor, item.currency)}</strong></td>
                    <td>
                      <span className="mc-badge">{label(settlementStatusLabel, item.status)}</span>
                      {item.reviewNote ? <small>{item.reviewNote}</small> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        <Pagination page={page} total={total} pageSize={PAGE_SIZE} onPage={setPage} />
      </section>

      <section className="mc-card">
        <div className="mc-card-head"><h2>资金流水</h2><small>结算入账与提现支出</small></div>
        {ledger.length ? (
          <div className="mc-table-wrap">
            <table className="mc-table">
              <thead><tr><th>时间</th><th>类型</th><th>关联订单</th><th>金额</th><th>状态</th></tr></thead>
              <tbody>
                {ledger.map((entry) => (
                  <tr key={`${entry.type}-${entry.id}`}>
                    <td>{formatDateTime(entry.createdAt)}</td>
                    <td>{entry.type === "SETTLEMENT" ? "结算入账" : "提现"}</td>
                    <td>{entry.orderNo ?? "—"}</td>
                    <td className={entry.amountMinor >= 0 ? "mc-success" : "mc-danger"}>
                      {entry.amountMinor >= 0 ? "+" : "−"}{formatPrice(Math.abs(entry.amountMinor), entry.currency)}
                    </td>
                    <td>
                      <span className="mc-badge">
                        {entry.type === "SETTLEMENT"
                          ? label(settlementStatusLabel, entry.status)
                          : label(withdrawalStatusLabel, entry.status)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="mc-muted">暂无资金流水。</p>}
      </section>
    </div>
  );
}
