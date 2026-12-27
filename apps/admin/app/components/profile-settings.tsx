"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  LOCALE_OPTIONS,
  normalizeLocale,
  storePreferences,
  t,
  type SupportedLocale,
} from "../lib/i18n";
import { formatDateTime } from "../lib/format";

export interface AdminProfile {
  displayName: string | null;
  avatarUrl: string | null;
  bio: string | null;
  phone: string | null;
  locale: string;
  timezone: string;
  notificationPrefs: {
    email: boolean;
    order: boolean;
    system: boolean;
    marketing: boolean;
    security: true;
  };
}

interface ProfileAccount {
  email: string;
  emailVerified: boolean;
  mfaEnabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  platformRole: string | null;
  tenantRole: string | null;
  tenant: { slug: string; name: string } | null;
}

interface ProfileResponse {
  profile: AdminProfile;
  account: ProfileAccount;
}

type RequestFn = <T>(path: string, init?: RequestInit) => Promise<T>;

const FALLBACK_TIME_ZONES = [
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Taipei",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Singapore",
  "Europe/London",
  "Europe/Paris",
  "America/New_York",
  "America/Los_Angeles",
  "Australia/Sydney",
  "UTC",
];

function timeZoneOptions(current: string): string[] {
  let zones = FALLBACK_TIME_ZONES;
  try {
    const supported = Intl.supportedValuesOf("timeZone");
    if (supported.length) zones = ["UTC", ...supported];
  } catch {
    // 旧浏览器无 supportedValuesOf 时用常用时区列表。
  }
  return zones.includes(current) ? zones : [current, ...zones];
}

const NOTIFICATION_ITEMS = [
  { key: "email", labelKey: "profile.notify.email", noteKey: "profile.notify.email.note" },
  { key: "order", labelKey: "profile.notify.order", noteKey: "profile.notify.order.note" },
  { key: "system", labelKey: "profile.notify.system", noteKey: "profile.notify.system.note" },
  { key: "marketing", labelKey: "profile.notify.marketing", noteKey: "profile.notify.marketing.note" },
] as const;


/** 本地直传地址同源相对化，避免跨源导致 Failed to fetch。 */
function relativeUploadUrl(uploadUrl: string): string {
  try {
    const parsed = new URL(uploadUrl, window.location.origin);
    if (parsed.pathname.startsWith("/v1/storage/mock-upload/")) return `${parsed.pathname}${parsed.search}`;
  } catch { /* 保持原地址 */ }
  return uploadUrl;
}

export function ProfileSettings({
  request,
  onProfileChange,
  initialLocale = "zh-CN",
}: {
  request: RequestFn;
  onProfileChange: (profile: AdminProfile) => void;
  initialLocale?: SupportedLocale;
}) {
  const [profile, setProfile] = useState<AdminProfile | null>(null);
  const [account, setAccount] = useState<ProfileAccount | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [locale, setLocale] = useState<SupportedLocale>(initialLocale);
  const tr = (key: string, vars?: Record<string, string | number>) => t(locale, key, vars);

  const apply = useCallback(
    (result: ProfileResponse) => {
      setProfile(result.profile);
      setAccount(result.account);
      onProfileChange(result.profile);
      // 语言/时区偏好即时生效并缓存本机；数据库账号偏好为准，
      // 登录后 /v1/admin/me 会再次同步，跨设备一致。
      setLocale(normalizeLocale(result.profile.locale));
      storePreferences({
        locale: normalizeLocale(result.profile.locale),
        timezone: result.profile.timezone,
      });
    },
    [onProfileChange],
  );

  useEffect(() => {
    let cancelled = false;
    request<ProfileResponse>("/v1/admin/profile")
      .then((result) => {
        if (!cancelled) apply(result);
      })
      .catch((loadError) => {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : tr("profile.loadFailed"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // 仅首次加载；apply 依赖的回调由父组件稳定传入语义使用。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile || saving) return;
    const form = new FormData(event.currentTarget);
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const result = await request<ProfileResponse & { changedFields: string[] }>("/v1/admin/profile", {
        method: "PATCH",
        body: JSON.stringify({
          displayName: String(form.get("displayName") ?? "").trim(),
          bio: String(form.get("bio") ?? "").trim() || null,
          phone: String(form.get("phone") ?? "").trim() || null,
          locale: String(form.get("locale") ?? "zh-CN"),
          timezone: String(form.get("timezone") ?? "Asia/Shanghai"),
          notificationPrefs: {
            email: form.get("notify-email") === "on",
            order: form.get("notify-order") === "on",
            system: form.get("notify-system") === "on",
            marketing: form.get("notify-marketing") === "on",
          },
        }),
      });
      apply(result);
      setMessage(result.changedFields.length ? tr("profile.saved") : tr("profile.noChange"));
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : tr("profile.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function uploadAvatar(file: File) {
    if (uploading) return;
    setUploading(true);
    setError(null);
    setMessage(null);
    try {
      const created = await request<{ asset: { id: string }; uploadUrl: string }>(
        "/v1/admin/profile/avatar/uploads",
        {
          method: "POST",
          body: JSON.stringify({
            filename: file.name,
            contentType: file.type || "application/octet-stream",
            sizeBytes: file.size,
          }),
        },
      );
      const upload = await fetch(relativeUploadUrl(created.uploadUrl), {
        method: "PUT",
        headers: { "content-type": file.type || "application/octet-stream" },
        body: file,
      });
      if (!upload.ok) throw new Error(tr("profile.avatarUploadFailed", { status: upload.status }));
      const result = await request<ProfileResponse>("/v1/admin/profile/avatar/complete", {
        method: "POST",
        body: JSON.stringify({ assetId: created.asset.id }),
      });
      apply(result);
      setMessage(tr("profile.avatarUpdated"));
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : tr("profile.avatarUpload"));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function removeAvatar() {
    if (!window.confirm(tr("profile.avatarRemoveConfirm"))) return;
    setError(null);
    setMessage(null);
    try {
      apply(await request<ProfileResponse>("/v1/admin/profile/avatar", { method: "DELETE" }));
      setMessage(tr("profile.avatarRemoved"));
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : tr("profile.avatarRemoveFailed"));
    }
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const newPassword = String(form.get("newPassword") ?? "");
    if (newPassword !== String(form.get("confirmPassword") ?? "")) {
      setError(tr("profile.passwordMismatch"));
      return;
    }
    setError(null);
    setMessage(null);
    try {
      const result = await request<{ message: string }>("/v1/auth/change-password", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: String(form.get("currentPassword") ?? ""),
          newPassword,
        }),
      });
      formElement.reset();
      setMessage(result.message);
    } catch (passwordError) {
      setError(passwordError instanceof Error ? passwordError.message : tr("profile.passwordChangeFailed"));
    }
  }

  if (loading) return <p className="empty-note">{tr("profile.loading")}</p>;
  if (!profile || !account) {
    return (
      <section className="card">
        <h2>{tr("profile.title")}</h2>
        {error ? <div className="alert alert-error">{error}</div> : <p className="empty-note">{tr("profile.unavailable")}</p>}
      </section>
    );
  }

  const displayName = profile.displayName?.trim() || tr("common.admin");
  const roleLabel = account.platformRole
    ? tr("profile.hqRole", { role: account.platformRole })
    : account.tenantRole
      ? tr("profile.storeRole", { store: account.tenant?.name ?? tr("common.store"), role: account.tenantRole })
      : tr("profile.adminAccount");

  return (
    <div className="profile-settings">
      {message ? <div className="alert alert-success">{message}</div> : null}
      {error ? <div className="alert alert-error">{error}</div> : null}

      <section className="card profile-card">
        <div className="profile-head">
          {profile.avatarUrl ? (
            // 头像为已校验的公开资产地址，尺寸固定避免布局跳动。
            // eslint-disable-next-line @next/next/no-img-element
            <img className="profile-avatar" src={profile.avatarUrl} alt={tr("profile.avatarAlt", { name: displayName })} width={72} height={72} />
          ) : (
            <span className="profile-avatar profile-avatar-fallback" aria-hidden="true">
              {displayName.slice(0, 1).toUpperCase()}
            </span>
          )}
          <div>
            <h2>{displayName}</h2>
            <p className="muted">
              {roleLabel}
              {account.tenant ? ` · ${account.tenant.name}（${account.tenant.slug}）` : ""}
            </p>
            <div className="inline-actions">
              <button
                className="button button-secondary"
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploading ? tr("profile.avatarUploading") : profile.avatarUrl ? tr("profile.avatarChange") : tr("profile.avatarUpload")}
              </button>
              {profile.avatarUrl ? (
                <button className="button button-secondary" type="button" disabled={uploading} onClick={() => void removeAvatar()}>
                  {tr("profile.avatarRemove")}
                </button>
              ) : null}
            </div>
            <small className="muted">{tr("profile.avatarHint")}</small>
          </div>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
          hidden
          aria-label={tr("profile.chooseAvatar")}
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void uploadAvatar(file);
          }}
        />

        {/* 头像变更不重挂表单，避免清空未保存的编辑内容。 */}
        <form className="profile-form" onSubmit={saveProfile} key={JSON.stringify({ ...profile, avatarUrl: null })}>
          <label>
            {tr("profile.displayName")}
            <input name="displayName" required maxLength={80} defaultValue={profile.displayName ?? ""} placeholder={tr("profile.displayNamePlaceholder")} autoComplete="name" />
            <small>{tr("profile.displayNameHint")}</small>
          </label>
          <label>
            {tr("profile.emailReadonly")}
            <input value={account.email} readOnly disabled autoComplete="email" />
            <small>{account.emailVerified ? tr("profile.emailVerified") : tr("profile.emailUnverified")} · {tr("profile.emailChangeHint")}</small>
          </label>
          <label className="profile-form-wide">
            {tr("profile.bio")}
            <textarea name="bio" rows={3} maxLength={500} defaultValue={profile.bio ?? ""} placeholder={tr("profile.bioPlaceholder")} />
          </label>
          <label>
            {tr("profile.phone")}
            <input name="phone" maxLength={24} defaultValue={profile.phone ?? ""} placeholder={tr("profile.phonePlaceholder")} autoComplete="tel" inputMode="tel" />
          </label>
          <label>
            {tr("profile.language")}
            <select name="locale" defaultValue={profile.locale} onChange={(event) => setLocale(normalizeLocale(event.target.value))}>
              {LOCALE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            {tr("profile.timezone")}
            <select name="timezone" defaultValue={profile.timezone}>
              {timeZoneOptions(profile.timezone).map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="profile-notifications profile-form-wide">
            <legend>{tr("profile.notifications")}</legend>
            {NOTIFICATION_ITEMS.map((item) => (
              <label key={item.key} className="profile-notification-item">
                <input
                  type="checkbox"
                  name={`notify-${item.key}`}
                  defaultChecked={profile.notificationPrefs[item.key]}
                />
                <span>
                  <strong>{tr(item.labelKey)}</strong>
                  <small>{tr(item.noteKey)}</small>
                </span>
              </label>
            ))}
            <label className="profile-notification-item">
              <input type="checkbox" checked disabled aria-label={tr("profile.notify.security.label")} />
              <span>
                <strong>{tr("profile.notify.security")}</strong>
                <small>{tr("profile.notify.security.note")}</small>
              </span>
            </label>
          </fieldset>
          <div className="profile-form-wide">
            <button className="button button-primary" type="submit" disabled={saving}>
              {saving ? tr("profile.saving") : tr("profile.save")}
            </button>
          </div>
        </form>
      </section>

      <section className="card profile-card">
        <h2>{tr("profile.accountSecurity")}</h2>
        <dl className="finance-rows">
          <div>
            <dt>{tr("profile.mfa")}</dt>
            <dd>{account.mfaEnabled ? tr("profile.enabled") : tr("profile.disabled")}</dd>
          </div>
          <div>
            <dt>{tr("profile.createdAt")}</dt>
            <dd>{formatDateTime(account.createdAt, locale, profile.timezone)}</dd>
          </div>
          <div>
            <dt>{tr("profile.lastLoginAt")}</dt>
            <dd>{account.lastLoginAt ? formatDateTime(account.lastLoginAt, locale, profile.timezone) : tr("profile.noRecord")}</dd>
          </div>
        </dl>
        <h3>{tr("profile.changePassword")}</h3>
        <form className="profile-form" onSubmit={changePassword}>
          <label>
            {tr("profile.currentPassword")}
            <input name="currentPassword" type="password" required autoComplete="current-password" />
          </label>
          <label>
            {tr("profile.newPassword")}
            <input name="newPassword" type="password" required minLength={12} maxLength={128} autoComplete="new-password" />
            <small>{tr("profile.newPasswordHint")}</small>
          </label>
          <label>
            {tr("profile.confirmPassword")}
            <input name="confirmPassword" type="password" required minLength={12} maxLength={128} autoComplete="new-password" />
          </label>
          <div>
            <button className="button button-primary" type="submit">
              {tr("profile.changePassword")}
            </button>
            <small className="muted">{tr("profile.passwordHint")}</small>
          </div>
        </form>
      </section>
    </div>
  );
}
