import { describe, expect, it } from "vitest";
import {
  decideLoginRiskAction,
  evaluateLoginAnomaly,
  userAgentFamily,
  type LoginEvent,
} from "../src/login-anomaly.js";

const NOW = new Date("2026-12-26T10:00:00Z");
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60_000);
const CHROME = "Mozilla/5.0 Chrome/120.0 Safari/537.36";
const FIREFOX = "Mozilla/5.0 Firefox/121.0";

function event(overrides: Partial<LoginEvent> = {}): LoginEvent {
  return {
    userId: "user-1",
    ipHash: "ip-home",
    userAgent: CHROME,
    success: true,
    at: minutesAgo(60),
    ...overrides,
  };
}

describe("异常登录检测", () => {
  it("常用 IP 与浏览器正常登录为低风险", () => {
    const result = evaluateLoginAnomaly(
      [event({ at: daysAgo(1) }), event({ at: daysAgo(2) })],
      event({ at: NOW }),
    );
    expect(result.level).toBe("low");
    expect(result.reasons).toEqual([]);
  });

  it("首次登录无历史不误报", () => {
    const result = evaluateLoginAnomaly([], event({ at: NOW }));
    expect(result.level).toBe("low");
  });

  it("15 分钟内同用户失败达到阈值判定突发，成功后叠加", () => {
    const failures = Array.from({ length: 5 }, (_, i) =>
      event({ success: false, at: minutesAgo(10 - i) }),
    );
    const failed = evaluateLoginAnomaly(failures, event({ success: false, at: NOW }));
    expect(failed.reasons).toContain("FAILURE_BURST_USER");
    expect(failed.recentUserFailures).toBe(5);

    const succeeded = evaluateLoginAnomaly(
      [...failures, event({ at: daysAgo(1) })],
      event({ at: NOW }),
    );
    expect(succeeded.reasons).toContain("SUCCESS_AFTER_FAILURES");
    expect(succeeded.level).toBe("high");
  });

  it("窗口外失败不计入突发", () => {
    const failures = Array.from({ length: 6 }, (_, i) =>
      event({ success: false, at: minutesAgo(30 + i) }),
    );
    const result = evaluateLoginAnomaly(failures, event({ success: false, at: NOW }));
    expect(result.recentUserFailures).toBe(0);
    expect(result.reasons).not.toContain("FAILURE_BURST_USER");
  });

  it("同 IP 跨用户失败判定 IP 突发（撞库特征）", () => {
    const failures = Array.from({ length: 10 }, (_, i) =>
      event({ userId: `victim-${i}`, ipHash: "ip-attacker", success: false, at: minutesAgo(5) }),
    );
    const result = evaluateLoginAnomaly(
      failures,
      event({ ipHash: "ip-attacker", success: false, at: NOW }),
    );
    expect(result.reasons).toContain("FAILURE_BURST_IP");
    expect(result.recentIpFailures).toBe(10);
  });

  it("新 IP 与新浏览器家族叠加为中高风险", () => {
    const result = evaluateLoginAnomaly(
      [event({ at: daysAgo(1) })],
      event({ ipHash: "ip-new", userAgent: FIREFOX, at: NOW }),
    );
    expect(result.reasons).toEqual(expect.arrayContaining(["NEW_IP", "NEW_USER_AGENT"]));
    expect(result.score).toBe(25);
    expect(result.level).toBe("medium");
  });

  it("浏览器小版本升级不误报新 UA", () => {
    const result = evaluateLoginAnomaly(
      [event({ at: daysAgo(1) })],
      event({ userAgent: "Mozilla/5.0 Chrome/131.0 Safari/537.36", at: NOW }),
    );
    expect(result.reasons).not.toContain("NEW_USER_AGENT");
    expect(userAgentFamily(CHROME)).toBe("Chrome");
    expect(userAgentFamily("curl/8.0")).toBe("script");
  });

  it("休眠账户重新登录被标记", () => {
    const result = evaluateLoginAnomaly(
      [event({ at: daysAgo(120) })],
      event({ at: NOW }),
    );
    expect(result.reasons).toContain("DORMANT_ACCOUNT");
  });

  it("不可能旅行：1 小时内跨洲登录判定高风险", () => {
    const result = evaluateLoginAnomaly(
      [event({ at: minutesAgo(60), latitude: 31.23, longitude: 121.47 })], // 上海
      event({ at: NOW, latitude: 40.71, longitude: -74.0 }), // 纽约
    );
    expect(result.reasons).toContain("IMPOSSIBLE_TRAVEL");
    expect(result.level).toBe("high");
  });

  it("合理旅行速度不误报", () => {
    const result = evaluateLoginAnomaly(
      [event({ at: daysAgo(1), latitude: 31.23, longitude: 121.47 })],
      event({ at: NOW, latitude: 39.9, longitude: 116.4 }), // 上海到北京，间隔 1 天
    );
    expect(result.reasons).not.toContain("IMPOSSIBLE_TRAVEL");
  });

  it("单一新 IP 只记录不挑战，避免动态 IP 误报", () => {
    const result = evaluateLoginAnomaly(
      [event({ at: daysAgo(1) })],
      event({ ipHash: "ip-new", at: NOW }),
    );
    expect(result.reasons).toEqual(["NEW_IP"]);
    expect(result.level).toBe("low");
    expect(decideLoginRiskAction(result, { mfaEnabled: false }).action).toBe(
      "ALLOW_RECORD_ONLY",
    );
  });

  it("Edge 与微信 UA 不被误判为 Chrome", () => {
    const edge =
      "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Edg/120.0";
    const wechat =
      "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/116.0 Mobile Safari/537.36 MicroMessenger/8.0.40";
    expect(userAgentFamily(edge)).toBe("Edg");
    expect(userAgentFamily(wechat)).toBe("MicroMessenger");
    const result = evaluateLoginAnomaly(
      [event({ at: daysAgo(1) })],
      event({ userAgent: edge, at: NOW }),
    );
    expect(result.reasons).toContain("NEW_USER_AGENT");
  });

  it("休眠账户换 IP 与浏览器进入中风险，常用环境休眠仅记录", () => {
    const changed = evaluateLoginAnomaly(
      [event({ at: daysAgo(120) })],
      event({ ipHash: "ip-new", userAgent: FIREFOX, at: NOW }),
    );
    expect(changed.reasons).toEqual(
      expect.arrayContaining(["DORMANT_ACCOUNT", "NEW_IP", "NEW_USER_AGENT"]),
    );
    expect(changed.level).toBe("medium");

    const familiar = evaluateLoginAnomaly([event({ at: daysAgo(120) })], event({ at: NOW }));
    expect(familiar.reasons).toEqual(["DORMANT_ACCOUNT"]);
    expect(familiar.level).toBe("low");
  });

  it("未知 IP 不触发新 IP，也不聚合跨用户失败", () => {
    const failures = Array.from({ length: 12 }, (_, i) =>
      event({ userId: `victim-${i}`, ipHash: "unknown", success: false, at: minutesAgo(5) }),
    );
    const result = evaluateLoginAnomaly(
      [...failures, event({ at: daysAgo(1) })],
      event({ ipHash: "unknown", at: NOW }),
    );
    expect(result.reasons).not.toContain("NEW_IP");
    expect(result.reasons).not.toContain("FAILURE_BURST_IP");
    expect(result.recentIpFailures).toBe(0);
  });

  it("决策表：低记录、中额外验证、高 MFA，永不锁号", () => {
    const low = decideLoginRiskAction({ level: "low" }, { mfaEnabled: false });
    expect(low).toMatchObject({ action: "ALLOW_RECORD_ONLY", verification: null });
    // 已启用 MFA 时低风险仍按常态要求 MFA。
    expect(decideLoginRiskAction({ level: "low" }, { mfaEnabled: true }).verification).toBe("MFA");

    const medium = decideLoginRiskAction({ level: "medium" }, { mfaEnabled: false });
    expect(medium).toMatchObject({
      action: "REQUIRE_EXTRA_VERIFICATION",
      verification: "EMAIL_CODE",
    });
    expect(decideLoginRiskAction({ level: "medium" }, { mfaEnabled: true }).verification).toBe(
      "MFA",
    );

    const high = decideLoginRiskAction({ level: "high" }, { mfaEnabled: true });
    expect(high).toMatchObject({ action: "REQUIRE_MFA", verification: "MFA" });
    const highNoMfa = decideLoginRiskAction({ level: "high" }, { mfaEnabled: false });
    expect(highNoMfa).toMatchObject({
      action: "REQUIRE_MFA",
      verification: "EMAIL_CODE",
      mfaEnrollmentRequired: true,
    });
    for (const decision of [low, medium, high, highNoMfa]) {
      expect(decision.locksAccount).toBe(false);
    }
  });
});
