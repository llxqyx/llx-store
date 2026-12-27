import { describe, expect, it } from "vitest";
import {
  catalogCodesForPluginCode,
  ensureInstalledPluginConfigs,
  pluginConfigTarget,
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
});
