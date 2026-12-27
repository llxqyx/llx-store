"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  createContext,
  FormEvent,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import { api } from "../lib/api";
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
 * 入驻通过后分配商家域名（默认 .example.net）。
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

  const load = useCallback(async () => {
    try {
      const result = await api<{
        merchant: MerchantProfile | null;
        application: MerchantApplication | null;
      }>("/v1/merchant/profile");
      setMerchant(normalizeMerchant(result.merchant));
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
    return (
      <div className="merchant-console mc-center">
        <div className="mc-card mc-empty">
          <h1>商家后台</h1>
          <p>请先登录账号，再进入商家后台。</p>
          <Link className="mc-btn mc-btn-primary" href="/login">去登录</Link>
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
          <h1>商家入驻</h1>
          <p className="mc-muted">
            提交后系统自动审核：通过后分配商家域名（默认 前缀.example.net），
            即可发布商品、处理订单、查看结算和申请提现；资料需要人工核对时，
            审核结果会显示在本页。开通分站请到客户中心「我的分站」办理。
          </p>
          <Notice error={error} message={message} />
          {application ? (
            <div className="mc-status-row">
              <div>
                <strong>{application.name}</strong>
                <small>
                  {application.contactName} · {application.contactEmail}
                  {application.businessScope ? ` · ${application.businessScope}` : ""}
                </small>
                <small>
                  提交于 {formatDateTime(application.createdAt)}
                  {application.reviewNote ? ` · 审核备注：${application.reviewNote}` : ""}
                </small>
                {application.status === "PENDING" ? <small>申请已转人工审核，审核结果会显示在这里。</small> : null}
                {application.status === "REJECTED" ? <small>申请未通过，可修改资料后重新提交。</small> : null}
              </div>
              <span className="mc-badge">{label(applicationStatusLabel, application.status)}</span>
            </div>
          ) : null}
          {!application || application.status === "REJECTED" ? (
            <ApplyForm
              onDone={async () => {
                setMessage("商家入驻申请已提交，审核结果会显示在本页。");
                await load();
              }}
              onError={setError}
            />
          ) : null}
          <p className="mc-muted"><Link href="/account">返回客户中心</Link></p>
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
              <img src={merchant.logoUrl} alt="" />
            ) : (
              <span aria-hidden="true">{merchant.name.slice(0, 1)}</span>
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
            {merchant.backendUrl ? <a href={merchant.backendUrl}>{merchant.hostname ?? "商家域名"}</a> : null}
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

function ApplyForm({
  onDone,
  onError,
}: {
  onDone: () => Promise<void>;
  onError: (text: string | null) => void;
}) {
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    setSubmitting(true);
    onError(null);
    try {
      await api("/v1/merchant-applications", {
        method: "POST",
        body: JSON.stringify({
          name: String(form.get("name") ?? "").trim(),
          contactName: String(form.get("contactName") ?? "").trim(),
          contactEmail: String(form.get("contactEmail") ?? "").trim(),
          contactPhone: String(form.get("contactPhone") ?? "").trim() || undefined,
          businessScope: String(form.get("businessScope") ?? "").trim() || undefined,
          domainPrefix: String(form.get("domainPrefix") ?? "").trim().toLowerCase() || undefined,
        }),
      });
      formElement.reset();
      await onDone();
    } catch (submitError) {
      onError(errorText(submitError, "提交申请失败"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="mc-form" onSubmit={submit}>
      <h2>填写入驻资料</h2>
      <div className="mc-form-grid">
        <label>商家名称<input name="name" required maxLength={120} autoComplete="organization" /></label>
        <label>联系人<input name="contactName" required maxLength={80} autoComplete="name" /></label>
        <label>联系邮箱<input name="contactEmail" type="email" required autoComplete="email" /></label>
        <label>联系电话（可选）<input name="contactPhone" maxLength={40} autoComplete="tel" /></label>
        <label>
          商家域名前缀（可选）
          <input name="domainPrefix" maxLength={32} autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="例如 abc，生成 abc.example.net" />
        </label>
        <label className="mc-wide">
          经营范围（可选）
          <textarea name="businessScope" maxLength={500} rows={3} placeholder="例如：数码配件、家居用品" />
        </label>
      </div>
      <button type="submit" className="mc-btn mc-btn-primary" disabled={submitting}>
        {submitting ? "正在提交…" : "提交申请"}
      </button>
    </form>
  );
}
