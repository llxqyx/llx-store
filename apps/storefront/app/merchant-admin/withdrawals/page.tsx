"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, formatPrice } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { useMerchant } from "../merchant-shell";
import {
  asArray, asNumber, errorText, label, Notice, PAGE_SIZE, Pagination,
  payoutMethodLabel, withdrawalStatusLabel,
} from "../ui";

interface Withdrawal {
  id: string; amountMinor: number; currency: string;
  payoutMethod: string; payoutAccountName: string;
  payoutAccountMasked: string; status: string;
  reviewNote: string | null; createdAt: string;
  reviewedAt: string | null; paidAt: string | null;
}
interface Balance {
  currency: string; availableMinor: number;
  withdrawalHeldMinor: number; withdrawalPaidMinor: number;
  pendingSettlementNetMinor: number;
}

export default function MerchantWithdrawalsPage() {
  const { merchant, frozen } = useMerchant();
  const [items, setItems] = useState<Withdrawal[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [balance, setBalance] = useState<Balance | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [useDefault, setUseDefault] = useState(Boolean(merchant.payoutAccountMasked));
  const [method, setMethod] = useState("BANK");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (status) params.set("status", status);
      const result = await api<{ items: Withdrawal[]; total: number; balances: Balance[] }>(
        `/v1/merchant/withdrawals?${params}`,
      );
      setItems(asArray(result.items));
      setTotal(asNumber(result.total));
      const balances = asArray<Balance>(result.balances);
      setBalance(balances.find((row) => row.currency === "CNY") ?? balances[0] ?? null);
    } catch (loadError) {
      setError(errorText(loadError, "提现记录加载失败"));
    } finally {
      setLoading(false);
    }
  }, [page, status]);

  useEffect(() => { void load(); }, [load]);

  async function withdraw(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const amount = Number(form.get("amount"));
    if (!Number.isFinite(amount) || amount <= 0) {
      setError("请填写正确的提现金额。");
      return;
    }
    const amountMinor = Math.round(amount * 100);
    if (balance && amountMinor > balance.availableMinor) {
      setError(`提现金额不能超过可提现余额 ${formatPrice(balance.availableMinor, balance.currency)}。`);
      return;
    }
    setSubmitting(true);
    setError(null);
    setMessage(null);
    try {
      await api("/v1/merchant/withdrawals", {
        method: "POST",
        body: JSON.stringify(
          useDefault && merchant.payoutAccountMasked
            ? { amountMinor }
            : {
                amountMinor,
                payoutMethod: method,
                payoutAccountName: String(form.get("accountName") ?? "").trim(),
                payoutAccount: String(form.get("accountNo") ?? "").trim(),
              },
        ),
      });
      formElement.reset();
      setMessage("提现申请已提交，等待店铺管理员审核打款。");
      await load();
    } catch (submitError) {
      setError(errorText(submitError, "提现申请提交失败"));
    } finally {
      setSubmitting(false);
    }
  }

  async function cancel(item: Withdrawal) {
    if (!window.confirm(`确认取消这笔 ${formatPrice(item.amountMinor, item.currency)} 的提现申请吗？`)) return;
    setBusyId(item.id);
    setError(null);
    setMessage(null);
    try {
      await api(`/v1/merchant/withdrawals/${item.id}/cancel`, { method: "POST", body: "{}" });
      setMessage("提现申请已取消，金额已释放回可提现余额。");
      await load();
    } catch (cancelError) {
      setError(errorText(cancelError, "取消提现失败"));
    } finally {
      setBusyId(null);
    }
  }

  const currency = balance?.currency ?? "CNY";

  return (
    <div className="mc-page">
      <Notice error={error} message={message} />
      <section className="mc-stat-grid mc-stat-grid-4" aria-label="提现余额">
        <div className="mc-stat-card"><span>可提现余额</span>
          <strong>{formatPrice(balance?.availableMinor ?? 0, currency)}</strong><small>可立即申请</small></div>
        <div className="mc-stat-card"><span>待结算金额</span>
          <strong>{formatPrice(balance?.pendingSettlementNetMinor ?? 0, currency)}</strong><small>审核后入账</small></div>
        <div className="mc-stat-card"><span>提现处理中</span>
          <strong>{formatPrice(balance?.withdrawalHeldMinor ?? 0, currency)}</strong><small>待审核/待打款</small></div>
        <div className="mc-stat-card"><span>累计已提现</span>
          <strong>{formatPrice(balance?.withdrawalPaidMinor ?? 0, currency)}</strong><small>已打款到账</small></div>
      </section>

      <section className="mc-card">
        <div className="mc-card-head"><h2>申请提现</h2><small>管理员审核后线下打款</small></div>
        <form className="mc-form" onSubmit={withdraw}>
          <div className="mc-form-grid">
            <label>
              提现金额（元）
              <input name="amount" type="number" min="0.01" step="0.01" required inputMode="decimal"
                max={balance ? balance.availableMinor / 100 : undefined} />
            </label>
            {merchant.payoutAccountMasked ? (
              <label className="mc-checkbox">
                <input type="checkbox" checked={useDefault}
                  onChange={(event) => setUseDefault(event.target.checked)} />
                使用默认收款账号（{label(payoutMethodLabel, merchant.payoutMethod)} {merchant.payoutAccountMasked}）
              </label>
            ) : (
              <p className="mc-muted">
                尚未设置默认收款账号，可在本次填写，或先到
                <Link href="/merchant-admin/settings">商家设置</Link>保存。
              </p>
            )}
            {!(useDefault && merchant.payoutAccountMasked) ? (
              <>
                <label>
                  收款方式
                  <select value={method} onChange={(event) => setMethod(event.target.value)}>
                    <option value="BANK">银行卡</option>
                    <option value="ALIPAY">支付宝</option>
                    <option value="WECHAT">微信</option>
                  </select>
                </label>
                <label>
                  收款人姓名
                  <input name="accountName" required maxLength={80} autoComplete="name" />
                </label>
                <label className="mc-wide">
                  收款账号
                  <input name="accountNo" required minLength={4} maxLength={64}
                    placeholder={method === "BANK" ? "银行卡号" : method === "ALIPAY" ? "支付宝账号" : "微信号"} />
                </label>
              </>
            ) : null}
          </div>
          <div className="mc-actions">
            <button type="submit" className="mc-btn mc-btn-primary"
              disabled={submitting || frozen || (balance?.availableMinor ?? 0) <= 0}>
              {submitting ? "正在提交…" : "提交提现申请"}
            </button>
            {(balance?.availableMinor ?? 0) <= 0 ? (
              <small className="mc-muted">暂无可提现余额，结算入账后可申请。</small>
            ) : null}
          </div>
        </form>
      </section>

      <section className="mc-card">
        <div className="mc-card-head"><h2>提现记录</h2></div>
        <div className="mc-tabs" role="tablist" aria-label="提现状态">
          {[
            { value: "", text: "全部" },
            { value: "PENDING", text: "待审核" },
            { value: "APPROVED", text: "待打款" },
            { value: "PAID", text: "已打款" },
            { value: "REJECTED", text: "已拒绝" },
            { value: "CANCELLED", text: "已取消" },
          ].map((tab) => (
            <button key={tab.value} type="button" role="tab"
              aria-selected={status === tab.value}
              className={status === tab.value ? "active" : ""}
              onClick={() => { setPage(1); setStatus(tab.value); }}>
              {tab.text}
            </button>
          ))}
        </div>
        {loading ? <div className="mc-empty">正在加载提现记录…</div> : null}
        {!loading && items.length === 0 ? <div className="mc-empty">暂无提现记录。</div> : null}
        {!loading && items.length > 0 ? (
          <div className="mc-table-wrap">
            <table className="mc-table">
              <thead>
                <tr><th>申请时间</th><th>金额</th><th>收款方式</th><th>收款账号</th><th>状态</th><th>操作</th></tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td>{formatDateTime(item.createdAt)}
                      {item.paidAt ? <small>打款于 {formatDateTime(item.paidAt)}</small> : null}</td>
                    <td><strong>{formatPrice(item.amountMinor, item.currency)}</strong></td>
                    <td>{label(payoutMethodLabel, item.payoutMethod)}</td>
                    <td>{item.payoutAccountName} {item.payoutAccountMasked}</td>
                    <td>
                      <span className="mc-badge">{label(withdrawalStatusLabel, item.status)}</span>
                      {item.reviewNote ? <small>{item.reviewNote}</small> : null}
                    </td>
                    <td>
                      {item.status === "PENDING" ? (
                        <button type="button" className="mc-btn mc-btn-small mc-btn-danger"
                          disabled={busyId === item.id} onClick={() => void cancel(item)}>
                          取消申请
                        </button>
                      ) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        <Pagination page={page} total={total} pageSize={PAGE_SIZE} onPage={setPage} />
      </section>
    </div>
  );
}
