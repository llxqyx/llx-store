"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useEffect, useState } from "react";
import OAuthLogin from "../components/oauth-login";
import { api } from "../lib/api";
import { loginWithPasskey } from "../lib/passkey";

export default function LoginPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);

  // 第三方登录回调失败时 API 跳回 /login?error=中文提示，这里展示
  // 并清掉地址栏参数，避免刷新后重复提示。
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const callbackError = params.get("error");
    if (callbackError) {
      setError(callbackError.slice(0, 200));
      params.delete("error");
      const query = params.toString();
      window.history.replaceState(null, "", query ? `/login?${query}` : "/login");
    }
  }, []);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError(null);
    try {
      await api("/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: form.get("email"), password: form.get("password"), mfaCode: form.get("mfaCode") || undefined, emailCode: form.get("emailCode") || undefined }),
      });
      router.push("/account");
      router.refresh();
    } catch (loginError) {
      setError(loginError instanceof Error ? loginError.message : "登录失败");
    }
  }

  async function passkeyLogin() {
    setError(null);
    try {
      const email = document.querySelector<HTMLInputElement>('input[name="email"]')?.value;
      await loginWithPasskey(email || undefined);
      router.push("/account");
      router.refresh();
    } catch (loginError) {
      setError(loginError instanceof Error ? loginError.message : "Passkey 登录失败");
    }
  }

  return (
    <main className="page-shell narrow">
      <section className="panel form-panel">
        <p className="eyebrow">ACCOUNT</p>
        <h1>登录</h1>
        {error ? <div className="alert alert-error">{error}</div> : null}
        <form onSubmit={login}>
          <label>邮箱<input name="email" type="email" required autoComplete="email" /></label>
          <label>密码<input name="password" type="password" required autoComplete="current-password" /></label>
          <label>两步验证代码（启用 MFA 时填写）<input name="mfaCode" inputMode="numeric" autoComplete="one-time-code" /></label>
          <label>邮箱验证码（收到登录验证邮件时填写）<input name="emailCode" inputMode="numeric" autoComplete="one-time-code" maxLength={6} /></label>
          <button className="button button-primary button-wide" type="submit">登录</button>
        </form>
        <button className="button button-secondary button-wide" type="button" onClick={() => void passkeyLogin()}>
          使用 Passkey 登录
        </button>
        <OAuthLogin />
        <p className="muted"><Link href="/forgot-password">忘记密码？</Link> · 还没有账号？<Link href="/register">注册</Link></p>
      </section>
    </main>
  );
}
