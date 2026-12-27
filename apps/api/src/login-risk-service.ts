import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import type { ApiConfig } from "./config.js";
import {
  evaluateLoginAnomaly,
  userAgentFamily,
  type LoginAnomalyResult,
  type LoginEvent,
  type LoginRiskDecision,
} from "./login-anomaly.js";
import { authHash, legacyAuthHash } from "./secret.js";

/**
 * 登录风险评估与审计的共享服务：密码、Passkey、OAuth 三条入口统一走
 * 同一套评估与审计格式，避免强因子入口在审计中“隐形”。
 *
 * - 失败统一写 auth.login_failed（detail.method 区分入口），作为
 *   失败突发的数据源；IP/邮箱只存加盐哈希，未知 IP 记 "unknown"
 *   而非 hash("unknown")，避免把所有未知来源聚合成同一 IP。
 * - 每次成功（或被步进验证拦截）的登录写 auth.login_risk，detail
 *   只含等级/分数/原因码/处置/IP 哈希/UA 家族/入口，不含明文
 *   IP、邮箱、验证码或第三方令牌。
 * - 评估本身失败（数据库异常）时按 medium 处理：要求额外验证而非
 *   直接放行，也绝不锁号。
 */

export type LoginMethod = "PASSWORD" | "PASSKEY" | "OAUTH";

export type LoginRiskOutcome =
  | "allowed"
  | "challenge_issued"
  | "blocked_verification_unavailable";

export interface LoginRequestContext {
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface LoginRiskService {
  hashForAudit(value: string): string;
  recordLoginFailure(
    req: { ip?: string },
    input: {
      email?: string;
      userId?: string;
      reason: string;
      method: LoginMethod;
      provider?: string;
    },
  ): Promise<void>;
  assessLoginRisk(req: LoginRequestContext, userId: string): Promise<LoginAnomalyResult>;
  recordLoginRisk(
    req: LoginRequestContext,
    userId: string,
    risk: LoginAnomalyResult,
    decision: Pick<LoginRiskDecision, "action" | "verification">,
    outcome: LoginRiskOutcome,
    extra?: { method?: LoginMethod; provider?: string; verification?: string },
  ): Promise<void>;
}

export function createLoginRiskService(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): LoginRiskService {
  function hashForAudit(value: string): string {
    return authHash(config.authHashKey, value);
  }

  // 过渡期：拆分前会话/审计中的 IP 哈希由遗留 APP_SECRET 计算，
  // 比对时把与当前 IP 的遗留哈希相同的历史记录视为同一 IP，
  // 避免切换 AUTH_HASH_KEY 后所有用户被误判为新 IP。
  function normalizeHistoricalIpHash(stored: string, currentIpHash: string, reqIp: string | undefined): string {
    if (
      config.legacyAppSecret &&
      reqIp &&
      reqIp !== "unknown" &&
      stored === legacyAuthHash(config.legacyAppSecret, reqIp)
    ) {
      return currentIpHash;
    }
    return stored;
  }

  function ipHashOf(req: { ip?: string }): string {
    return req.ip && req.ip !== "unknown" ? hashForAudit(req.ip) : "unknown";
  }

  async function recordLoginFailure(
    req: { ip?: string },
    input: {
      email?: string;
      userId?: string;
      reason: string;
      method: LoginMethod;
      provider?: string;
    },
  ): Promise<void> {
    try {
      await prisma.platformAuditLog.create({
        data: {
          actorType: "SYSTEM",
          actorId: input.userId ?? null,
          action: "auth.login_failed",
          targetType: "User",
          targetId: input.userId ?? null,
          detail: {
            reason: input.reason,
            method: input.method,
            ...(input.provider ? { provider: input.provider } : {}),
            ipHash: ipHashOf(req),
            ...(input.email ? { emailHash: hashForAudit(input.email) } : {}),
          },
        },
      });
    } catch (error) {
      app.log.warn({ err: error }, "failed to record login failure audit");
    }
  }

  async function assessLoginRisk(
    req: LoginRequestContext,
    userId: string,
  ): Promise<LoginAnomalyResult> {
    try {
      const now = new Date();
      const failureSince = new Date(now.getTime() - 15 * 60 * 1000);
      const ipKnown = Boolean(req.ip && req.ip !== "unknown");
      const ipHash = ipKnown ? hashForAudit(req.ip as string) : "unknown";
      const [sessions, userFailures, ipFailures] = await Promise.all([
        prisma.session.findMany({
          where: { userId },
          orderBy: { createdAt: "desc" },
          // 取最近 200 次成功会话覆盖常用 IP/UA，减少动态 IP 误报；
          // 只选哈希与 UA 家族所需字段，不回读令牌哈希。
          take: 200,
          select: { ipHash: true, userAgent: true, createdAt: true },
        }),
        prisma.platformAuditLog.findMany({
          where: { action: "auth.login_failed", targetId: userId, createdAt: { gte: failureSince } },
          select: { detail: true, createdAt: true },
        }),
        ipKnown
          ? prisma.platformAuditLog.findMany({
              where: {
                action: "auth.login_failed",
                createdAt: { gte: failureSince },
                detail: { path: ["ipHash"], equals: ipHash },
              },
              select: { targetId: true, detail: true, createdAt: true },
            })
          : Promise.resolve([]),
      ]);
      const history: LoginEvent[] = [
        ...sessions.map((session) => ({
          userId,
          ipHash: normalizeHistoricalIpHash(session.ipHash ?? "unknown", ipHash, req.ip),
          userAgent: session.userAgent,
          success: true,
          at: session.createdAt,
        })),
        ...userFailures.map((failure) => ({
          userId,
          ipHash: normalizeHistoricalIpHash(
            failure.detail && typeof failure.detail === "object" && "ipHash" in failure.detail
              ? String((failure.detail as { ipHash: unknown }).ipHash)
              : "unknown",
            ipHash,
            req.ip,
          ),
          success: false,
          at: failure.createdAt,
        })),
        ...ipFailures
          .filter((failure) => failure.targetId !== userId)
          .map((failure) => ({
            userId: failure.targetId ?? "unknown",
            ipHash,
            success: false,
            at: failure.createdAt,
          })),
      ];
      const userAgent = req.headers["user-agent"];
      return evaluateLoginAnomaly(history, {
        userId,
        ipHash,
        userAgent: typeof userAgent === "string" ? userAgent : null,
        success: true,
        at: now,
      });
    } catch (error) {
      app.log.warn({ err: error }, "login risk assessment failed; requiring extra verification");
      return {
        level: "medium",
        score: 20,
        reasons: [],
        recentUserFailures: 0,
        recentIpFailures: 0,
      };
    }
  }

  async function recordLoginRisk(
    req: LoginRequestContext,
    userId: string,
    risk: LoginAnomalyResult,
    decision: Pick<LoginRiskDecision, "action" | "verification">,
    outcome: LoginRiskOutcome,
    extra: { method?: LoginMethod; provider?: string; verification?: string } = {},
  ): Promise<void> {
    const userAgent = req.headers["user-agent"];
    const detail = {
      level: risk.level,
      score: risk.score,
      reasons: risk.reasons,
      action: decision.action,
      verification: extra.verification ?? decision.verification,
      outcome,
      method: extra.method ?? "PASSWORD",
      ...(extra.provider ? { provider: extra.provider } : {}),
      ipHash: ipHashOf(req),
      userAgentFamily: userAgentFamily(typeof userAgent === "string" ? userAgent : null),
    };
    if (risk.level !== "low") {
      app.log.warn({ userId, ...detail }, "anomalous login risk decision");
    }
    try {
      await prisma.platformAuditLog.create({
        data: {
          actorType: "SYSTEM",
          actorId: userId,
          action: "auth.login_risk",
          targetType: "User",
          targetId: userId,
          detail,
        },
      });
    } catch (error) {
      app.log.warn({ err: error }, "failed to record login risk audit");
    }
  }

  return { hashForAudit, recordLoginFailure, assessLoginRisk, recordLoginRisk };
}
