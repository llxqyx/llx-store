"use client";

import { useEffect, useState } from "react";
import { api, friendlyErrorMessage } from "../lib/api";

interface AuthProvider {
  code: string;
  name: string;
  type: string;
  enabled: boolean;
  configured: boolean;
}

/**
 * 第三方登录入口（LLX ID / Google）：仅当后台插件已启用且配置
 * 完整时显示。点击后向同源接口取授权地址并整页跳转，回调由
 * API 处理后跳回 /account 或 /login?error=...。
 */
export default function OAuthLogin() {
  const [providers, setProviders] = useState<AuthProvider[]>([]);
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<{ items: AuthProvider[] }>("/v1/auth/providers")
      .then((result) => {
        if (cancelled) return;
        setProviders(
          (result.items ?? []).filter(
            (item) => item.enabled && item.configured && (item.type === "LLX_ID" || item.type === "GOOGLE_OIDC"),
          ),
        );
      })
      .catch(() => {
        // 登录方式列表拉取失败不阻断邮箱登录，静默隐藏入口。
        if (!cancelled) setProviders([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function start(provider: AuthProvider) {
    setError(null);
    setStarting(provider.code);
    try {
      const result = await api<{ authorizationUrl: string }>(
        `/v1/auth/providers/${encodeURIComponent(provider.code)}/start`,
      );
      if (!result.authorizationUrl) throw new Error("登录服务未返回授权地址，请稍后重试");
      window.location.href = result.authorizationUrl;
    } catch (startError) {
      setStarting(null);
      setError(friendlyErrorMessage(startError, "第三方登录暂时不可用，请使用邮箱登录"));
    }
  }

  if (providers.length === 0) return null;

  return (
    <div className="oauth-login">
      <div className="oauth-divider" aria-hidden="true">
        <span>或</span>
      </div>
      {error ? <div className="alert alert-error">{error}</div> : null}
      {providers.map((provider) => (
        <button
          key={provider.code}
          className="button button-secondary button-wide oauth-button"
          type="button"
          disabled={starting !== null}
          onClick={() => void start(provider)}
        >
          {starting === provider.code
            ? "正在跳转…"
            : provider.type === "LLX_ID"
              ? "使用 LLX ID 登录"
              : `使用 ${provider.name.replace(/登录$/, "")} 登录`}
        </button>
      ))}
    </div>
  );
}
