"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { formatDateTime } from "../lib/format";
import type { DomainCenterRequest } from "./domain-center";

/**
 * 域名监控面板：内嵌在现有域名中心，数据来自
 * /v1/domain-center/monitor（与 TenantDomain 同一系统）。
 * 三级权限由后端判定：总部跨店、本店全功能、上级分店下级脱敏只读。
 * 检测结果如实提示：未全部通过一律错误提示，绝不显示成功。
 */

type RecordValue = Record<string, unknown>;

const BASE = "/v1/domain-center/monitor";

const overallLabels: Record<string, string> = {
  HEALTHY: "正常",
  WARNING: "警告",
  CRITICAL: "严重异常",
  UNKNOWN: "未检测",
};

function text(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}
function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
}
function dateText(value: unknown): string {
  const raw = text(value);
  return raw ? formatDateTime(raw) : "—";
}

interface MonitorItem {
  domain: RecordValue;
  tenant: RecordValue;
  config: RecordValue | null;
  latestCheck: RecordValue | null;
  openAlerts: number;
  criticalAlerts?: number;
  desensitized?: boolean;
}

export function DomainMonitorPanel({
  request,
  isPlatformAdmin,
}: {
  request: DomainCenterRequest;
  isPlatformAdmin: boolean;
}) {
  const [scope, setScope] = useState<"tenant" | "subtree" | "platform">(
    isPlatformAdmin ? "platform" : "tenant",
  );
  const [items, setItems] = useState<MonitorItem[]>([]);
  const [summary, setSummary] = useState<RecordValue>({});
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<RecordValue | null>(null);
  const [alerts, setAlerts] = useState<RecordValue[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string | boolean>>({});

  const selected = useMemo(
    () => items.find((item) => text(item.domain.id) === selectedId) ?? items[0] ?? null,
    [items, selectedId],
  );
  const readOnly = Boolean(selected?.desensitized);

  const load = useCallback(
    async (nextScope = scope) => {
      try {
        const result = await request<{ items: MonitorItem[]; summary: RecordValue }>(
          `${BASE}?scope=${nextScope}`,
        );
        setItems(Array.isArray(result.items) ? result.items : []);
        setSummary(result.summary ?? {});
        const alertResult = await request<{ items: RecordValue[] }>(
          `${BASE}/alerts/list?scope=${nextScope}&status=OPEN`,
        ).catch(() => ({ items: [] }));
        setAlerts(Array.isArray(alertResult.items) ? alertResult.items : []);
      } catch (loadError) {
        setError(loadError instanceof Error ? loadError.message : "域名监控数据加载失败");
      }
    },
    [request, scope],
  );

  useEffect(() => {
    void load();
    // 首次加载；范围切换由选择器显式触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  useEffect(() => {
    if (!selected) return;
    setSelectedId(text(selected.domain.id));
    const cfg = record(selected.config);
    setDraft({
      enabled: cfg.enabled !== false,
      intervalMinutes: text(cfg.intervalMinutes || 30),
      checkDns: cfg.checkDns !== false,
      checkSsl: cfg.checkSsl !== false,
      checkHttp: cfg.checkHttp !== false,
      checkSeo: cfg.checkSeo !== false,
      httpPath: text(cfg.httpPath || "/"),
      expectedStatus: text(cfg.expectedStatus || 200),
      keyword: text(cfg.keyword),
      sslWarningDays: text(cfg.sslWarningDays || 30),
      domainExpiryWarningDays: text(cfg.domainExpiryWarningDays || 30),
      responseTimeWarningMs: text(cfg.responseTimeWarningMs || 3000),
      consecutiveFailureThreshold: text(cfg.consecutiveFailureThreshold || 2),
      alertCooldownMinutes: text(cfg.alertCooldownMinutes ?? 60),
    });
    void request<RecordValue>(`${BASE}/${encodeURIComponent(text(selected.domain.id))}`)
      .then(setDetail)
      .catch(() => setDetail(null));
  }, [request, selected?.domain.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function changeScope(next: "tenant" | "subtree" | "platform") {
    setScope(next);
    setMessage(null);
    setError(null);
    await load(next);
  }

  async function saveConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || readOnly) return;
    setBusy("save");
    setMessage(null);
    setError(null);
    try {
      await request(`${BASE}/${encodeURIComponent(text(selected.domain.id))}/config`, {
        method: "PUT",
        body: JSON.stringify({
          enabled: Boolean(draft.enabled),
          intervalMinutes: Number(draft.intervalMinutes),
          checkDns: Boolean(draft.checkDns),
          checkSsl: Boolean(draft.checkSsl),
          checkHttp: Boolean(draft.checkHttp),
          checkSeo: Boolean(draft.checkSeo),
          httpPath: text(draft.httpPath) || "/",
          expectedStatus: Number(draft.expectedStatus),
          keyword: text(draft.keyword).trim() || null,
          sslWarningDays: Number(draft.sslWarningDays),
          domainExpiryWarningDays: Number(draft.domainExpiryWarningDays),
          responseTimeWarningMs: Number(draft.responseTimeWarningMs),
          consecutiveFailureThreshold: Number(draft.consecutiveFailureThreshold),
          alertCooldownMinutes: Number(draft.alertCooldownMinutes),
        }),
      });
      setMessage(`${text(selected.domain.hostname)} 监控配置已保存，后台将按间隔自动检测`);
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "监控配置保存失败");
    } finally {
      setBusy(null);
    }
  }

  async function checkNow() {
    if (!selected || readOnly) return;
    setBusy("check");
    setMessage(null);
    setError(null);
    try {
      const result = await request<{ ok: boolean; overallStatus: string; message: string }>(
        `${BASE}/${encodeURIComponent(text(selected.domain.id))}/check`,
        { method: "POST", body: JSON.stringify({}) },
      );
      if (result.ok) setMessage(result.message);
      else setError(result.message);
      await load();
      const nextDetail = await request<RecordValue>(
        `${BASE}/${encodeURIComponent(text(selected.domain.id))}`,
      ).catch(() => null);
      setDetail(nextDetail);
    } catch (checkError) {
      setError(checkError instanceof Error ? checkError.message : "监控检测失败");
    } finally {
      setBusy(null);
    }
  }

  async function handleAlert(alert: RecordValue, action: "acknowledge" | "resolve") {
    setBusy(`alert:${text(alert.id)}`);
    setMessage(null);
    setError(null);
    try {
      await request(`${BASE}/alerts/${encodeURIComponent(text(alert.id))}/${action}`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setMessage(action === "acknowledge" ? "告警已确认" : "告警已解决");
      await load();
    } catch (alertError) {
      setError(alertError instanceof Error ? alertError.message : "告警处理失败");
    } finally {
      setBusy(null);
    }
  }

  const checks = Array.isArray(detail?.checks) ? (detail.checks as RecordValue[]) : [];
  const latestDetail = record(checks[0]?.detail);
  const seo = record(latestDetail.seo);
  const seoChecks = Array.isArray(seo.checks) ? (seo.checks as RecordValue[]) : [];

  return (
    <section className="card" aria-labelledby="domain-monitor-title">
      <div className="domain-section-head">
        <div>
          <h2 id="domain-monitor-title">域名监控</h2>
          <p className="muted">
            域名到期、DNS、SSL、网站可用性与 SEO 定时检测；异常自动生成告警并进入通知中心。
            {scope === "subtree" ? "下级店铺仅显示脱敏汇总，不能修改其配置。" : ""}
          </p>
        </div>
        <label>
          查看范围
          <select
            value={scope}
            onChange={(event) => void changeScope(event.target.value as typeof scope)}
          >
            <option value="tenant">本店</option>
            <option value="subtree">本店与下级（下级脱敏）</option>
            {isPlatformAdmin ? <option value="platform">总部全部店铺</option> : null}
          </select>
        </label>
      </div>

      {message ? <div className="alert alert-success" role="status">{message}</div> : null}
      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}

      <div className="domain-stats">
        {[
          ["域名总数", summary.total],
          ["已开启监控", summary.monitored],
          ["正常", summary.healthy],
          ["警告", summary.warning],
          ["严重异常", summary.critical],
          ["未检测", summary.unknown],
          ["未解决告警", summary.openAlerts],
        ].map(([label, value]) => (
          <div key={String(label)} className="domain-stat">
            <small>{text(label)}</small>
            <strong>{text(value ?? 0)}</strong>
          </div>
        ))}
      </div>

      {!items.length ? (
        <p className="muted">当前范围没有域名。先在下方分配或申请域名，再回来开启监控。</p>
      ) : (
        <>
          <label>
            选择域名
            <select value={text(selected?.domain.id)} onChange={(event) => setSelectedId(event.target.value)}>
              {items.map((item) => (
                <option key={text(item.domain.id)} value={text(item.domain.id)}>
                  {text(item.domain.hostname)}（{text(item.tenant.name)}）·{" "}
                  {overallLabels[text(record(item.config).lastStatus)] ?? "未检测"}
                  {item.desensitized ? " · 下级脱敏" : ""}
                </option>
              ))}
            </select>
          </label>

          {selected ? (
            <dl className="domain-detail-grid">
              <div><dt>总体状态</dt><dd>{overallLabels[text(record(selected.config).lastStatus)] ?? "未检测"}</dd></div>
              <div><dt>DNS</dt><dd>{text(selected.latestCheck?.dnsStatus) || "—"}</dd></div>
              <div><dt>SSL</dt><dd>{text(selected.latestCheck?.sslStatus) || "—"}</dd></div>
              <div><dt>网站状态码</dt><dd>{text(selected.latestCheck?.httpStatusCode) || "—"}</dd></div>
              <div><dt>响应时间</dt><dd>{selected.latestCheck?.responseTimeMs != null ? `${text(selected.latestCheck.responseTimeMs)}ms` : "—"}</dd></div>
              <div><dt>SEO 评分</dt><dd>{text(selected.latestCheck?.seoScore) || "—"}</dd></div>
              <div><dt>上次检测</dt><dd>{dateText(record(selected.config).lastCheckAt)}</dd></div>
              <div><dt>下次检测</dt><dd>{dateText(record(selected.config).nextCheckAt)}</dd></div>
              <div><dt>连续失败</dt><dd>{text(record(selected.config).consecutiveFailures ?? 0)}</dd></div>
              <div><dt>未解决告警</dt><dd>{selected.openAlerts}</dd></div>
            </dl>
          ) : null}

          {!readOnly ? (
            <form onSubmit={saveConfig}>
              <div className="domain-filter">
                <label><input type="checkbox" checked={Boolean(draft.enabled)} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} /> 开启定时监控</label>
                <label><input type="checkbox" checked={Boolean(draft.checkDns)} onChange={(e) => setDraft({ ...draft, checkDns: e.target.checked })} /> DNS</label>
                <label><input type="checkbox" checked={Boolean(draft.checkSsl)} onChange={(e) => setDraft({ ...draft, checkSsl: e.target.checked })} /> SSL</label>
                <label><input type="checkbox" checked={Boolean(draft.checkHttp)} onChange={(e) => setDraft({ ...draft, checkHttp: e.target.checked })} /> 网站</label>
                <label><input type="checkbox" checked={Boolean(draft.checkSeo)} onChange={(e) => setDraft({ ...draft, checkSeo: e.target.checked })} /> SEO</label>
                <label>检测间隔（分钟）<input type="number" min={5} max={1440} value={text(draft.intervalMinutes)} onChange={(e) => setDraft({ ...draft, intervalMinutes: e.target.value })} /></label>
                <label>监控路径<input value={text(draft.httpPath)} onChange={(e) => setDraft({ ...draft, httpPath: e.target.value })} placeholder="/" /></label>
                <label>期望状态码<input type="number" min={100} max={599} value={text(draft.expectedStatus)} onChange={(e) => setDraft({ ...draft, expectedStatus: e.target.value })} /></label>
                <label>页面关键词（可选）<input value={text(draft.keyword)} onChange={(e) => setDraft({ ...draft, keyword: e.target.value })} /></label>
                <label>SSL 提前告警（天）<input type="number" min={1} max={365} value={text(draft.sslWarningDays)} onChange={(e) => setDraft({ ...draft, sslWarningDays: e.target.value })} /></label>
                <label>域名到期提前告警（天）<input type="number" min={1} max={365} value={text(draft.domainExpiryWarningDays)} onChange={(e) => setDraft({ ...draft, domainExpiryWarningDays: e.target.value })} /></label>
                <label>响应时间阈值（ms）<input type="number" min={100} max={60000} value={text(draft.responseTimeWarningMs)} onChange={(e) => setDraft({ ...draft, responseTimeWarningMs: e.target.value })} /></label>
                <label>连续失败告警次数<input type="number" min={1} max={20} value={text(draft.consecutiveFailureThreshold)} onChange={(e) => setDraft({ ...draft, consecutiveFailureThreshold: e.target.value })} /></label>
                <label>告警冷却（分钟）<input type="number" min={0} max={10080} value={text(draft.alertCooldownMinutes)} onChange={(e) => setDraft({ ...draft, alertCooldownMinutes: e.target.value })} /></label>
              </div>
              <div className="domain-filter-actions">
                <button className="button button-primary" type="submit" disabled={busy !== null}>
                  {busy === "save" ? "保存中…" : "保存监控配置"}
                </button>
                <button className="button button-secondary" type="button" disabled={busy !== null} onClick={() => void checkNow()}>
                  {busy === "check" ? "检测中…" : "立即检测"}
                </button>
              </div>
            </form>
          ) : (
            <p className="muted">这是下级店铺域名，仅显示脱敏汇总；配置与处理需由该店铺管理员或总部完成。</p>
          )}

          {seoChecks.length ? (
            <div>
              <h3>最近 SEO 检测（{text(seo.score)} 分）</h3>
              <ul>
                {seoChecks.map((check) => (
                  <li key={text(check.key)}>
                    {check.ok ? "通过" : "未通过"} · {text(check.label)}：{text(check.detail)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {checks.length ? (
            <div>
              <h3>最近检测记录</h3>
              <ul>
                {checks.slice(0, 10).map((check) => (
                  <li key={text(check.id)}>
                    {dateText(check.checkedAt)} · {overallLabels[text(check.overallStatus)] ?? text(check.overallStatus)}
                    {" "}· DNS {text(check.dnsStatus) || "—"} · SSL {text(check.sslStatus) || "—"}
                    {" "}· HTTP {text(check.httpStatusCode) || "—"} · SEO {text(check.seoScore) || "—"}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      )}

      <h3>未解决告警</h3>
      {!alerts.length ? (
        <p className="muted">当前没有未解决的域名监控告警。</p>
      ) : (
        <ul>
          {alerts.map((alert) => (
            <li key={text(alert.id)}>
              <strong>{text(alert.title) || text(alert.type)}</strong>
              {alert.message ? `：${text(alert.message)}` : "（下级脱敏）"}
              {" "}· {text(alert.severity)} · 发生 {text(alert.occurrences)} 次 · {dateText(alert.lastSeenAt)}
              {!alert.desensitized ? (
                <>
                  {" "}
                  <button type="button" disabled={busy !== null} onClick={() => void handleAlert(alert, "acknowledge")}>确认</button>
                  {" "}
                  <button type="button" disabled={busy !== null} onClick={() => void handleAlert(alert, "resolve")}>解决</button>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
