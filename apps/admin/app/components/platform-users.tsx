"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { formatDateTime } from "../lib/format";
import { StatusBadge } from "./ui";

/**
 * 用户权限 · 已注册用户（总部）：全站注册用户列表、搜索与筛选、
 * 总部角色管理、冻结/恢复，以及每个用户在各店铺的成员角色管理。
 * 店铺成员与总部角色分开显示；商家/分站身份不在此混同。
 * 接口：GET/PATCH /v1/admin/platform/users[/:userId[/memberships/:memberId]]
 */

export type PlatformUsersRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

interface Membership {
  id: string;
  tenantId: string;
  tenantName: string;
  tenantSlug: string | null;
  tenantStatus: string | null;
  role: string;
  status: string;
}

interface RegisteredUser {
  id: string;
  email: string;
  displayName: string | null;
  avatarUrl: string | null;
  status: string;
  emailVerified: boolean;
  mfaEnabled: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  platformRole: string | null;
  platformStatus: string | null;
  isSelf: boolean;
  pointsTotal: number;
  pointAccounts: Array<{
    tenantId: string;
    tenantName: string;
    balance: number;
    totalEarned: number;
    totalUsed: number;
  }>;
  storeApplications: Array<{
    id: string;
    storeName: string;
    hostname: string;
    planCode: string;
    billingCycle: string;
    status: string;
    createdAt: string;
  }>;
  memberships: Membership[];
}

interface UserListResult {
  items: RegisteredUser[];
  total: number;
  page: number;
  pageSize: number;
  summary: {
    total: number;
    active: number;
    disabled: number;
    verified: number;
    platformAdmins: number;
  };
}

const PAGE_SIZE = 20;

const PLATFORM_ROLE_LABELS: Record<string, string> = {
  SUPER_ADMIN: "超级管理员",
  ADMIN: "总部管理员",
  SUPPORT: "总部客服",
};

const STORE_APPLICATION_STATUS: Record<string, string> = {
  PENDING_PAYMENT: "待付款",
  PENDING_REVIEW: "待审核",
  APPROVED: "已开通",
  ACTIVE: "已开通",
  REJECTED: "已拒绝",
  EXPIRED: "已过期",
  CANCELLED: "已取消",
};

const MEMBER_ROLE_LABELS: Record<string, string> = {
  OWNER: "所有者",
  ADMIN: "管理员",
  OPERATOR: "运营",
  SUPPORT: "客服",
  FINANCE: "财务",
  FINANCE_READONLY: "只读财务",
};

export function PlatformUsers({
  request,
  canManage,
  actorRole,
}: {
  request: PlatformUsersRequest;
  canManage: boolean;
  actorRole: string | null;
}) {
  const [data, setData] = useState<UserListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string>("");
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [platformRole, setPlatformRole] = useState("");
  const [verified, setVerified] = useState("");
  const [page, setPage] = useState(1);
  const [panelUserId, setPanelUserId] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [pointsTenantId, setPointsTenantId] = useState("");
  const [pointsDelta, setPointsDelta] = useState("");
  const [pointsReason, setPointsReason] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(PAGE_SIZE),
      });
      if (query) params.set("q", query);
      if (status) params.set("status", status);
      if (platformRole) params.set("platformRole", platformRole);
      if (verified) params.set("verified", verified);
      setData(await request<UserListResult>(`/v1/admin/platform/users?${params}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载用户列表失败");
    } finally {
      setLoading(false);
    }
  }, [request, page, query, status, platformRole, verified]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (id: string, run: () => Promise<unknown>, done: string) => {
    setBusyId(id);
    setError(null);
    setMessage(null);
    try {
      await run();
      setMessage(done);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusyId("");
    }
  };

  const updateUser = (user: RegisteredUser, body: Record<string, string>, done: string) =>
    act(
      user.id,
      () =>
        request(`/v1/admin/platform/users/${user.id}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        }),
      done,
    );

  const freeze = (user: RegisteredUser) => {
    if (!window.confirm(`冻结用户 ${user.email}？冻结后该用户立即被踢下线且不能登录，恢复后需重新登录。`)) return;
    void updateUser(user, { status: "DISABLED" }, `已冻结 ${user.email}`);
  };

  const resetPassword = (user: RegisteredUser) => {
    if (!window.confirm(`重置 ${user.email} 的密码？重置后该用户全部设备被踢下线，须用新密码登录。`)) return;
    void act(
      user.id,
      () =>
        request(`/v1/admin/platform/users/${user.id}/reset-password`, {
          method: "POST",
          body: JSON.stringify({ password: newPassword }),
        }),
      `已重置 ${user.email} 的密码，请把新密码告知用户`,
    ).then(() => setNewPassword(""));
  };

  const adjustPoints = (user: RegisteredUser) => {
    const delta = Number(pointsDelta);
    if (!pointsTenantId || !Number.isInteger(delta) || delta === 0 || !pointsReason.trim()) {
      setError("请选择店铺、填写非零整数积分和调整原因");
      return;
    }
    void act(
      user.id,
      () =>
        request(`/v1/admin/platform/users/${user.id}/points`, {
          method: "POST",
          body: JSON.stringify({ tenantId: pointsTenantId, delta, reason: pointsReason.trim() }),
        }),
      `已调整 ${user.email} 的积分`,
    ).then(() => { setPointsDelta(""); setPointsReason(""); });
  };

  const deleteUser = (user: RegisteredUser) => {
    if (!window.confirm(`删除账号 ${user.email}？账号将被停用并匿名化，邮箱释放可重新注册，订单与财务历史保留。此操作不可恢复。`)) return;
    void act(
      user.id,
      () => request(`/v1/admin/platform/users/${user.id}`, { method: "DELETE" }),
      `已删除账号 ${user.email}`,
    );
  };

  const openPanel = (user: RegisteredUser) => {
    setPanelUserId(panelUserId === user.id ? "" : user.id);
    setNewPassword("");
    setPointsDelta("");
    setPointsReason("");
    setPointsTenantId(user.pointAccounts[0]?.tenantId ?? user.memberships[0]?.tenantId ?? "");
  };

  const changePlatformRole = (user: RegisteredUser, role: string) => {
    const label = role === "NONE" ? "普通用户" : PLATFORM_ROLE_LABELS[role] ?? role;
    if (!window.confirm(`把 ${user.email} 的总部角色改为「${label}」？`)) {
      void load();
      return;
    }
    void updateUser(user, { platformRole: role }, `已更新 ${user.email} 的总部角色`);
  };

  const updateMembership = (
    user: RegisteredUser,
    member: Membership,
    body: Record<string, string>,
    done: string,
  ) =>
    act(
      member.id,
      () =>
        request(`/v1/admin/platform/users/${user.id}/memberships/${member.id}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        }),
      done,
    );

  const search = (event: FormEvent) => {
    event.preventDefault();
    setPage(1);
    setQuery(queryInput.trim());
  };

  const summary = data?.summary;
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE));
  // 与服务端一致：ADMIN 不能触碰 ADMIN/SUPER_ADMIN 账号。
  const manageable = (user: RegisteredUser) =>
    canManage &&
    !user.isSelf &&
    (actorRole === "SUPER_ADMIN" ||
      (user.platformRole !== "SUPER_ADMIN" && user.platformRole !== "ADMIN"));

  return (
    <section className="card">
      <div className="panel-head">
        <div>
          <h2 id="registered-users">已注册用户</h2>
          <p className="muted">
            全站注册账号统一管理：搜索、总部角色、封禁（冻结）与解冻、改密码、账号积分、删除账号、店铺申请查看；店铺成员角色在每个用户下单独调整。
            {!canManage ? "当前账号只有查看权限。" : ""}
          </p>
        </div>
        <button type="button" className="button button-secondary" onClick={() => void load()}>
          刷新
        </button>
      </div>

      {summary ? (
        <div className="kpi-grid">
          <div className="kpi-card"><small>注册用户</small><strong>{summary.total}</strong></div>
          <div className="kpi-card"><small>正常</small><strong>{summary.active}</strong></div>
          <div className="kpi-card"><small>已冻结</small><strong>{summary.disabled}</strong></div>
          <div className="kpi-card"><small>邮箱已验证</small><strong>{summary.verified}</strong></div>
          <div className="kpi-card"><small>总部管理员</small><strong>{summary.platformAdmins}</strong></div>
        </div>
      ) : null}

      <div className="merchant-toolbar">
        <form className="merchant-search" onSubmit={search}>
          <input
            value={queryInput}
            onChange={(event) => setQueryInput(event.target.value)}
            placeholder="搜索邮箱、显示名或用户 ID"
            aria-label="搜索用户"
          />
          <button type="submit" className="button button-primary">搜索</button>
          {query ? (
            <button
              type="button"
              className="button button-secondary"
              onClick={() => { setQueryInput(""); setQuery(""); setPage(1); }}
            >
              清除
            </button>
          ) : null}
        </form>
        <select
          value={status}
          aria-label="按状态筛选"
          onChange={(event) => { setStatus(event.target.value); setPage(1); }}
        >
          <option value="">全部状态</option>
          <option value="ACTIVE">正常</option>
          <option value="DISABLED">已冻结</option>
        </select>
        <select
          value={platformRole}
          aria-label="按总部角色筛选"
          onChange={(event) => { setPlatformRole(event.target.value); setPage(1); }}
        >
          <option value="">全部角色</option>
          <option value="NONE">普通用户</option>
          <option value="SUPER_ADMIN">超级管理员</option>
          <option value="ADMIN">总部管理员</option>
          <option value="SUPPORT">总部客服</option>
        </select>
        <select
          value={verified}
          aria-label="按邮箱验证筛选"
          onChange={(event) => { setVerified(event.target.value); setPage(1); }}
        >
          <option value="">邮箱验证不限</option>
          <option value="true">已验证</option>
          <option value="false">未验证</option>
        </select>
      </div>

      {error ? <p className="alert alert-error" role="alert">{error}</p> : null}
      {message ? <p className="alert alert-success" role="status">{message}</p> : null}
      {loading && !data ? <p className="muted">加载中…</p> : null}
      {!loading && data && data.items.length === 0 ? (
        <p className="muted">没有符合条件的注册用户。</p>
      ) : null}

      <ul className="list merchant-list">
        {(data?.items ?? []).map((user) => (
          <li key={user.id}>
            <div className="merchant-record-main">
              <strong>
                {user.displayName || user.email}
                {user.isSelf ? "（本人）" : ""}
              </strong>
              <small>
                {user.email} · 注册 {formatDateTime(user.createdAt)} · 最近登录 {formatDateTime(user.lastLoginAt)}
              </small>
              <small>
                {user.emailVerified ? "邮箱已验证" : "邮箱未验证"}
                {user.mfaEnabled ? " · 已开启 MFA" : ""}
                {" · 总部角色："}
                {user.platformRole
                  ? `${PLATFORM_ROLE_LABELS[user.platformRole] ?? user.platformRole}${user.platformStatus === "DISABLED" ? "（已停用）" : ""}`
                  : "普通用户"}
              </small>
              {user.memberships.length ? (
                <small>
                  店铺成员：
                  {user.memberships
                    .map((m) => `${m.tenantName}（${MEMBER_ROLE_LABELS[m.role] ?? m.role}${m.status !== "ACTIVE" ? `/${m.status === "DISABLED" ? "已停用" : "待接受"}` : ""}）`)
                    .join("、")}
                </small>
              ) : (
                <small>店铺成员：无</small>
              )}

              <small>
                账号积分：{user.pointsTotal}
                {user.pointAccounts.length
                  ? `（${user.pointAccounts.map((a) => `${a.tenantName} ${a.balance}`).join("、")}）`
                  : ""}
              </small>
              {user.storeApplications.length ? (
                <small>
                  店铺申请：
                  {user.storeApplications
                    .map((a) => `${a.storeName}（${a.hostname}，${STORE_APPLICATION_STATUS[a.status] ?? a.status}）`)
                    .join("、")}
                </small>
              ) : (
                <small>店铺申请：无</small>
              )}

              {manageable(user) ? (
                <div className="inline-actions">
                  <label>
                    总部角色
                    <select
                      value={user.platformRole ?? "NONE"}
                      disabled={busyId === user.id}
                      onChange={(event) => changePlatformRole(user, event.target.value)}
                    >
                      <option value="NONE">普通用户</option>
                      <option value="SUPPORT">总部客服</option>
                      {actorRole === "SUPER_ADMIN" ? <option value="ADMIN">总部管理员</option> : null}
                      {actorRole === "SUPER_ADMIN" ? <option value="SUPER_ADMIN">超级管理员</option> : null}
                    </select>
                  </label>
                  {user.platformRole ? (
                    user.platformStatus === "DISABLED" ? (
                      <button
                        type="button"
                        className="button button-secondary"
                        disabled={busyId === user.id}
                        onClick={() => void updateUser(user, { platformStatus: "ACTIVE" }, `已启用 ${user.email} 的总部权限`)}
                      >
                        启用总部权限
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="button button-secondary"
                        disabled={busyId === user.id}
                        onClick={() => void updateUser(user, { platformStatus: "DISABLED" }, `已停用 ${user.email} 的总部权限`)}
                      >
                        停用总部权限
                      </button>
                    )
                  ) : null}
                  {user.status === "DISABLED" ? (
                    <button
                      type="button"
                      className="button button-primary"
                      disabled={busyId === user.id}
                      onClick={() => void updateUser(user, { status: "ACTIVE" }, `已恢复 ${user.email}`)}
                    >
                      恢复账号
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="button button-secondary"
                      disabled={busyId === user.id}
                      onClick={() => freeze(user)}
                    >
                      冻结账号
                    </button>
                  )}
                </div>
              ) : null}

              {manageable(user) ? (
                <div className="inline-actions">
                  <button
                    type="button"
                    className="button button-secondary"
                    disabled={busyId === user.id}
                    onClick={() => openPanel(user)}
                  >
                    {panelUserId === user.id ? "收起" : "改密码 / 积分"}
                  </button>
                  <button
                    type="button"
                    className="button button-secondary"
                    disabled={busyId === user.id}
                    onClick={() => deleteUser(user)}
                  >
                    删除账号
                  </button>
                </div>
              ) : null}

              {manageable(user) && panelUserId === user.id ? (
                <div className="inline-actions">
                  <label>
                    新密码（至少 12 位，含字母和数字）
                    <input
                      type="password"
                      value={newPassword}
                      onChange={(event) => setNewPassword(event.target.value)}
                      autoComplete="new-password"
                    />
                  </label>
                  <button
                    type="button"
                    className="button button-primary"
                    disabled={busyId === user.id || newPassword.length < 12}
                    onClick={() => resetPassword(user)}
                  >
                    重置密码
                  </button>
                  <label>
                    积分店铺
                    <select
                      value={pointsTenantId}
                      onChange={(event) => setPointsTenantId(event.target.value)}
                    >
                      <option value="">选择店铺</option>
                      {[...user.pointAccounts.map((a) => ({ id: a.tenantId, name: a.tenantName })),
                        ...user.memberships.map((m) => ({ id: m.tenantId, name: m.tenantName }))]
                        .filter((v, i, arr) => arr.findIndex((x) => x.id === v.id) === i)
                        .map((t) => (
                          <option key={t.id} value={t.id}>{t.name}</option>
                        ))}
                    </select>
                  </label>
                  <label>
                    增减积分（负数扣减）
                    <input
                      type="number"
                      value={pointsDelta}
                      onChange={(event) => setPointsDelta(event.target.value)}
                    />
                  </label>
                  <label>
                    调整原因
                    <input
                      value={pointsReason}
                      onChange={(event) => setPointsReason(event.target.value)}
                      placeholder="必填，写入积分流水"
                    />
                  </label>
                  <button
                    type="button"
                    className="button button-primary"
                    disabled={busyId === user.id}
                    onClick={() => adjustPoints(user)}
                  >
                    调整积分
                  </button>
                </div>
              ) : null}

              {canManage && user.memberships.length ? (
                <div className="inline-actions">
                  {user.memberships.map((member) => (
                    <label key={member.id}>
                      {member.tenantName}
                      <select
                        value={member.role}
                        disabled={busyId === member.id}
                        aria-label={`${member.tenantName} 成员角色`}
                        onChange={(event) =>
                          void updateMembership(user, member, { role: event.target.value }, `已更新 ${user.email} 在「${member.tenantName}」的角色`)
                        }
                      >
                        {Object.entries(MEMBER_ROLE_LABELS).map(([value, label]) => (
                          <option key={value} value={value}>{label}</option>
                        ))}
                      </select>
                      {member.status === "DISABLED" ? (
                        <button
                          type="button"
                          className="button button-secondary"
                          disabled={busyId === member.id}
                          onClick={() => void updateMembership(user, member, { status: "ACTIVE" }, `已恢复 ${user.email} 在「${member.tenantName}」的成员资格`)}
                        >
                          恢复成员
                        </button>
                      ) : member.status === "ACTIVE" ? (
                        <button
                          type="button"
                          className="button button-secondary"
                          disabled={busyId === member.id}
                          onClick={() => void updateMembership(user, member, { status: "DISABLED" }, `已停用 ${user.email} 在「${member.tenantName}」的成员资格`)}
                        >
                          停用成员
                        </button>
                      ) : null}
                    </label>
                  ))}
                </div>
              ) : null}
            </div>
            <StatusBadge status={user.status === "DISABLED" ? "DISABLED" : "ACTIVE"} />
          </li>
        ))}
      </ul>

      {data && data.total > PAGE_SIZE ? (
        <div className="merchant-pagination">
          <button
            type="button"
            className="button button-secondary"
            disabled={page <= 1 || loading}
            onClick={() => setPage((current) => current - 1)}
          >
            上一页
          </button>
          <span>第 {page} / {totalPages} 页 · 共 {data.total} 名用户</span>
          <button
            type="button"
            className="button button-secondary"
            disabled={page >= totalPages || loading}
            onClick={() => setPage((current) => current + 1)}
          >
            下一页
          </button>
        </div>
      ) : data ? (
        <div className="merchant-pagination"><span>共 {data.total} 名用户</span></div>
      ) : null}
    </section>
  );
}
