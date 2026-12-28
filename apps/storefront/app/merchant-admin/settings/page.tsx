"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { ImageUploader, imageAssetIdFromUrl, type UploadedImage } from "../image-uploader";
import { useMerchant } from "../merchant-shell";
import {
  commissionText, errorText, label, merchantStatusLabel,
  Notice, payoutMethodLabel,
} from "../ui";

export default function MerchantSettingsPage() {
  const { merchant, frozen, refresh } = useMerchant();
  const [logo, setLogo] = useState<UploadedImage[]>(
    merchant.logoUrl
      ? [{ assetId: imageAssetIdFromUrl(merchant.logoUrl), url: merchant.logoUrl }]
      : [],
  );
  const [method, setMethod] = useState(merchant.payoutMethod ?? "BANK");
  const [shareImage, setShareImage] = useState<UploadedImage[]>(
    merchant.shareImageUrl
      ? [{ assetId: imageAssetIdFromUrl(merchant.shareImageUrl), url: merchant.shareImageUrl }]
      : [],
  );
  const [saving, setSaving] = useState<string | null>(null);
  const [footer, setFooter] = useState<{ footerTitle: string | null; footerText: string | null; footerNotice: string | null }>({ footerTitle: null, footerText: null, footerNotice: null });
  const [marqueeItems, setMarqueeItems] = useState<Array<{ id: string; title: string; linkUrl: string | null; active: boolean; sortOrder: number }>>([]);
  const loadSiteNotices = useCallback(async () => {
    try {
      const [f, m] = await Promise.all([
        api<typeof footer>("/v1/merchant/footer"),
        api<{ items: typeof marqueeItems }>("/v1/merchant/marquee"),
      ]);
      setFooter(f); setMarqueeItems(m.items ?? []);
    } catch { /* 设置页其它功能不受影响 */ }
  }, []);
  useEffect(() => { void loadSiteNotices(); }, [loadSiteNotices]);
  async function saveFooter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSaving("footer"); setError(null); setMessage(null);
    try {
      const result = await api<typeof footer>("/v1/merchant/footer", { method: "PATCH", body: JSON.stringify({
        footerTitle: String(form.get("footerTitle") ?? "").trim() || null,
        footerText: String(form.get("footerText") ?? "").trim() || null,
        footerNotice: String(form.get("footerNotice") ?? "").trim() || null,
      }) });
      setFooter(result); setMessage("页脚提示已保存，只显示在你的商家店铺。");
    } catch (e) { setError(errorText(e, "页脚提示保存失败")); } finally { setSaving(null); }
  }
  async function addMarquee(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    setSaving("marquee"); setError(null); setMessage(null);
    try {
      await api("/v1/merchant/marquee", { method: "POST", body: JSON.stringify({
        title: String(form.get("title") ?? "").trim(),
        linkUrl: String(form.get("linkUrl") ?? "").trim() || null,
        sortOrder: Number(form.get("sortOrder") ?? 0) || 0,
        active: true,
      }) });
      formElement.reset(); await loadSiteNotices(); setMessage("跑马灯已添加，只显示在你的商家店铺。");
    } catch (e) { setError(errorText(e, "跑马灯添加失败")); } finally { setSaving(null); }
  }
  async function toggleMarquee(item: { id: string; active: boolean }) {
    try {
      await api(`/v1/merchant/marquee/${encodeURIComponent(item.id)}`, { method: "PATCH", body: JSON.stringify({ active: !item.active }) });
      await loadSiteNotices();
    } catch (e) { setError(errorText(e, "跑马灯更新失败")); }
  }
  async function deleteMarquee(id: string) {
    if (!window.confirm("确认删除这条跑马灯吗？")) return;
    try {
      await api(`/v1/merchant/marquee/${encodeURIComponent(id)}`, { method: "DELETE" });
      await loadSiteNotices();
    } catch (e) { setError(errorText(e, "跑马灯删除失败")); }
  }
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function save(section: string, body: Record<string, unknown>, doneText: string) {
    setSaving(section);
    setError(null);
    setMessage(null);
    try {
      await api("/v1/merchant/settings", { method: "PATCH", body: JSON.stringify(body) });
      await refresh();
      setMessage(doneText);
    } catch (saveError) {
      setError(errorText(saveError, "设置保存失败"));
    } finally {
      setSaving(null);
    }
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const logoChanged =
      (logo[0]?.url ?? null) !== (merchant.logoUrl ?? null);
    if (logoChanged && logo[0] && !logo[0].assetId) {
      setError("店标图片无效，请移除后重新上传再保存。");
      return;
    }
    await save("profile", {
      name: String(form.get("name") ?? "").trim(),
      contactName: String(form.get("contactName") ?? "").trim(),
      contactPhone: String(form.get("contactPhone") ?? "").trim() || null,
      businessScope: String(form.get("businessScope") ?? "").trim() || null,
      announcement: String(form.get("announcement") ?? "").trim() || null,
      defaultCarrier: String(form.get("defaultCarrier") ?? "").trim() || null,
      ...(logoChanged ? { logoAssetId: logo[0]?.assetId ?? null } : {}),
    }, "商家资料已保存。");
  }

  async function saveShare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const imageChanged = (shareImage[0]?.url ?? null) !== (merchant.shareImageUrl ?? null);
    if (imageChanged && shareImage[0] && !shareImage[0].assetId) {
      setError("分享图无效，请移除后重新上传再保存。");
      return;
    }
    await save("share", {
      shareTitle: String(form.get("shareTitle") ?? "").trim() || null,
      shareDescription: String(form.get("shareDescription") ?? "").trim() || null,
      ...(imageChanged ? { shareImageAssetId: shareImage[0]?.assetId ?? null } : {}),
    }, "分享设置已保存，微信/QQ 分享店铺链接时显示。");
  }

  async function savePayout(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await save("payout", {
      payout: {
        method,
        accountName: String(form.get("accountName") ?? "").trim(),
        account: String(form.get("account") ?? "").trim(),
      },
    }, "默认收款账号已保存，提现时可直接使用。");
    event.currentTarget.reset();
  }

  return (
    <div className="mc-page">
      <Notice error={error} message={message} />

      <section className="mc-card">
        <div className="mc-card-head"><h2>商家资料</h2><small>店标从本机上传</small></div>
        <form className="mc-form" onSubmit={saveProfile}>
          <div className="mc-form-grid">
            <div className="mc-field">
              <span>商家店标</span>
              <ImageUploader images={logo} onChange={setLogo} max={1} disabled={frozen}
                hint="建议正方形图片，显示在商家后台与店铺页。" />
            </div>
            <label>
              商家名称
              <input name="name" required maxLength={120} defaultValue={merchant.name} disabled={frozen} />
            </label>
            <label>
              联系人
              <input name="contactName" required maxLength={80} defaultValue={merchant.contactName} disabled={frozen} />
            </label>
            <label>
              联系电话（可选）
              <input name="contactPhone" maxLength={40} autoComplete="tel"
                defaultValue={merchant.contactPhone ?? ""} disabled={frozen} />
            </label>
            <label>
              默认物流公司（可选）
              <input name="defaultCarrier" maxLength={80} placeholder="发货时自动带出"
                defaultValue={merchant.defaultCarrier ?? ""} disabled={frozen} />
            </label>
            <label className="mc-wide">
              店铺公告（可选）
              <input name="announcement" maxLength={500} placeholder="例如：满 100 元包邮，下单后 48 小时内发货"
                defaultValue={merchant.announcement ?? ""} disabled={frozen} />
            </label>
            <label className="mc-wide">
              经营范围（可选）
              <textarea name="businessScope" maxLength={500} rows={3}
                defaultValue={merchant.businessScope ?? ""} disabled={frozen} />
            </label>
          </div>
          <div className="mc-actions">
            <button type="submit" className="mc-btn mc-btn-primary" disabled={frozen || saving === "profile"}>
              {saving === "profile" ? "正在保存…" : "保存商家资料"}
            </button>
          </div>
        </form>
      </section>

      <section className="mc-card">
        <div className="mc-card-head">
          <h2>默认收款账号</h2>
          <small>
            {merchant.payoutAccountMasked
              ? `当前：${label(payoutMethodLabel, merchant.payoutMethod)} · ${merchant.payoutAccountName} · ${merchant.payoutAccountMasked}`
              : "尚未设置"}
          </small>
        </div>
        <p className="mc-muted">
          保存后申请提现只需填写金额。账号加密存储，页面只显示末四位；重新填写即更换默认账号。
        </p>
        <form className="mc-form" onSubmit={savePayout}>
          <div className="mc-form-grid">
            <label>
              收款方式
              <select value={method} onChange={(event) => setMethod(event.target.value)} disabled={frozen}>
                <option value="BANK">银行卡</option>
                <option value="ALIPAY">支付宝</option>
                <option value="WECHAT">微信</option>
              </select>
            </label>
            <label>
              收款人姓名
              <input name="accountName" required maxLength={80} autoComplete="name" disabled={frozen} />
            </label>
            <label className="mc-wide">
              收款账号
              <input name="account" required minLength={4} maxLength={64} disabled={frozen}
                placeholder={method === "BANK" ? "银行卡号" : method === "ALIPAY" ? "支付宝账号" : "微信号"} />
            </label>
          </div>
          <div className="mc-actions">
            <button type="submit" className="mc-btn mc-btn-primary" disabled={frozen || saving === "payout"}>
              {saving === "payout" ? "正在保存…" : "保存默认收款账号"}
            </button>
            {merchant.payoutAccountMasked ? (
              <button type="button" className="mc-btn mc-btn-danger" disabled={frozen || saving === "payout-clear"}
                onClick={() => {
                  if (window.confirm("确认清除默认收款账号吗？之后提现需每次填写收款信息。")) {
                    void save("payout-clear", { payout: null }, "默认收款账号已清除。");
                  }
                }}>
                清除默认账号
              </button>
            ) : null}
          </div>
        </form>
      </section>

      <section className="mc-card">
        <div className="mc-card-head"><h2>分享设置</h2><small>微信/QQ 分享店铺链接时显示</small></div>
        <p className="mc-muted">
          留空时自动用商家名称、店铺公告和店标。分享图建议 1200×630，从本机直接上传。
        </p>
        <form className="mc-form" onSubmit={saveShare}>
          <div className="mc-form-grid">
            <div className="mc-field">
              <span>分享图（可选）</span>
              <ImageUploader images={shareImage} onChange={setShareImage} max={1} disabled={frozen}
                hint="建议 1200×630 横图，显示在分享卡片上。" />
            </div>
            <label>
              分享标题（可选）
              <input name="shareTitle" maxLength={120} placeholder={merchant.name}
                defaultValue={merchant.shareTitle ?? ""} disabled={frozen} />
            </label>
            <label className="mc-wide">
              分享介绍（可选）
              <textarea name="shareDescription" maxLength={300} rows={3}
                placeholder="一句话介绍你的店铺，分享时显示在标题下方"
                defaultValue={merchant.shareDescription ?? ""} disabled={frozen} />
            </label>
          </div>
          <div className="mc-actions">
            <button type="submit" className="mc-btn mc-btn-primary" disabled={frozen || saving === "share"}>
              {saving === "share" ? "正在保存…" : "保存分享设置"}
            </button>
          </div>
        </form>
      </section>


      <section className="mc-card">
        <div className="mc-card-head"><h2>页脚提示</h2><small>只显示在你的商家店铺页脚</small></div>
        <form className="mc-form" onSubmit={saveFooter} key={JSON.stringify(footer)}>
          <div className="mc-form-grid">
            <label>页脚标题（可选）<input name="footerTitle" maxLength={120} placeholder={merchant.name} defaultValue={footer.footerTitle ?? ""} disabled={frozen} /></label>
            <label className="mc-wide">页脚说明（可选）<input name="footerText" maxLength={500} placeholder="商品价格、库存与交付方式以商品详情和订单页面为准。" defaultValue={footer.footerText ?? ""} disabled={frozen} /></label>
            <label className="mc-wide">页脚底部提示（可选）<input name="footerNotice" maxLength={500} placeholder="下单前请确认商品规格、收货信息与应付金额。" defaultValue={footer.footerNotice ?? ""} disabled={frozen} /></label>
          </div>
          <div className="mc-actions"><button type="submit" className="mc-btn mc-btn-primary" disabled={frozen || saving === "footer"}>{saving === "footer" ? "正在保存…" : "保存页脚提示"}</button></div>
        </form>
      </section>

      <section className="mc-card">
        <div className="mc-card-head"><h2>跑马灯提示</h2><small>只显示在你的商家店铺顶部</small></div>
        {marqueeItems.length ? (
          <ul className="mc-list">
            {marqueeItems.map((item) => (
              <li key={item.id}>
                <span>{item.title}{item.active ? "" : "（已停用）"}</span>
                <span>
                  <button type="button" className="mc-btn mc-btn-small" disabled={frozen} onClick={() => void toggleMarquee(item)}>{item.active ? "停用" : "启用"}</button>
                  <button type="button" className="mc-btn mc-btn-small mc-btn-danger" disabled={frozen} onClick={() => void deleteMarquee(item.id)}>删除</button>
                </span>
              </li>
            ))}
          </ul>
        ) : <p className="mc-muted">还没有跑马灯，添加后显示在店铺顶部滚动播放。</p>}
        <form className="mc-form" onSubmit={addMarquee}>
          <div className="mc-form-grid">
            <label className="mc-wide">提示内容<input name="title" required maxLength={200} placeholder="例如：新店开业，全场满 100 包邮" disabled={frozen} /></label>
            <label>跳转链接（可选）<input name="linkUrl" type="url" maxLength={2000} placeholder="https://" disabled={frozen} /></label>
            <label>排序（小在前）<input name="sortOrder" type="number" defaultValue={0} disabled={frozen} /></label>
          </div>
          <div className="mc-actions"><button type="submit" className="mc-btn mc-btn-primary" disabled={frozen || saving === "marquee"}>{saving === "marquee" ? "正在添加…" : "添加跑马灯"}</button></div>
        </form>
      </section>

      <section className="mc-card">
        <div className="mc-card-head"><h2>入驻信息</h2><small>由店铺管理员维护，不可自行修改</small></div>
        <dl className="mc-detail-grid">
          <div><dt>经营状态</dt><dd>{label(merchantStatusLabel, merchant.status)}</dd></div>
          <div><dt>平台佣金率</dt><dd>{commissionText(merchant.commissionRateBps)}</dd></div>
          <div><dt>联系邮箱</dt><dd>{merchant.contactEmail}</dd></div>
          <div><dt>入驻时间</dt><dd>{formatDateTime(merchant.approvedAt ?? merchant.createdAt)}</dd></div>
          {merchant.frozenReason ? (
            <div className="mc-wide"><dt>冻结说明</dt><dd>{merchant.frozenReason}</dd></div>
          ) : null}
        </dl>
        {merchant.hostname ? (
          <p className="mc-muted">商家域名：{merchant.hostname}</p>
        ) : null}
      </section>
    </div>
  );
}
