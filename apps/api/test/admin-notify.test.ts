import { describe, expect, it, vi } from "vitest";
import {
  adminNotifyEventsOf,
  adminNotifyPayload,
  assertAdminWebhookUrl,
  sendAdminWebhook,
} from "../src/admin-notify.js";

describe("管理员通知渠道", () => {
  it("企业微信/钉钉与飞书 payload 结构正确", () => {
    expect(adminNotifyPayload("WECOM", "标题", "正文")).toEqual({
      msgtype: "text",
      text: { content: "标题\n正文" },
    });
    expect(adminNotifyPayload("FEISHU", "标题", "正文")).toEqual({
      msg_type: "text",
      content: { text: "标题\n正文" },
    });
  });

  it("Webhook 只允许官方域名", () => {
    expect(() =>
      assertAdminWebhookUrl("notify-wecom", "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x"),
    ).not.toThrow();
    expect(() => assertAdminWebhookUrl("notify-wecom", "https://evil.example.com/hook")).toThrow();
    expect(() => assertAdminWebhookUrl("notify-feishu", "http://open.feishu.cn/open-apis/bot/v2/hook/x")).toThrow();
  });

  it("发送成功与失败判定", async () => {
    const okFetch = vi.fn(async () => new Response(JSON.stringify({ errcode: 0 }), { status: 200 }));
    await expect(
      sendAdminWebhook({
        code: "notify-dingtalk",
        webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=x",
        title: "t",
        body: "b",
        fetchFn: okFetch as never,
      }),
    ).resolves.toEqual({ ok: true });
    const badFetch = vi.fn(async () =>
      new Response(JSON.stringify({ code: 19001, msg: "param invalid" }), { status: 200 }),
    );
    await expect(
      sendAdminWebhook({
        code: "notify-feishu",
        webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/x",
        title: "t",
        body: "b",
        fetchFn: badFetch as never,
      }),
    ).rejects.toThrow("param invalid");
  });

  it("事件自设解析", () => {
    expect(adminNotifyEventsOf({ events: "order.paid,payment.qr_proof_submitted" })).toEqual([
      "order.paid",
      "payment.qr_proof_submitted",
    ]);
    expect(adminNotifyEventsOf(null)).toContain("order.created");
  });
});
