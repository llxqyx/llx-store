import { describe, expect, it } from "vitest";
import { effectiveMembershipStatus, membershipExpiry } from "../src/membership-service.js";
import { buildOidcAuthorizationUrl, createPkcePair, stApiNotConfigured } from "../src/plugin-service.js";

describe("会员与插件基础", () => {
  it("会员到期时间按天数和数量延长", () => {
    const start = new Date("2026-12-24T00:00:00.000Z");
    expect(membershipExpiry(start, 30).toISOString()).toBe("2027-01-23T00:00:00.000Z");
    expect(membershipExpiry(start, 30, 2).toISOString()).toBe("2027-02-22T00:00:00.000Z");
  });

  it("已过期会员返回有效状态 EXPIRED", () => {
    expect(
      effectiveMembershipStatus({ status: "ACTIVE", expiresAt: new Date("2020-01-01") }),
    ).toBe("EXPIRED");
    expect(
      effectiveMembershipStatus({ status: "REVOKED", expiresAt: new Date("2099-01-01") }),
    ).toBe("REVOKED");
  });

  it("OIDC 授权地址包含 PKCE 和 state", () => {
    const pkce = createPkcePair();
    const url = new URL(
      buildOidcAuthorizationUrl({
        authorizationEndpoint: "https://accounts.example.com/authorize",
        clientId: "client-1",
        redirectUri: "https://store.example.com/callback",
        state: "state-1",
        codeChallenge: pkce.challenge,
      }),
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(pkce.verifier.length).toBeGreaterThan(40);
  });

  it("S+T API 未取得官方资料时明确拒绝", () => {
    expect(() => stApiNotConfigured()).toThrow("S+T API 尚未配置");
  });
});
