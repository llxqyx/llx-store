"use client";

import Link from "next/link";
import { FormEvent, useState } from "react";
import OAuthLogin from "../components/oauth-login";
import { api } from "../lib/api";

export default function RegisterPage() {
  const [message, setMessage] = useState<string | null>(null);
  const [devToken, setDevToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError(null);
    setMessage(null);
    try {
      const result = await api<{ message: string; devToken?: string }>("/v1/auth/register", {
        method: "POST",
        body: JSON.stringify({
          email: form.get("email"),
          password: form.get("password"),
          displayName: form.get("displayName") || undefined,
        }),
      });
      setMessage(result.message);
      setDevToken(result.devToken ?? null);
    } catch (registerError) {
      setError(registerError instanceof Error ? registerError.message : "注册失败");
    }
  }

  async function verify() {
    if (!devToken) return;
    try {
      await api("/v1/auth/verify-email", {
        method: "POST",
        body: JSON.stringify({ token: devToken }),
      });
      setMessage("邮箱验证成功，现在可以登录。");
      setDevToken(null);
    } catch (verifyError) {
      setError(verifyError instanceof Error ? verifyError.message : "邮箱验证失败");
    }
  }

  return (
    <main className="page-shell narrow">
      <section className="panel form-panel">
        <p className="eyebrow">ACCOUNT</p>
        <h1>注册全局账号</h1>
        <p className="muted">同一账号可用于不同店铺，每个店铺会保留独立客户档案。</p>
        {error ? <div className="alert alert-error">{error}</div> : null}
        {message ? (
          <div className="alert alert-success">
            {message}。请打开邮箱，点击邮件里的「验证邮箱」按钮完成注册，然后再登录。
          </div>
        ) : null}
        {devToken ? (
          <div className="alert">
            验证信息已发送。
            <button className="button button-secondary" onClick={() => void verify()}>立即验证邮箱</button>
          </div>
        ) : null}
        <form onSubmit={register}>
          <label>昵称<input name="displayName" autoComplete="name" /></label>
          <label>邮箱<input name="email" type="email" required autoComplete="email" /></label>
          <label>密码<input name="password" type="password" required minLength={12} autoComplete="new-password" /></label>
          <p className="muted">至少 12 位，并同时包含字母和数字。</p>
          <p className="muted">注册即表示你已阅读并同意<Link href="/agreement" target="_blank">《用户协议》</Link><Link href="/terms" target="_blank">《服务条款》</Link>与<Link href="/privacy" target="_blank">《隐私政策》</Link>。</p>
          <button className="button button-primary button-wide" type="submit">注册</button>
        </form>
        <OAuthLogin />
        <p className="muted">已有账号？<Link href="/login">登录</Link></p>
      </section>
    </main>
  );
}
