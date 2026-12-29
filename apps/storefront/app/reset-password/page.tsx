"use client";

import Link from "next/link";
import { FormEvent, Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { api } from "../lib/api";

function ResetPasswordInner() {
  const params = useSearchParams();
  const token = params.get("token");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const password = String(form.get("password") ?? "");
    const confirm = String(form.get("confirmPassword") ?? "");
    setError(null);
    if (password !== confirm) {
      setError("两次输入的新密码不一致，请重新输入");
      return;
    }
    setSaving(true);
    try {
      await api("/v1/auth/reset-password", {
        method: "POST",
        body: JSON.stringify({ token, password }),
      });
      window.history.replaceState(null, "", "/reset-password");
      setDone(true);
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : "重置失败，链接可能已过期，请重新发送重置邮件",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="page-shell narrow">
      <section className="panel form-panel">
        <p className="eyebrow">ACCOUNT</p>
        <h1>重置密码</h1>
        {done ? (
          <>
            <div className="alert alert-success">
              密码已重置，之前登录的设备已全部退出，请用新密码重新登录。
            </div>
            <p>
              <Link className="button button-primary button-wide" href="/login">
                去登录
              </Link>
            </p>
          </>
        ) : !token ? (
          <>
            <div className="alert alert-error">
              重置链接缺少令牌，请使用邮件里的完整链接打开，或重新发送重置邮件。
            </div>
            <p>
              <Link className="button button-primary button-wide" href="/forgot-password">
                重新发送重置邮件
              </Link>
            </p>
          </>
        ) : (
          <>
            <p className="muted">设置新密码，至少 12 个字符，同时包含字母和数字。</p>
            {error ? <div className="alert alert-error">{error}</div> : null}
            <form onSubmit={submit}>
              <label>
                新密码
                <input name="password" type="password" required minLength={12} autoComplete="new-password" />
              </label>
              <label>
                再次输入新密码
                <input name="confirmPassword" type="password" required minLength={12} autoComplete="new-password" />
              </label>
              <button className="button button-primary button-wide" type="submit" disabled={saving}>
                {saving ? "正在重置…" : "重置密码"}
              </button>
            </form>
            <p className="muted">
              链接过期了？<Link href="/forgot-password">重新发送重置邮件</Link>
            </p>
          </>
        )}
      </section>
    </main>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense
      fallback={
        <main className="page-shell narrow">
          <section className="panel form-panel">
            <p className="eyebrow">ACCOUNT</p>
            <h1>重置密码</h1>
            <div className="alert">正在加载，请稍候…</div>
          </section>
        </main>
      }
    >
      <ResetPasswordInner />
    </Suspense>
  );
}
