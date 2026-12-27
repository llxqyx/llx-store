"use client";

import Link from "next/link";
import { FormEvent, Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { api } from "../lib/api";

type State = "loading" | "success" | "error";

function VerifyEmailInner() {
  const params = useSearchParams();
  const token = params.get("token");
  const [state, setState] = useState<State>("loading");
  const [message, setMessage] = useState<string>("正在验证邮箱，请稍候…");
  const [resendMessage, setResendMessage] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (!token) {
      setState("error");
      setMessage("验证链接缺少令牌，请使用邮件里的完整链接打开，或在下方重新发送验证邮件。");
      return;
    }
    api<{ ok: boolean; message: string }>("/v1/auth/verify-email", {
      method: "POST",
      body: JSON.stringify({ token }),
    })
      .then(() => {
        setState("success");
        setMessage("邮箱验证成功，现在可以登录了。");
        // 从地址栏移除令牌，避免被复制分享或留在历史记录里。
        window.history.replaceState(null, "", "/verify-email");
      })
      .catch((error: unknown) => {
        setState("error");
        setMessage(
          error instanceof Error
            ? `${error.message}。链接可能已过期或已被使用，请在下方重新发送验证邮件。`
            : "邮箱验证失败，请在下方重新发送验证邮件。",
        );
      });
  }, [token]);

  async function resend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setResendMessage(null);
    try {
      const result = await api<{ message: string }>("/v1/auth/resend-verification", {
        method: "POST",
        body: JSON.stringify({ email: form.get("email") }),
      });
      setResendMessage(`${result.message}，请查收并点击邮件里的验证链接。`);
    } catch (error) {
      setResendMessage(error instanceof Error ? error.message : "重新发送失败，请稍后再试。");
    }
  }

  return (
    <main className="page-shell narrow">
      <section className="panel form-panel">
        <p className="eyebrow">ACCOUNT</p>
        <h1>邮箱验证</h1>
        {state === "success" ? (
          <>
            <div className="alert alert-success">{message}</div>
            <p>
              <Link className="button button-primary button-wide" href="/login">
                去登录
              </Link>
            </p>
          </>
        ) : state === "loading" ? (
          <div className="alert">{message}</div>
        ) : (
          <>
            <div className="alert alert-error">{message}</div>
            <form onSubmit={resend}>
              <label>
                邮箱
                <input name="email" type="email" required autoComplete="email" placeholder="注册时填写的邮箱" />
              </label>
              <button className="button button-primary button-wide" type="submit">
                重新发送验证邮件
              </button>
            </form>
            {resendMessage ? <div className="alert alert-success">{resendMessage}</div> : null}
            <p className="muted">
              已验证？<Link href="/login">登录</Link> · 还没注册？<Link href="/register">注册</Link>
            </p>
          </>
        )}
      </section>
    </main>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense
      fallback={
        <main className="page-shell narrow">
          <section className="panel form-panel">
            <p className="eyebrow">ACCOUNT</p>
            <h1>邮箱验证</h1>
            <div className="alert">正在验证邮箱，请稍候…</div>
          </section>
        </main>
      }
    >
      <VerifyEmailInner />
    </Suspense>
  );
}
