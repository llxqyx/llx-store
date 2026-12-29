"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  createContext,
  FormEvent,
  MouseEvent,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import { api } from "../lib/api";
import OAuthLogin from "../components/oauth-login";
import { useRegistrationNotice } from "../components/registration-notice";
import { formatDateTime } from "../lib/format";
import {
  applicationStatusLabel,
  asText,
  commissionText,
  errorText,
  label,
  merchantStatusLabel,
  Notice,
} from "./ui";

/**
 * 商家后台外壳：左侧菜单与顶部商家信息。
 * 商家在平台店铺内经营，商品只在商家自己的店铺页展示；
 * 入驻通过后分配商家域名，后缀只能从商家后缀池选择
 * （与分站后缀池彻底分开，互不可选）。
 */

export interface MerchantProfile {
  id: string;
  name: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string | null;
  businessScope: string | null;
  logoUrl: string | null;
  announcement: string | null;
  defaultCarrier: string | null;
  payoutMethod: string | null;
  payoutAccountName: string | null;
  payoutAccountLast4: string | null;
  payoutAccountMasked: string | null;
  status: string;
  hostname?: string | null;
  backendUrl?: string | null;
  shopUrl?: string | null;
  sslStatus?: string | null;
  shareTitle?: string | null;
  shareDescription?: string | null;
  shareImageUrl?: string | null;
  commissionRateBps: number;
  frozenReason: string | null;
  approvedAt: string | null;
  createdAt: string;
}

interface MerchantApplication {
  id: string;
  name: string;
  contactName: string;
  contactEmail: string;
  businessScope: string | null;
  status: string;
  hostname?: string | null;
  reviewMode?: string | null;
  reviewNote: string | null;
  createdAt: string;
}

interface MerchantContextValue {
  merchant: MerchantProfile;
  frozen: boolean;
  refresh: () => Promise<void>;
}

const MerchantContext = createContext<MerchantContextValue | null>(null);

export function useMerchant(): MerchantContextValue {
  const value = useContext(MerchantContext);
  if (!value) throw new Error("商家后台上下文未就绪");
  return value;
}

const NAV = [
  { href: "/merchant-admin", label: "概览" },
  { href: "/merchant-admin/products", label: "商品管理" },
  { href: "/merchant-admin/orders", label: "订单处理" },
  { href: "/merchant-admin/card-keys", label: "卡密库存" },
  { href: "/merchant-admin/settlements", label: "结算中心" },
  { href: "/merchant-admin/withdrawals", label: "提现管理" },
  { href: "/merchant-admin/settings", label: "商家设置" },
] as const;

export function MerchantShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "";
  const [merchant, setMerchant] = useState<MerchantProfile | null>(null);
  const [application, setApplication] = useState<MerchantApplication | null>(null);
  const [loading, setLoading] = useState(true);
  const [needLogin, setNeedLogin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [certNotice, setCertNotice] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await api<{
        merchant: MerchantProfile | null;
        application: MerchantApplication | null;
      }>("/v1/merchant/profile");
      const loadedMerchant = normalizeMerchant(result.merchant);
      setMerchant(loadedMerchant);
      setApplication(normalizeApplication(result.application));
      setNeedLogin(false);
      setError(null);
    } catch (loadError) {
      const text = errorText(loadError, "商家信息加载失败");
      if (/401|未登录|登录已过期|请先登录/.test(text)) setNeedLogin(true);
      else setError(text);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // 每个菜单页独立保存/恢复滚动位置。部分浏览器环境禁用
  // sessionStorage，读写失败时直接跳过，不影响页面打开。
  useEffect(() => {
    const key = `mc-scroll:${pathname}`;
    try {
      const saved = window.sessionStorage.getItem(key);
      if (saved) window.scrollTo(0, Number(saved) || 0);
    } catch {
      // 存储不可用时不恢复滚动位置。
    }
    const onScroll = () => {
      try {
        window.sessionStorage.setItem(key, String(window.scrollY));
      } catch {
        // 存储不可用时不保存滚动位置。
      }
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [pathname]);

  if (loading) {
    return (
      <div className="merchant-console mc-center">
        <div className="mc-card mc-empty">正在加载商家后台…</div>
      </div>
    );
  }

  if (needLogin) {
    const callbackError =
      typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("error")
        : null;
    return (
      <div className="merchant-console mc-center">
        <div className="mc-card mc-empty">
          <h1>商家后台</h1>
          <p>有 LLX ID 的商家用 ID 登录；没有 ID 的用入驻账号（邮箱）登录，两种方式都可以。</p>
          {callbackError ? <div className="alert alert-error">{callbackError.slice(0, 200)}</div> : null}
          <OAuthLogin intent="merchant" />
          <p className="mc-muted">或使用账号/邮箱密码登录</p>
          <Link className="mc-btn mc-btn-primary" href="/login">账号/邮箱登录</Link>
          <p className="mc-muted"><Link href="/forgot-password">忘记密码？点这里重置</Link></p>
        </div>
      </div>
    );
  }

  if (!merchant && error && !application) {
    return (
      <div className="merchant-console mc-center">
        <div className="mc-card mc-error" role="alert">
          <h1>商家后台暂时无法打开</h1>
          <p>{error}</p>
          <div className="mc-actions">
            <button
              type="button"
              className="mc-btn mc-btn-primary"
              onClick={() => { setLoading(true); void load(); }}
            >
              重新加载
            </button>
            <Link className="mc-btn" href="/account">返回客户中心</Link>
          </div>
        </div>
      </div>
    );
  }

  if (!merchant) {
    return (
      <div className="merchant-console mc-center">
        <div className="mc-card mc-apply">
          <div className="mc-apply-head">
            <img src="/icon-192.png?v=20261228c" alt="" />
            <div>
              <h1>商家入驻</h1>
              <p>提交资料后系统自动审核，通过后分配商家域名，即可发布商品、处理订单、查看结算和申请提现。</p>
            </div>
          </div>
          <ol className="mc-apply-steps">
            <li><span>1</span>填写入驻资料</li>
            <li><span>2</span>系统自动审核</li>
            <li><span>3</span>分配域名开通店铺</li>
          </ol>
          <div className="mc-apply-body">
          <Notice error={error} message={message} />
          {application ? (
            <div
              className={`mc-apply-status${application.status === "REJECTED" ? " is-rejected" : application.status === "PENDING" ? " is-pending" : ""}`}
              role={application.status === "REJECTED" ? "alert" : "status"}
            >
              <div className="mc-apply-status-top">
                <span className="mc-apply-status-icon" aria-hidden="true">
                  {application.status === "REJECTED" ? "!" : application.status === "PENDING" ? "…" : "✓"}
                </span>
                <div>
                  <strong>
                    {application.status === "REJECTED"
                      ? "申请未通过"
                      : application.status === "PENDING"
                        ? "申请审核中"
                        : label(applicationStatusLabel, application.status)}
                  </strong>
                  <small>{application.name} · 提交于 {formatDateTime(application.createdAt)}</small>
                </div>
                <span className="mc-badge">{label(applicationStatusLabel, application.status)}</span>
              </div>
              {application.status === "REJECTED" ? (
                <>
                  <div className="mc-apply-reason">
                    <span>拒绝原因</span>
                    <strong>{application.reviewNote || "资料不符合入驻要求"}</strong>
                  </div>
                  <p className="mc-apply-guide">
                    请按拒绝原因修改下方资料后重新提交。经营范围不得包含违规业务，
                    再次提交仍命中违禁词的，申请会再次被拒绝。
                  </p>
                  <a className="mc-btn mc-apply-retry" href="#merchant-apply-form">修改资料，重新提交</a>
                </>
              ) : null}
              {application.status === "PENDING" ? (
                <p className="mc-apply-guide">申请已转人工审核，审核结果会显示在本页，请勿重复提交。</p>
              ) : null}
              <dl className="mc-apply-meta">
                <div><dt>联系人</dt><dd>{application.contactName || "—"}</dd></div>
                <div><dt>联系邮箱</dt><dd>{application.contactEmail || "—"}</dd></div>
                {application.businessScope ? (
                  <div><dt>经营范围</dt><dd>{application.businessScope}</dd></div>
                ) : null}
              </dl>
            </div>
          ) : null}
          {!application || application.status === "REJECTED" ? (
            <div id="merchant-apply-form">
            <ApplyForm
              onDone={async () => {
                await load();
                setCertNotice(true);
                setMessage("商家入驻申请已提交，审核结果会显示在本页。");
              }}
              onError={setError}
            />
            </div>
          ) : null}
          <p className="mc-apply-foot">
            开通分站请到客户中心「我的分站」办理。
            <Link href="/account">返回客户中心</Link>
          </p>
          </div>
        </div>
      </div>
    );
  }

  const frozen = merchant.status === "FROZEN";
  const activeHref =
    NAV.filter((item) => pathname === item.href || pathname.startsWith(`${item.href}/`))
      .sort((a, b) => b.href.length - a.href.length)[0]?.href ?? "/merchant-admin";

  return (
    <MerchantContext.Provider value={{ merchant, frozen, refresh: load }}>
      <div className="merchant-console">
        <aside className="mc-sidebar">
          <div className="mc-brand">
            {merchant.logoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={merchant.logoUrl} alt="" onError={(e) => { e.currentTarget.src = "/icon-192.png?v=20261228c"; }} />
            ) : (
              <img src="/icon-192.png?v=20261228c" alt="LLX Store" />
            )}
            <div>
              <strong>{merchant.name}</strong>
              <small>商家后台 · {label(merchantStatusLabel, merchant.status)}</small>
            </div>
          </div>
          <nav className="mc-nav" aria-label="商家后台菜单">
            {NAV.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className={activeHref === item.href ? "active" : ""}
                aria-current={activeHref === item.href ? "page" : undefined}
              >
                {item.label}
              </Link>
            ))}
          </nav>
          <div className="mc-sidebar-foot">
            <Link href={`/merchant/${merchant.id}`}>查看我的店铺</Link>
            {merchant.backendUrl ? (
              <a href={merchant.backendUrl}>
                {merchant.hostname ?? "商家域名"}
                <small style={{ display: "block", opacity: 0.75 }}>
                  {merchant.sslStatus === "VALID" ? "HTTPS 证书已生效" : "HTTPS 证书配置中，预计 1-3 分钟"}
                </small>
              </a>
            ) : null}
            <Link href="/account">客户中心</Link>
            <Link href="/">返回商城</Link>
          </div>
        </aside>
        <div className="mc-main">
          <header className="mc-topbar">
            <div>
              <strong>{NAV.find((item) => item.href === activeHref)?.label ?? "商家后台"}</strong>
              <small>
                平台佣金率 {commissionText(merchant.commissionRateBps)}
                {merchant.announcement ? ` · ${merchant.announcement}` : ""}
              </small>
            </div>
            <span className={`mc-badge${frozen ? " mc-badge-danger" : ""}`}>
              {label(merchantStatusLabel, merchant.status)}
            </span>
          </header>
          {frozen ? (
            <p className="mc-alert mc-alert-error" role="alert">
              你的商家账号已被冻结，商品上架、订单发货、提现与设置暂时不可用；如有疑问请联系店铺管理员。
              {merchant.frozenReason ? `冻结说明：${merchant.frozenReason}` : ""}
            </p>
          ) : null}
          {merchant.hostname && merchant.sslStatus !== "VALID" ? (
            <p className="mc-alert" role="status">
              店铺已开通，HTTPS 证书配置中，预计 1-3 分钟，配置好自动生效。配置期间店铺链接先用 http 打开，不影响经营。
            </p>
          ) : null}
          {certNotice ? (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="店铺开通提示"
              style={{
                position: "fixed", inset: 0, background: "rgba(15,23,42,0.55)",
                display: "flex", alignItems: "center", justifyContent: "center",
                zIndex: 1000, padding: 16,
              }}
            >
              <div style={{ background: "#fff", color: "#111827", borderRadius: 8, padding: 24, maxWidth: 420, width: "100%" }}>
                <h2 style={{ marginTop: 0 }}>店铺已开通</h2>
                <p>HTTPS 证书配置中，预计 1-3 分钟，配置好自动生效。配置期间店铺链接先用 http 打开，请勿用 https 打开以免出现证书警告。</p>
                <button type="button" className="mc-btn mc-btn-primary" onClick={() => setCertNotice(false)}>
                  知道了
                </button>
              </div>
            </div>
          ) : null}
          <main className="mc-content">{children}</main>
        </div>
      </div>
    </MerchantContext.Provider>
  );
}

/** 接口字段缺失时按空值处理，避免外壳渲染异常导致整页打不开。 */
function normalizeMerchant(value: MerchantProfile | null | undefined): MerchantProfile | null {
  if (!value || typeof value !== "object" || !value.id) return null;
  return {
    ...value,
    name: asText(value.name, "商家后台"),
    contactName: asText(value.contactName),
    contactEmail: asText(value.contactEmail),
    status: asText(value.status, "ACTIVE"),
    commissionRateBps: Number.isFinite(value.commissionRateBps)
      ? value.commissionRateBps
      : 0,
    createdAt: asText(value.createdAt),
  };
}

function normalizeApplication(
  value: MerchantApplication | null | undefined,
): MerchantApplication | null {
  if (!value || typeof value !== "object" || !value.id) return null;
  return {
    ...value,
    name: asText(value.name, "商家入驻申请"),
    contactName: asText(value.contactName),
    contactEmail: asText(value.contactEmail),
    status: asText(value.status, "PENDING"),
    createdAt: asText(value.createdAt),
  };
}

interface MerchantSuffixOption {
  id: string | null;
  suffix: string;
  enabled: boolean;
  isDefault: boolean;
  sortOrder: number;
}

function ApplyForm({
  onDone,
  onError,
}: {
  onDone: () => Promise<void>;
  onError: (text: string | null) => void;
}) {
  const { confirmThen, dialog } = useRegistrationNotice();
  const [submitting, setSubmitting] = useState(false);
  // 商家域名后缀只取商家池 merchantSuffixes，绝不使用分站池 suffixes。
  const [suffixOptions, setSuffixOptions] = useState<MerchantSuffixOption[]>([]);
  const [domainSuffix, setDomainSuffix] = useState("");
  const [suffixState, setSuffixState] = useState<"loading" | "ready" | "error">("loading");
  const [suffixError, setSuffixError] = useState<string | null>(null);
  const [domainPrefix, setDomainPrefix] = useState("");
  const [prefixCheck, setPrefixCheck] = useState<{
    state: "idle" | "checking" | "available" | "unavailable";
    message: string;
  }>({ state: "idle", message: "" });

  const loadSuffixes = useCallback(async () => {
    setSuffixState("loading");
    setSuffixError(null);
    try {
      const result = await api<{ merchantSuffixes?: MerchantSuffixOption[] }>(
        "/v1/commercial/domain-suffixes",
      );
      const enabled = (result.merchantSuffixes ?? []).filter((item) => item.enabled && item.suffix);
      if (enabled.length === 0) {
        throw new Error("暂无可用的商家域名后缀，请联系平台管理员在后台域名后缀池中启用商家后缀后再申请");
      }
      setSuffixOptions(enabled);
      setDomainSuffix((current) =>
        current && enabled.some((item) => item.suffix === current)
          ? current
          : enabled.find((item) => item.isDefault)?.suffix ?? enabled[0].suffix);
      setSuffixState("ready");
    } catch (loadError) {
      setSuffixOptions([]);
      setDomainSuffix("");
      setSuffixState("error");
      setSuffixError(errorText(loadError, "商家域名后缀加载失败"));
    }
  }, []);

  useEffect(() => { void loadSuffixes(); }, [loadSuffixes]);

  const normalizedPrefix = domainPrefix.trim().toLowerCase();
  const domainPreview = normalizedPrefix && domainSuffix
    ? `${normalizedPrefix}.${domainSuffix}`
    : domainSuffix
      ? `填写前缀后生成完整域名（后缀 .${domainSuffix}）；不填前缀则按商家名称自动生成`
      : "商家域名后缀加载完成后显示完整域名";

  // 前缀可用性检查（防抖）：purpose=MERCHANT，只查商家域名占用。
  useEffect(() => {
    if (!normalizedPrefix) { setPrefixCheck({ state: "idle", message: "" }); return; }
    if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(normalizedPrefix) || normalizedPrefix.includes("--")) {
      setPrefixCheck({
        state: "unavailable",
        message: "前缀需为 3–32 位小写字母、数字或连字符，以字母开头、字母或数字结尾，且不能包含连续连字符",
      });
      return;
    }
    if (suffixState !== "ready" || !domainSuffix) {
      setPrefixCheck({ state: "idle", message: "商家域名后缀加载完成后自动检查可用性" });
      return;
    }
    setPrefixCheck({ state: "checking", message: "正在检查商家域名是否可用…" });
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api<{ hostname: string | null; available: boolean; reason: string | null }>(
        `/v1/commercial/prefix-availability?purpose=MERCHANT&prefix=${encodeURIComponent(normalizedPrefix)}&suffix=${encodeURIComponent(domainSuffix)}`,
      ).then((result) => {
        if (cancelled) return;
        setPrefixCheck(result.available
          ? { state: "available", message: `${result.hostname ?? `${normalizedPrefix}.${domainSuffix}`} 可以使用` }
          : { state: "unavailable", message: result.reason ?? "该商家域名不可用，请换一个前缀或后缀" });
      }).catch(() => {
        if (!cancelled) {
          setPrefixCheck({ state: "idle", message: "暂时无法检查可用性，提交时系统会再次校验" });
        }
      });
    }, 450);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [normalizedPrefix, domainSuffix, suffixState]);

  const [codeState, setCodeState] = useState<{ sending: boolean; message: string }>({ sending: false, message: "" });
  async function sendEmailCode(event: MouseEvent<HTMLButtonElement>) {
    const formElement = event.currentTarget.closest("form");
    const email = String(new FormData(formElement ?? undefined).get("contactEmail") ?? "").trim();
    if (!email) { onError("请先填写联系邮箱，再获取验证码"); return; }
    setCodeState({ sending: true, message: "" });
    try {
      const result = await api<{ message: string }>("/v1/merchant-applications/email-code", {
        method: "POST",
        body: JSON.stringify({ contactEmail: email }),
      });
      setCodeState({ sending: false, message: result.message });
    } catch (codeError) {
      setCodeState({ sending: false, message: "" });
      onError(errorText(codeError, "验证码发送失败"));
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    // 后缀未加载成功时禁止提交，避免域名被分配到错误后缀。
    if (suffixState !== "ready" || !domainSuffix
      || !suffixOptions.some((item) => item.suffix === domainSuffix)) {
      onError("商家域名后缀尚未加载成功，已阻止提交，以免域名分配到错误后缀。请点击「重新加载后缀」后再提交。");
      return;
    }
    if (normalizedPrefix && prefixCheck.state === "unavailable") {
      onError(prefixCheck.message || "商家域名前缀不可用，请换一个");
      return;
    }
    if (normalizedPrefix && prefixCheck.state === "checking") {
      onError("正在检查商家域名是否可用，请稍候再提交");
      return;
    }
    await confirmThen(() => { void doSubmit(form, formElement); });
  }

  async function doSubmit(form: FormData, formElement: HTMLFormElement) {
    setSubmitting(true);
    onError(null);
    try {
      await api("/v1/merchant-applications", {
        method: "POST",
        body: JSON.stringify({
          name: String(form.get("name") ?? "").trim(),
          contactName: String(form.get("contactName") ?? "").trim(),
          contactEmail: String(form.get("contactEmail") ?? "").trim(),
          emailCode: String(form.get("emailCode") ?? "").trim() || undefined,
          contactPhone: String(form.get("contactPhone") ?? "").trim() || undefined,
          businessScope: String(form.get("businessScope") ?? "").trim() || undefined,
          domainPrefix: normalizedPrefix || undefined,
          domainSuffix,
        }),
      });
      formElement.reset();
      setDomainPrefix("");
      await onDone();
    } catch (submitError) {
      onError(errorText(submitError, "提交申请失败"));
    } finally {
      setSubmitting(false);
    }
  }

  const suffixBlocked = suffixState !== "ready" || !domainSuffix;
  const submitDisabled = submitting || suffixBlocked
    || (Boolean(normalizedPrefix)
      && (prefixCheck.state === "checking" || prefixCheck.state === "unavailable"));

  return (
    <form className="mc-form" onSubmit={submit}>
      <h2>{/* 入驻表单 */}填写入驻资料</h2><p className="mc-form-note">带 * 为必填。商家名称和经营范围请如实填写，不得包含违规业务。</p>
      <div className="mc-form-grid">
        <label>商家名称 *<input name="name" placeholder="例如：林汐小窝" required maxLength={120} autoComplete="organization" /></label>
        <label>联系人 *<input name="contactName" placeholder="姓名" required maxLength={80} autoComplete="name" /></label>
        <label>联系邮箱 *<input name="contactEmail" placeholder="name@example.com" type="email" required autoComplete="email" /></label>
        <label>邮箱验证码
          <span className="mc-domain-row">
            <input name="emailCode" placeholder="6 位验证码" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" />
            <button type="button" className="button" disabled={codeState.sending} onClick={(event) => void sendEmailCode(event)}>{codeState.sending ? "发送中…" : "获取验证码"}</button>
          </span>
          <small className="mc-hint">{codeState.message || "验证码发到联系邮箱，10 分钟有效；联系邮箱与已验证账号邮箱相同时可不填。"}</small>
        </label>
        <label>联系电话（可选）<input name="contactPhone" placeholder="手机号" maxLength={40} autoComplete="tel" /></label>
        <label className="mc-wide">
          商家域名（前缀可选）
          <span className="mc-domain-row">
            <input
              name="domainPrefix"
              value={domainPrefix}
              onChange={(event) => setDomainPrefix(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
              maxLength={32}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="例如 abc"
              aria-label="商家域名前缀"
            />
            <select
              value={domainSuffix}
              onChange={(event) => setDomainSuffix(event.target.value)}
              disabled={suffixState !== "ready"}
              aria-label="选择商家域名后缀"
              required
            >
              {suffixState === "loading" ? <option value="">商家后缀加载中…</option> : null}
              {suffixState === "error" ? <option value="">商家后缀加载失败</option> : null}
              {suffixOptions.map((option) => (
                <option key={option.suffix} value={option.suffix}>
                  .{option.suffix}{option.isDefault ? "（默认）" : ""}
                </option>
              ))}
            </select>
          </span>
          <small className="mc-hint">完整域名：{domainPreview}</small>
          {prefixCheck.message ? (
            <small
              className={prefixCheck.state === "available"
                ? "mc-check-ok"
                : prefixCheck.state === "unavailable" ? "mc-check-error" : "mc-hint"}
              role="status"
            >
              {prefixCheck.message}
            </small>
          ) : null}
          {suffixState === "error" ? (
            <small className="mc-check-error" role="alert">
              商家域名后缀加载失败：{suffixError ?? "请稍后重试"}。为避免域名分配到错误后缀，当前不能提交申请。
              <button
                type="button"
                className="mc-btn mc-btn-small"
                onClick={() => void loadSuffixes()}
              >
                重新加载后缀
              </button>
            </small>
          ) : null}
        </label>
        <label className="mc-wide">
          经营范围（可选）
          <textarea name="businessScope" maxLength={500} rows={3} placeholder="例如：数码配件、家居用品" />
        </label>
      </div>
      <button type="submit" className="mc-btn mc-btn-primary" disabled={submitDisabled}>
        {submitting
          ? "正在提交…"
          : suffixState === "loading"
            ? "正在加载商家域名后缀…"
            : suffixState === "error"
              ? "后缀加载失败，不能提交"
              : prefixCheck.state === "checking" && normalizedPrefix
                ? "正在检查商家域名…"
                : "提交申请"}
      </button>
      {dialog}
    </form>
  );
}
