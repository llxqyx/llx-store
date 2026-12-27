/**
 * 异常登录检测与步进验证策略（纯逻辑，不访问数据库、不发送告警）。
 *
 * 输入是历史登录事件与一次候选登录，输出风险等级、分数与原因码；
 * decideLoginRiskAction 把等级映射为处置：
 *   low    -> 仅记录审计，不额外挑战（已启用 MFA 的账户仍按常态要求 MFA）；
 *   medium -> 要求额外验证（MFA 已启用用 MFA，否则邮箱一次性验证码）；
 *   high   -> 要求 MFA（未启用 MFA 时以邮箱验证码兜底并提示启用 MFA）。
 * 任何等级都不自动锁定账户：重复失败只会提高挑战等级并受接口限流约束，
 * 账户状态（User.status）永不因本策略被修改，合法用户完成验证即可登录。
 *
 * 调用方负责提供事件来源：当前登录路由以 Session（成功）与
 * PlatformAuditLog 的 auth.login_failed（失败）作为事件来源，见 routes/auth.ts。
 * IP 只以哈希形式参与比较（ipHash），本模块不接触明文 IP，
 * 也不做 IP 地理定位；不可能旅行仅在调用方提供经纬度时计算，
 * 当前路由未提供经纬度，该规则在生产路径上不会触发。
 */
export interface LoginEvent {
  userId: string;
  /** 与 Session.ipHash 相同的哈希值；未知时传 "unknown"。 */
  ipHash: string;
  userAgent?: string | null;
  success: boolean;
  at: Date | string;
  latitude?: number;
  longitude?: number;
}

export type LoginRiskLevel = "low" | "medium" | "high";

export type LoginAnomalyReason =
  | "FAILURE_BURST_USER"
  | "FAILURE_BURST_IP"
  | "SUCCESS_AFTER_FAILURES"
  | "NEW_IP"
  | "NEW_USER_AGENT"
  | "IMPOSSIBLE_TRAVEL"
  | "DORMANT_ACCOUNT";

export interface LoginAnomalyResult {
  level: LoginRiskLevel;
  /** 0-100，规则分数累加后封顶。 */
  score: number;
  reasons: LoginAnomalyReason[];
  /** 候选登录前窗口内的同用户失败次数。 */
  recentUserFailures: number;
  /** 候选登录前窗口内的同 IP 失败次数（跨用户）。 */
  recentIpFailures: number;
}

export interface LoginAnomalyOptions {
  /** 失败突发统计窗口，默认 15 分钟。 */
  failureWindowMs?: number;
  /** 同用户失败达到此次数判定突发，默认 5。 */
  userFailureThreshold?: number;
  /** 同 IP 跨用户失败达到此次数判定突发，默认 10。 */
  ipFailureThreshold?: number;
  /** 新 IP/UA 的历史回望期，默认 30 天。 */
  historyWindowMs?: number;
  /** 上次成功登录超过此间隔判定休眠账户，默认 90 天。 */
  dormantMs?: number;
  /** 不可能旅行速度阈值 km/h，默认 900。 */
  maxTravelSpeedKmh?: number;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function toTime(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/**
 * 粗粒度 UA 家族：只取产品名，忽略版本号，避免浏览器升级误报。
 * 必须按特异性排序而非出现位置：Edge/微信/QQ 浏览器 UA 中 Chrome/ 出现得
 * 更靠前，按位置匹配会把它们误判为 Chrome，导致新设备漏报。
 */
const UA_FAMILIES = [
  "MicroMessenger",
  "QQBrowser",
  "Edg",
  "OPR",
  "Firefox",
  "Chrome",
  "Safari",
] as const;

export function userAgentFamily(userAgent?: string | null): string {
  if (!userAgent) return "unknown";
  for (const family of UA_FAMILIES) {
    if (userAgent.includes(`${family}/`)) return family;
  }
  if (/curl|wget|python|node/i.test(userAgent)) return "script";
  return "other";
}

function haversineKm(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function evaluateLoginAnomaly(
  history: LoginEvent[],
  candidate: LoginEvent,
  options: LoginAnomalyOptions = {},
): LoginAnomalyResult {
  const failureWindowMs = options.failureWindowMs ?? 15 * MINUTE;
  const userFailureThreshold = options.userFailureThreshold ?? 5;
  const ipFailureThreshold = options.ipFailureThreshold ?? 10;
  const historyWindowMs = options.historyWindowMs ?? 30 * DAY;
  const dormantMs = options.dormantMs ?? 90 * DAY;
  const maxTravelSpeedKmh = options.maxTravelSpeedKmh ?? 900;

  const candidateAt = toTime(candidate.at);
  const past = history
    .map((event) => ({ event, at: toTime(event.at) }))
    .filter(({ at }) => Number.isFinite(at) && at <= candidateAt)
    .sort((a, b) => a.at - b.at);

  const recentFailures = past.filter(
    ({ event, at }) => !event.success && candidateAt - at <= failureWindowMs,
  );
  const recentUserFailures = recentFailures.filter(
    ({ event }) => event.userId === candidate.userId,
  ).length;
  const recentIpFailures =
    candidate.ipHash === "unknown"
      ? 0
      : recentFailures.filter(({ event }) => event.ipHash === candidate.ipHash).length;

  const reasons: LoginAnomalyReason[] = [];
  let score = 0;
  const add = (reason: LoginAnomalyReason, points: number) => {
    reasons.push(reason);
    score += points;
  };

  if (recentUserFailures >= userFailureThreshold) add("FAILURE_BURST_USER", 40);
  if (recentIpFailures >= ipFailureThreshold) add("FAILURE_BURST_IP", 30);
  if (candidate.success && recentUserFailures >= userFailureThreshold) {
    add("SUCCESS_AFTER_FAILURES", 20);
  }

  const userSuccesses = past.filter(
    ({ event }) => event.userId === candidate.userId && event.success,
  );
  if (candidate.success && userSuccesses.length > 0) {
    const recentSuccesses = userSuccesses.filter(
      ({ at }) => candidateAt - at <= historyWindowMs,
    );
    // 近期无成功记录时退回与最近一次成功比较：休眠账户换 IP/浏览器
    // 仍应被识别，而不是只剩休眠一项弱信号。
    const comparisonSuccesses =
      recentSuccesses.length > 0
        ? recentSuccesses
        : [userSuccesses[userSuccesses.length - 1]];
    // 单一弱信号不触发挑战（动态 IP、换浏览器都很常见）：
    // NEW_IP 15 分单独为 low 仅记录，与新 UA/休眠叠加才进入 medium。
    if (
      candidate.ipHash !== "unknown" &&
      !comparisonSuccesses.some(({ event }) => event.ipHash === candidate.ipHash)
    ) {
      add("NEW_IP", 15);
    }
    const candidateFamily = userAgentFamily(candidate.userAgent);
    if (
      candidateFamily !== "unknown" &&
      !comparisonSuccesses.some(
        ({ event }) => userAgentFamily(event.userAgent) === candidateFamily,
      )
    ) {
      add("NEW_USER_AGENT", 10);
    }
    const lastSuccess = userSuccesses[userSuccesses.length - 1];
    if (candidateAt - lastSuccess.at > dormantMs) {
      add("DORMANT_ACCOUNT", 15);
    }
    if (
      candidate.latitude !== undefined &&
      candidate.longitude !== undefined &&
      lastSuccess.event.latitude !== undefined &&
      lastSuccess.event.longitude !== undefined &&
      candidateAt > lastSuccess.at
    ) {
      const distanceKm = haversineKm(
        { latitude: lastSuccess.event.latitude, longitude: lastSuccess.event.longitude },
        { latitude: candidate.latitude, longitude: candidate.longitude },
      );
      const hours = (candidateAt - lastSuccess.at) / (60 * MINUTE);
      if (distanceKm / hours > maxTravelSpeedKmh) {
        add("IMPOSSIBLE_TRAVEL", 50);
      }
    }
  }

  score = Math.min(100, score);
  const level: LoginRiskLevel = score >= 50 ? "high" : score >= 20 ? "medium" : "low";
  return { level, score, reasons, recentUserFailures, recentIpFailures };
}

/** 步进验证处置。刻意不存在 LOCK：本策略永不自动锁定账户。 */
export type LoginRiskAction =
  | "ALLOW_RECORD_ONLY"
  | "REQUIRE_EXTRA_VERIFICATION"
  | "REQUIRE_MFA";

export interface LoginRiskDecision {
  action: LoginRiskAction;
  level: LoginRiskLevel;
  /** 本次登录必须完成的验证方式；null 表示无需额外验证。 */
  verification: "MFA" | "EMAIL_CODE" | null;
  /**
   * 高风险但账户未启用 MFA 时为 true：本次以邮箱验证码兜底放行后，
   * 应提示（管理员则按现有强制策略要求）尽快启用 MFA。
   */
  mfaEnrollmentRequired: boolean;
  /** 恒为 false，显式声明不自动锁号，便于调用方与测试断言。 */
  locksAccount: false;
}

export function decideLoginRiskAction(
  result: Pick<LoginAnomalyResult, "level">,
  account: { mfaEnabled: boolean },
): LoginRiskDecision {
  if (result.level === "high") {
    return {
      action: "REQUIRE_MFA",
      level: result.level,
      verification: account.mfaEnabled ? "MFA" : "EMAIL_CODE",
      mfaEnrollmentRequired: !account.mfaEnabled,
      locksAccount: false,
    };
  }
  if (result.level === "medium") {
    return {
      action: "REQUIRE_EXTRA_VERIFICATION",
      level: result.level,
      verification: account.mfaEnabled ? "MFA" : "EMAIL_CODE",
      mfaEnrollmentRequired: false,
      locksAccount: false,
    };
  }
  return {
    action: "ALLOW_RECORD_ONLY",
    level: result.level,
    // 已启用 MFA 的账户在任何等级都按常态完成 MFA，不因 low 而跳过。
    verification: account.mfaEnabled ? "MFA" : null,
    mfaEnrollmentRequired: false,
    locksAccount: false,
  };
}
