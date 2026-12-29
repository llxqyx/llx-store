"use client";

import Link from "next/link";
import { FormEvent, useState } from "react";
import { api } from "../lib/api";

export default function ForgotPasswordPage() {
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError(null);
    setSending(true);
    try {
      await api("/v1/auth/forgot-password", {
        method: "POST",
        body: JSON.stringify({ email: form.get("email") }),
      });
      setSent(true);
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "发送失败，请稍后再试");
    } finally {
      setSending(false);
    }
  }

  return (
    <main className="page-shell narrow">
      <section className="panel form-panel">
        <p className="eyebrow">ACCOUNT</p>
        <h1>忘记密码</h1>
        {sent ? (
          <>
            <div className="alert alert-success">
              如果该邮箱已注册，密码重置邮件将发送到该邮箱，请查收并点击邮件里的链接设置新密码。链接 60 分钟内有效，没收到可以看一下垃圾邮件。
            </div>
            <p>
              <Link className="button button-primary button-wide" href="/login">
                返回登录
              </Link>
            </p>
          </>
        ) : (
          <>
            <p className="muted">填写注册时用的邮箱，我们会把重置密码的链接发到该邮箱。</p>
            {error ? <div className="alert alert-error">{error}</div> : null}
            <form onSubmit={submit}>
              <label>
                邮箱
                <input name="email" type="email" required autoComplete="email" placeholder="注册时填写的邮箱" />
              </label>
              <button className="button button-primary button-wide" type="submit" disabled={sending}>
                {sending ? "正在发送…" : "发送重置邮件"}
              </button>
            </form>
            <p className="muted">
              想起密码了？<Link href="/login">登录</Link> · 还没注册？<Link href="/register">注册</Link>
            </p>
          </>
        )}
      </section>
    </main>
  );
}
