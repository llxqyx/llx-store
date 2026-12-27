#!/usr/bin/env node
// 手册完整性门禁：管理员/店主/客户三份手册必须存在、含关键章节、
// 不得保留过期表述（如「MFA 尚未实现」）。CI 与本地共用。
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const manuals = [
  { file: "docs/ADMIN_GUIDE.md", required: ["角色与权限边界", "MFA", "退款", "对账", "发布边界"] },
  { file: "docs/TENANT_OPERATOR_GUIDE.md", required: ["开店与订阅", "域名", "退款", "每日检查"] },
  { file: "docs/CUSTOMER_GUIDE.md", required: ["购物与订单", "退款与售后", "开店", "安全提醒"] },
  { file: "docs/域名订阅权限矩阵.md", required: ["域名中心", "订阅/商业中心", "复核结论"] },
];
const stale = ["MFA 是后续必须补齐", "当前版本尚未实现", "TODO", "待补充"];
let failed = false;
for (const manual of manuals) {
  const path = join(root, manual.file);
  if (!existsSync(path)) {
    console.error(`缺失手册: ${manual.file}`);
    failed = true;
    continue;
  }
  const text = readFileSync(path, "utf8");
  for (const keyword of manual.required) {
    if (!text.includes(keyword)) {
      console.error(`${manual.file} 缺少章节关键词: ${keyword}`);
      failed = true;
    }
  }
  for (const phrase of stale) {
    if (text.includes(phrase)) {
      console.error(`${manual.file} 含过期/占位表述: ${phrase}`);
      failed = true;
    }
  }
}
if (failed) process.exit(1);
console.log(`手册完整性检查通过：${manuals.length} 份`);
