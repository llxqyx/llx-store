import { describe, expect, it } from "vitest";
import {
  catalogCodesForPluginCode,
  ensureInstalledPluginConfigs,
  pluginConfigTarget,
  resolvePluginPackageTarget,
  mergePluginConfig,
  missingPluginConfig,
} from "../src/plugin-catalog.js";

describe("插件市场目录与配置记录映射", () => {
  it("目录代码映射到真实配置记录代码", () => {
    expect(pluginConfigTarget("mail-smtp").code).toBe("smtp");
    expect(pluginConfigTarget("login-google")).toMatchObject({ code: "google", type: "GOOGLE_OIDC" });
    expect(pluginConfigTarget("login-qq")).toMatchObject({ code: "qq", type: "QQ_LOGIN" });
    expect(pluginConfigTarget("login-llx-id")).toMatchObject({ code: "llx-id", type: "LLX_ID" });
    expect(pluginConfigTarget("notify-wecom").code).toBe("notify-wecom");
    expect(catalogCodesForPluginCode("smtp")).toEqual(["mail-smtp"]);
    expect(catalogCodesForPluginCode("google")).toEqual(["login-google"]);
  });

  it("已安装插件补齐可填写保存的配置记录且不覆盖已有配置", async () => {
    const upserts: any[] = [];
    const tx = {
      plugin: {
        upsert: async (args: any) => {
          upserts.push(args);
          return args.create;
        },
      },
    };
    await ensureInstalledPluginConfigs(tx, "tenant-1", [
      { pluginCode: "mail-smtp" },
      { pluginCode: "login-google" },
      { pluginCode: "payment-epay" },
      { pluginCode: "auto-delivery" },
      { pluginCode: "mail-smtp" },
    ]);
    expect(upserts.map((item) => item.create.code)).toEqual([
      "smtp",
      "google",
      "payment-epay",
      "auto-delivery",
    ]);
    for (const item of upserts) {
      expect(item.where.tenantId_code.tenantId).toBe("tenant-1");
      expect(item.update).toEqual({});
      expect(item.create.enabled).toBe(false);
    }
  });

  it("下载包代码映射对应插件且合并配置不冲空值", () => {
    expect(resolvePluginPackageTarget("telegram-shop")?.target.code).toBe("telegram-shop");
    expect(resolvePluginPackageTarget("smtp")).toMatchObject({ catalogCodes: ["mail-smtp"] });
    expect(resolvePluginPackageTarget("mail-smtp")?.target.code).toBe("smtp");
    expect(resolvePluginPackageTarget("my-plugin")).toBeNull();
    expect(mergePluginConfig({ chatId: "@old", shopUrl: "https://a" }, { chatId: "", shopUrl: "https://b", syncLimit: "10" }))
      .toEqual({ chatId: "@old", shopUrl: "https://b", syncLimit: "10" });
  });

  it("统一测试配置校验必填与密钥", () => {
    expect(missingPluginConfig("telegram-shop", { chatId: "", syncLimit: "99" }, false)).toEqual(expect.arrayContaining(["Telegram 频道/群 Chat ID", "每次同步商品数量（1-50）", "密钥"]));
    expect(missingPluginConfig("telegram-shop", { chatId: "@x", syncLimit: "20" }, true)).toEqual([]);
    expect(missingPluginConfig("smtp", { host: "smtp.example.com", port: "465", username: "a", fromEmail: "a@example.com" }, true)).toEqual([]);
    expect(missingPluginConfig("auto-delivery", {}, false)).toEqual([]);
  });
});
