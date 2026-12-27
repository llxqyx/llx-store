#!/usr/bin/env node
// SMTP 本地模拟测试：启动回环模拟 SMTP 服务器，用 nodemailer
// （与 API 相同的发送库）完成 AUTH + 发信并断言捕获内容。
//
// 只证明 SMTP 协议交互与配置形状正确，不证明真实服务商送达、
// SPF/DKIM/DMARC 或退信处理。真实联调需要服务商账号与发件域名，
// 见 docs/未完成事项清单.md 第 4 项。
//
// 用法（先 npm ci）：node scripts/smtp-local-test.mjs
import assert from "node:assert/strict";
import nodemailer from "nodemailer";
import { createMockSmtpServer } from "./lib/mock-smtp.mjs";

const USER = "mock-user@llx-store.local";
const PASSWORD = "mock-password-for-local-test-only";

const mock = await createMockSmtpServer({ user: USER, password: PASSWORD });
try {
  const transporter = nodemailer.createTransport({
    host: "127.0.0.1",
    port: mock.port,
    secure: false,
    auth: { user: USER, pass: PASSWORD },
  });
  const result = await transporter.sendMail({
    from: "林惜集团 <no-reply@llx-store.local>",
    to: "customer@llx-store.local",
    subject: "【林惜集团】订单支付成功：LLX-LOCAL-TEST",
    text: "本地模拟 SMTP 测试邮件，不会真实送达。",
  });
  assert.ok(result.messageId, "应返回 messageId");
  assert.equal(mock.messages.length, 1, "模拟服务器应捕获 1 封邮件");
  const [message] = mock.messages;
  assert.equal(message.authenticatedUser, USER);
  assert.match(message.mailFrom, /no-reply@llx-store\.local/);
  assert.match(message.rcptTo.join(","), /customer@llx-store\.local/);
  // 中文主题会被 MIME 编码，解码 =?UTF-8?B?...?= 后再断言。
  const decoded = message.data
    .replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_, b64) =>
      Buffer.from(b64, "base64").toString("utf8"),
    )
    .replace(/\n[ \t]+/g, ""); // 还原折行头
  assert.match(decoded, /订单支付成功/);
  assert.match(decoded, /LLX-LOCAL-TEST/);

  // 错误口令必须被拒绝，证明 AUTH 校验真实执行。
  const badTransporter = nodemailer.createTransport({
    host: "127.0.0.1",
    port: mock.port,
    secure: false,
    auth: { user: USER, pass: "wrong-password" },
  });
  await assert.rejects(
    badTransporter.sendMail({
      from: "no-reply@llx-store.local",
      to: "customer@llx-store.local",
      subject: "should fail",
      text: "should fail",
    }),
    /535|Authentication/i,
  );
  assert.equal(mock.messages.length, 1, "认证失败不得产生新邮件");

  console.log(
    `SMTP 本地模拟测试通过：127.0.0.1:${mock.port}，捕获 ${mock.messages.length} 封，错误口令被拒绝。`,
  );
  console.log("注意：这不证明真实 SMTP 送达；真实联调仍待服务商账号与 SPF/DKIM/DMARC。");
} finally {
  await mock.close();
}
