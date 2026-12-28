"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { formatDateTime } from "../lib/format";

/**
 * LLX Pay 配置区（总部与分站后台共用同一支付网关页）。
 * 配置按当前租户隔离：请求经后台 api() 带当前店铺标识，
 * 只读写本店铺的网关配置；密钥只写入、不回显，留空不修改。
 *
 * 接口约定：
 * - GET    /v1/admin/payment-providers（取 type=LLX_PAY / code=llx-pay 一条）
 * - POST   /v1/admin/payment-providers
 * - PATCH  /v1/admin/payment-providers/:providerId
 *          config = { apiBaseUrl, credentialId, llxMerchantId, mode }
 *          secret 走现有密钥字段，留空不改
 * - POST   /v1/admin/payment-providers/:providerId/test-connection
 *          -> { ok, latencyMs, message }
 * - GET    /v1/admin/llx-pay/status
 * - POST   /v1/admin/llx-pay/provision（为当前租户开通商户并回填配置）
 */

export type LlxPayRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

interface PaymentProvider {
  id: string;
  code: string;
  name: string;
  type: string;
  enabled: boolean;
  merchantId: string | null;
  hasSecret: boolean;
  config?: Record<string, unknown> | null;
}

interface LlxPayStatus {
  configured: boolean;
  enabled: boolean;
  mode: "TEST" | "PROD" | null;
  llxMerchantId: string | null;
  credentialIdMasked: string | null;
  lastNotifyAt: string | null;
  lastNotifyResult: string | null;
  pendingReconcileCount: number;
  lastReconcileAt: string | null;
  lastReconcileResult: string | null;
  provisionStatus: string | null;
}

interface TestResult {
  ok: boolean;
  latencyMs: number | null;
  message: string;
}

const DEFAULT_API_BASE_URL = "https://pay.llxqy.me";

function configText(config: Record<string, unknown>, key: string): string {
  const value = config[key];
  return typeof value === "string" ? value : "";
}

export function LlxPayPanel({
  request,
  canManage,
}: {
  request: LlxPayRequest;
  canManage: boolean;
}) {
  const [loading, setLoading] = useState(true);
  const [provider, setProvider] = useState<PaymentProvider | null>(null);
  const [status, setStatus] = useState<LlxPayStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [apiBaseUrl, setApiBaseUrl] = useState(DEFAULT_API_BASE_URL);
  const [mode, setMode] = useState<"TEST" | "PROD">("TEST");
  const [credentialId, setCredentialId] = useState("");
  const [llxMerchantId, setLlxMerchantId] = useState("");
  const [secret, setSecret] = useState("");
  const [savedSnapshot, setSavedSnapshot] = useState("");

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [provisioning, setProvisioning] = useState(false);

  const snapshotOf = (values: {
    enabled: boolean; apiBaseUrl: string; mode: string;
    credentialId: string; llxMerchantId: string;
  }) => JSON.stringify(values);
  const dirty = snapshotOf({ enabled, apiBaseUrl, mode, credentialId, llxMerchantId }) !== savedSnapshot
    || secret !== "";

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [providerResult, statusResult] = await Promise.all([
        request<{ items: PaymentProvider[] }>("/v1/admin/payment-providers"),
        request<LlxPayStatus>("/v1/admin/llx-pay/status").catch((statusLoadError) => {
          setStatusError(
            statusLoadError instanceof Error ? statusLoadError.message : "状态接口加载失败",
          );
          return null;
        }),
      ]);
      const found = (providerResult.items ?? []).find(
        (item) => item.type === "LLX_PAY" || item.code === "llx-pay",
      ) ?? null;
      setProvider(found);
      if (statusResult) {
        setStatus(statusResult);
        setStatusError(null);
      }
      const config = found?.config ?? {};
      const next = {
        enabled: found?.enabled ?? statusResult?.enabled ?? false,
        apiBaseUrl: configText(config, "apiBaseUrl") || DEFAULT_API_BASE_URL,
        mode: (configText(config, "mode") === "PROD" || statusResult?.mode === "PROD"
          ? "PROD"
          : "TEST") as "TEST" | "PROD",
        credentialId: configText(config, "credentialId"),
        llxMerchantId: configText(config, "llxMerchantId")
          || found?.merchantId
          || statusResult?.llxMerchantId
          || "",
      };
      setEnabled(next.enabled);
      setApiBaseUrl(next.apiBaseUrl);
      setMode(next.mode);
      setCredentialId(next.credentialId);
      setLlxMerchantId(next.llxMerchantId);
      setSecret("");
      setSavedSnapshot(snapshotOf(next));
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "LLX Pay 配置加载失败");
    } finally {
      setLoading(false);
    }
    // snapshotOf 为纯函数，不需要进依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  useEffect(() => { void load(); }, [load]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || saving) return;
    const trimmedBaseUrl = apiBaseUrl.trim().replace(/\/$/, "");
    try {
      const parsed = new URL(trimmedBaseUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("API 地址必须以 https:// 或 http:// 开头");
      }
    } catch (urlError) {
      setError(urlError instanceof Error && urlError.message.includes("API 地址")
        ? urlError.message
        : "API 地址格式不正确，请填写完整地址，例如 https://pay.llxqy.me");
      return;
    }
    if (mode === "PROD" && !window.confirm(
      "切换到 PROD 正式模式前，请确认已在 LLX Pay 后台启用自有收款码渠道（收款码已上传、核验人已安排）。未启用时正式模式无法完成真实收款，客户下单会被拒绝。确认保存？",
    )) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const config = {
        ...(provider?.config ?? {}),
        apiBaseUrl: trimmedBaseUrl,
        credentialId: credentialId.trim() || undefined,
        llxMerchantId: llxMerchantId.trim() || undefined,
        mode,
      };
      const body = {
        name: "LLX Pay",
        enabled,
        merchantId: llxMerchantId.trim() || undefined,
        config,
        // 密钥留空不修改，与支付宝/易支付配置表单一致，只写入不回显。
        secret: secret || undefined,
      };
      if (provider) {
        await request(`/v1/admin/payment-providers/${provider.id}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
      } else {
        await request("/v1/admin/payment-providers", {
          method: "POST",
          body: JSON.stringify({ code: "llx-pay", type: "LLX_PAY", ...body }),
        });
      }
      setMessage(mode === "TEST"
        ? "LLX Pay 配置已保存（测试模式，不产生真实扣款）。"
        : "LLX Pay 配置已保存（正式模式）。");
      setTestResult(null);
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "保存 LLX Pay 配置失败");
    } finally {
      setSaving(false);
    }
  }

  async function testConnection() {
    if (!provider || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const result = await request<TestResult>(
        `/v1/admin/payment-providers/${provider.id}/test-connection`,
        { method: "POST", body: JSON.stringify({}) },
      );
      setTestResult({
        ok: !!result.ok,
        latencyMs: typeof result.latencyMs === "number" ? result.latencyMs : null,
        message: result.message || (result.ok ? "连接正常" : "连接失败"),
      });
    } catch (testError) {
      setTestResult({
        ok: false,
        latencyMs: null,
        message: testError instanceof Error ? testError.message : "连接测试失败",
      });
    } finally {
      setTesting(false);
    }
  }

  async function provision() {
    if (!canManage || provisioning) return;
    if (!window.confirm("将为当前店铺在 LLX Pay 开通商户并自动回填配置。确认开通？")) return;
    setProvisioning(true);
    setError(null);
    setMessage(null);
    try {
      await request("/v1/admin/llx-pay/provision", {
        method: "POST",
        body: JSON.stringify({}),
      });
      setMessage("LLX Pay 商户已开通，配置已回填。请核对下方配置后保存并启用。");
      await load();
    } catch (provisionError) {
      setError(provisionError instanceof Error ? provisionError.message : "自动开通失败");
    } finally {
      setProvisioning(false);
    }
  }

  const provisioned = !!status?.configured || !!status?.llxMerchantId || !!llxMerchantId;

  return (
    <div className="llx-pay-panel">
      <div className="panel-head">
        <h3>LLX Pay</h3>
        <span className="status">
          {loading ? "加载中" : provider ? (enabled ? "已启用" : "已停用") : "未配置"}
          {provider ? ` · ${mode === "TEST" ? "测试模式" : "正式模式"}` : ""}
        </span>
      </div>
      <p className="muted">
        当前店铺的 LLX Pay 配置，与其他店铺隔离。客户在结算页选择「LLX Pay 扫码支付」后
        跳转到 LLX Pay 收银台扫自有收款码付款，核验到账后以异步通知入账；
        与本店「码支付」（订单页扫码提交凭证、本店核验）并行，互不影响。
      </p>

      {mode === "TEST" ? (
        <div className="llx-pay-notice" role="note">
          当前为 TEST 测试模式，启用仅供联调，不产生真实扣款，正式收款请保持码支付。
          在 LLX Pay 后台启用自有收款码渠道后，再切 PROD 并启用，结算页将默认推荐 LLX Pay 扫码支付。
        </div>
      ) : (
        <div className="llx-pay-notice" role="note">
          当前为 PROD 正式模式（自有收款码渠道）。启用后结算页默认推荐 LLX Pay 扫码支付，
          码支付保留并行备选；待核验凭证需在 LLX Pay 后台核验，核验通过自动入账发货。
          退款为人工登记：收款账户人工退回后到 LLX Pay 后台登记，系统自动同步。
        </div>
      )}

      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}
      {message ? <div className="alert alert-success" role="status">{message}</div> : null}
      {!canManage ? <p className="muted">当前账号只有查看权限，不能修改 LLX Pay 配置。</p> : null}

      <form onSubmit={(event) => void save(event)}>
        <label>
          API 地址
          <input
            value={apiBaseUrl}
            onChange={(event) => setApiBaseUrl(event.target.value)}
            placeholder={DEFAULT_API_BASE_URL}
            autoComplete="off"
            disabled={!canManage}
            required
          />
        </label>
        <label>
          模式
          <select
            value={mode}
            onChange={(event) => setMode(event.target.value as "TEST" | "PROD")}
            disabled={!canManage}
          >
            <option value="TEST">TEST 测试模式（不产生真实扣款）</option>
            <option value="PROD">PROD 正式模式（自有收款码渠道）</option>
          </select>
        </label>
        <label>
          credentialId
          <input
            value={credentialId}
            onChange={(event) => setCredentialId(event.target.value)}
            placeholder="LLX Pay 分配的凭据 ID"
            autoComplete="off"
            disabled={!canManage}
          />
        </label>
        <label>
          llxMerchantId
          <input
            value={llxMerchantId}
            onChange={(event) => setLlxMerchantId(event.target.value)}
            placeholder="LLX Pay 商户 ID，自动开通后回填"
            autoComplete="off"
            disabled={!canManage}
          />
        </label>
        <label>
          密钥（{provider?.hasSecret ? "已保存，留空不修改" : "未配置"}）
          <input
            type="password"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            placeholder={provider?.hasSecret ? "留空不修改" : "请输入密钥，只写入不回显"}
            autoComplete="new-password"
            disabled={!canManage}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
            disabled={!canManage}
          />
          启用 LLX Pay 支付方式
        </label>

        <div className="llx-pay-actions">
          <button className="button button-primary" type="submit" disabled={!canManage || saving || loading}>
            {saving ? "正在保存…" : "保存 LLX Pay 配置"}
          </button>
          <button
            className="button button-secondary"
            type="button"
            disabled={!provider || testing || loading}
            onClick={() => void testConnection()}
          >
            {testing ? "正在测试…" : "连接测试"}
          </button>
          {!provider ? <small>保存配置后可进行连接测试。</small> : null}
          {provider && dirty ? <small>有未保存修改，连接测试按已保存配置执行。</small> : null}
        </div>
        {testResult ? (
          <div
            className={`alert ${testResult.ok ? "alert-success" : "alert-error"}`}
            role="status"
            style={{ gridColumn: "1 / -1", margin: 0 }}
          >
            连接测试{testResult.ok ? "成功" : "失败"}
            {testResult.latencyMs !== null ? ` · ${testResult.latencyMs} ms` : ""}
            {` · ${testResult.message}`}
          </div>
        ) : null}
      </form>

      <h3>商户映射状态</h3>
      {statusError ? (
        <p className="muted">状态接口暂时不可用：{statusError}</p>
      ) : (
        <div className="llx-pay-status-grid">
          <div>
            <small>开通状态</small>
            <strong>
              {provisioned ? "已开通" : "未开通"}
              {status?.provisionStatus ? `（${status.provisionStatus}）` : ""}
            </strong>
          </div>
          <div>
            <small>LLX Pay 商户</small>
            <strong>{status?.llxMerchantId || llxMerchantId || "—"}</strong>
          </div>
          <div>
            <small>凭据</small>
            <strong>{status?.credentialIdMasked || "—"}</strong>
          </div>
          <div>
            <small>启用 / 模式</small>
            <strong>
              {status ? `${status.enabled ? "已启用" : "已停用"} · ${status.mode ?? "—"}` : "—"}
            </strong>
          </div>
          <div>
            <small>最近通知</small>
            <strong>
              {status?.lastNotifyAt
                ? `${formatDateTime(status.lastNotifyAt)}${status.lastNotifyResult ? ` · ${status.lastNotifyResult}` : ""}`
                : "暂无"}
            </strong>
          </div>
          <div>
            <small>对账状态</small>
            <strong>
              {status
                ? `待对账 ${status.pendingReconcileCount ?? 0} 笔${status.lastReconcileAt ? ` · 最近对账 ${formatDateTime(status.lastReconcileAt)}` : ""}${status.lastReconcileResult ? ` · ${status.lastReconcileResult}` : ""}`
                : "—"}
            </strong>
          </div>
        </div>
      )}
      <div className="llx-pay-actions">
        {!provisioned ? (
          <button
            className="button button-primary"
            type="button"
            disabled={!canManage || provisioning || loading}
            onClick={() => void provision()}
          >
            {provisioning ? "正在开通…" : "自动开通"}
          </button>
        ) : null}
        <button className="button button-secondary" type="button" disabled={loading} onClick={() => void load()}>
          刷新状态
        </button>
      </div>
    </div>
  );
}
