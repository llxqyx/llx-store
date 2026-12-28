"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { formatDateTime } from "../lib/format";

/**
 * 商家后台只读「LLX Pay 收款状态」：只展示启用/模式/最近通知，
 * 不展示 credentialId、密钥等配置。数据来自
 * GET /v1/admin/llx-pay/status（按当前租户隔离）。
 */
interface LlxPayStatus {
  configured: boolean;
  enabled: boolean;
  mode: "TEST" | "PROD" | null;
  lastNotifyAt: string | null;
  lastNotifyResult: string | null;
  provisionStatus: string | null;
}

export function LlxPayStatusCard() {
  const [status, setStatus] = useState<LlxPayStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setStatus(await api<LlxPayStatus>("/v1/admin/llx-pay/status"));
      setError(null);
    } catch (loadError) {
      setStatus(null);
      setError(loadError instanceof Error ? loadError.message : "状态加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <section className="mc-card" aria-label="LLX Pay 收款状态">
      <div className="mc-card-head">
        <h2>LLX Pay 收款状态</h2>
        <small>只读，配置由店铺管理员在后台维护</small>
      </div>
      {loading ? (
        <p className="mc-muted">正在加载…</p>
      ) : error ? (
        <p className="mc-muted">暂时无法查看 LLX Pay 状态：{error}</p>
      ) : status ? (
        <div className="mc-table-wrap">
          <table className="mc-table">
            <tbody>
              <tr>
                <th>状态</th>
                <td>
                  <span className="mc-badge">
                    {!status.configured ? "未开通" : status.enabled ? "已启用" : "已停用"}
                  </span>
                </td>
              </tr>
              <tr>
                <th>模式</th>
                <td>
                  {status.mode === "TEST"
                    ? "测试模式（不产生真实扣款）"
                    : status.mode === "PROD"
                      ? "正式模式"
                      : "—"}
                </td>
              </tr>
              <tr>
                <th>最近通知</th>
                <td>
                  {status.lastNotifyAt
                    ? `${formatDateTime(status.lastNotifyAt)}${status.lastNotifyResult ? ` · ${status.lastNotifyResult}` : ""}`
                    : "暂无"}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="mc-actions">
        <button type="button" className="mc-btn" onClick={() => void load()}>刷新状态</button>
      </div>
    </section>
  );
}
