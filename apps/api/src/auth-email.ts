export type AuthEmailPurpose = "EMAIL_VERIFICATION" | "PASSWORD_RESET" | "LOGIN_CHALLENGE";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** 认证邮件文案：邮箱验证给可点击链接（令牌只出现在链接里），不再让用户抄令牌。 */
export function buildAuthEmail(
  publicStorefrontUrl: string,
  purpose: AuthEmailPurpose,
  token: string,
): { subject: string; text: string; html?: string } {
  if (purpose === "EMAIL_VERIFICATION") {
    const base = publicStorefrontUrl.replace(/\/$/, "");
    const url = `${base}/verify-email?token=${encodeURIComponent(token)}`;
    return {
      subject: "验证你的 LLX Store 邮箱",
      text: [
        "你好，",
        "",
        "点击下面的链接完成邮箱验证，验证成功后即可登录：",
        url,
        "",
        "链接 24 小时内有效，只能使用一次。",
        "如果按钮无法打开，请复制上面的完整链接到浏览器打开。",
        "如非本人注册，请忽略这封邮件。",
      ].join("\n"),
      html: [
        `<p>你好，</p>`,
        `<p>点击下面的按钮完成邮箱验证，验证成功后即可登录：</p>`,
        `<p><a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 28px;background:#b91c1c;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">验证邮箱</a></p>`,
        `<p>如果按钮无法打开，请复制下面的完整链接到浏览器打开：<br><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`,
        `<p>链接 24 小时内有效，只能使用一次。如非本人注册，请忽略这封邮件。</p>`,
      ].join("\n"),
    };
  }
  if (purpose === "LOGIN_CHALLENGE") {
    return {
      subject: "LLX Store 登录验证码",
      text: `你的登录验证码：${token}，10 分钟内有效。如非本人操作，请尽快修改密码并启用两步验证。`,
    };
  }
  const base = publicStorefrontUrl.replace(/\/$/, "");
  const url = `${base}/reset-password?token=${encodeURIComponent(token)}`;
  return {
    subject: "重置你的 LLX Store 密码",
    text: [
      "你好，",
      "",
      "点击下面的链接设置新密码：",
      url,
      "",
      "链接 60 分钟内有效，只能使用一次。重置成功后，之前登录的设备会全部退出，需要用新密码重新登录。",
      "如果按钮无法打开，请复制上面的完整链接到浏览器打开。",
      "如非本人操作，请忽略这封邮件，你的密码不会被修改。",
    ].join("\n"),
    html: [
      `<p>你好，</p>`,
      `<p>点击下面的按钮设置新密码：</p>`,
      `<p><a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 28px;background:#b91c1c;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">重置密码</a></p>`,
      `<p>如果按钮无法打开，请复制下面的完整链接到浏览器打开：<br><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`,
      `<p>链接 60 分钟内有效，只能使用一次。重置成功后，之前登录的设备会全部退出，需要用新密码重新登录。如非本人操作，请忽略这封邮件，你的密码不会被修改。</p>`,
    ].join("\n"),
  };
}
