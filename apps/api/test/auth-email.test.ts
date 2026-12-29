import { describe, expect, it } from "vitest";
import { buildAuthEmail } from "../src/auth-email.js";

describe("认证邮件文案", () => {
  it("邮箱验证邮件给可点击链接而不是裸令牌", () => {
    const mail = buildAuthEmail("https://shop.example.com/", "EMAIL_VERIFICATION", "tok en+/=");
    const url = "https://shop.example.com/verify-email?token=tok%20en%2B%2F%3D";
    expect(mail.subject).toContain("验证");
    expect(mail.text).toContain(url);
    expect(mail.text).not.toContain("令牌：");
    expect(mail.html).toContain(`href="${url}"`);
    expect(mail.html).toContain("验证邮箱");
  });

  it("密码重置邮件给可点击链接而不是裸令牌", () => {
    const mail = buildAuthEmail("https://shop.example.com/", "PASSWORD_RESET", "tok en+/=");
    const url = "https://shop.example.com/reset-password?token=tok%20en%2B%2F%3D";
    expect(mail.subject).toContain("重置");
    expect(mail.text).toContain(url);
    expect(mail.text).toContain("60 分钟");
    expect(mail.text).not.toContain("令牌：");
    expect(mail.html).toContain(`href="${url}"`);
    expect(mail.html).toContain("重置密码");
  });

  it("登录验证码邮件保持 6 位码文案", () => {
    const mail = buildAuthEmail("https://shop.example.com", "LOGIN_CHALLENGE", "123456");
    expect(mail.text).toContain("123456");
    expect(mail.html).toBeUndefined();
  });
});
