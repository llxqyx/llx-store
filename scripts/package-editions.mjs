#!/usr/bin/env node
/**
 * 两套源码打包：
 *   开源版  通用品牌（示例域名/店名），不含生产报告与运营数据
 *   自用版  保留自有品牌与域名口径，不含密钥与生产数据
 *
 * 两套都不包含 .env、worker.env、storage、node_modules、构建产物、
 * 数据库备份与任何真实凭据。打包后做密钥样式扫描，命中即失败并删除产物。
 * 本脚本只在本地生成 ZIP，不发布到任何公开位置。
 *
 * 用法：node scripts/package-editions.mjs [--out <目录>] [--check]
 *   --check 只扫描当前源码树，不生成 ZIP。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const args = process.argv.slice(2);
const outDir = (() => {
  const i = args.indexOf("--out");
  return i >= 0 ? args[i + 1] : "dist-editions";
})();
const checkOnly = args.includes("--check");
const version = JSON.parse(readFileSync("package.json", "utf8")).version ?? "1.2.0";

const EXCLUDE_DIRS = new Set(["node_modules", ".next", "dist", "storage", ".git", ".cache", ".npm", "dist-editions", "coverage"]);
const EXCLUDE_FILES = new Set([".env", "worker.env", ".env.local", "tsconfig.tsbuildinfo"]);
const TEXT_EXT = /\.(ts|tsx|js|mjs|mts|json|md|sql|yml|yaml|toml|txt|css|html|sh|prisma|example)$/i;

// 密钥样式：真实凭据特征。示例占位（replace-、example、localhost）不算。
const SECRET_PATTERNS = [
  /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bsk-(live|proj)-[A-Za-z0-9]{16,}/,
  /\bghp_[A-Za-z0-9]{30,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /postgresql:\/\/[^:\s]+:(?![^@\s]*(replace|example|password|ci-|dev|test|\$\{))[^@\s]{16,}@(?!localhost|127\.0\.0\.1)/i,
  /(APP_SECRET|WORKER_INTERNAL_SECRET|DATA_ENCRYPTION_KEY|STORAGE_SIGNING_KEY|AUTH_HASH_KEY|PLATFORM_ADMIN_PASSWORD|LISTENER_TOKEN)\s*=\s*(?!replace|example|\$\{|<)[A-Za-z0-9+/=_-]{24,}/,
];

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (EXCLUDE_DIRS.has(name)) continue;
    const path = join(dir, name);
    const rel = relative(base, path);
    if (statSync(path).isDirectory()) walk(path, base, out);
    else if (!EXCLUDE_FILES.has(name) && !name.endsWith(".dump") && !name.endsWith(".zip") && !name.endsWith(".log")) out.push(rel);
  }
  return out;
}

function scanSecrets(files, root = ".") {
  const hits = [];
  for (const rel of files) {
    if (!TEXT_EXT.test(rel)) continue;
    const text = readFileSync(join(root, rel), "utf8");
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(text)) hits.push(`${rel}: ${pattern.source.slice(0, 40)}`);
    }
  }
  return hits;
}

const allFiles = walk(".");
const sourceHits = scanSecrets(allFiles);
if (sourceHits.length) {
  console.error("源码树发现疑似真实密钥，打包中止：");
  for (const hit of sourceHits) console.error(`- ${hit}`);
  process.exit(1);
}
console.log(`密钥样式扫描通过（${allFiles.length} 个文件）。`);
if (checkOnly) process.exit(0);

// 开源版品牌替换：自有品牌/域名换成示例口径，安装者自行填写。
const OPEN_REPLACEMENTS = [
  [/示例商城/g, "示例商城"],
  [/示例优选/g, "示例优选"],
  [/xqw\.example\.me/g, "shop.example.com"],
  [/mail\.example\.me/g, "mail.example.com"],
  [/example\.icu/g, "example.com"],
  [/example\.me/g, "example.com"],
  [/\bllxjt\b/g, "main"],
  [/example/g, "example"],
  [/示例/g, "示例"],
  [/LLX Store/g, "LLX Store"],
];
// 开源版不带生产运营报告；保留通用说明与教程。
const OPEN_EXCLUDE_DOC = /(报告|验收|审计|清单|残余风险|未完成事项|上线|部署回滚|生产)/;

function buildEdition(name, { open }) {
  const stage = join(outDir, `.stage-${name}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  let count = 0;
  for (const rel of allFiles) {
    if (open && rel.startsWith("docs/") && (OPEN_EXCLUDE_DOC.test(rel) || rel.startsWith("docs/screenshots/"))) continue;
    const dest = join(stage, rel);
    mkdirSync(join(dest, ".."), { recursive: true });
    if (open && TEXT_EXT.test(rel)) {
      let text = readFileSync(rel, "utf8");
      for (const [pattern, replacement] of OPEN_REPLACEMENTS) text = text.replace(pattern, replacement);
      writeFileSync(dest, text);
    } else {
      cpSync(rel, dest);
    }
    count += 1;
  }
  writeFileSync(join(stage, "EDITION.md"), open
    ? `# 开源版\n\n通用品牌源码，示例域名与店名请按安装向导替换为自己的。\n安装（Ubuntu/Debian/CentOS，root 执行，域名换成托管地址）：\n\n\`\`\`bash\ncurl -sSL https://download.example.com/i | bash\n\`\`\`\n\n也可以解压后 \`bash install.sh\`。托管与校验说明见 docs/安装向导与打包说明.md。\n发布前请确认许可证（LICENSE）与项目名称。\n`
    : `# 自用版\n\n保留自有品牌与域名口径的源码包，不含密钥、数据库与运营数据。\n新服务器一条命令安装（域名换成托管地址）：\n\n\`\`\`bash\ncurl -sSL https://download.example.com/i | bash\n\`\`\`\n\n也可以解压后 \`bash install.sh\`。已有服务器升级前先备份，配置在服务器 .env 中维护，不要把 .env 放进源码包。\n`);
  if (open && !existsSync(join(stage, "LICENSE"))) {
    writeFileSync(join(stage, "LICENSE"),
      "MIT License\n\nCopyright (c) LLX Store contributors\n\n" +
      "Permission is hereby granted, free of charge, to any person obtaining a copy\n" +
      "of this software and associated documentation files (the \"Software\"), to deal\n" +
      "in the Software without restriction, including without limitation the rights\n" +
      "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell\n" +
      "copies of the Software, and to permit persons to whom the Software is\n" +
      "furnished to do so, subject to the following conditions:\n\n" +
      "The above copyright notice and this permission notice shall be included in all\n" +
      "copies or substantial portions of the Software.\n\n" +
      "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\n" +
      "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\n" +
      "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\n" +
      "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\n" +
      "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\n" +
      "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\n" +
      "SOFTWARE.\n");
  }
  if (open) {
    // 品牌替换改动了迁移里的示例后缀，清单按产物内容重算，避免校验误报。
    const manifestPath = join(stage, "scripts/migration-sha256-manifest.txt");
    if (existsSync(manifestPath)) {
      const lines = readFileSync(manifestPath, "utf8").split("\n").map((line) => {
        const m = line.match(/^[0-9a-f]{64}  (.+)$/);
        if (!m || !existsSync(join(stage, m[1]))) return line;
        const hash = createHash("sha256").update(readFileSync(join(stage, m[1]))).digest("hex");
        return `${hash}  ${m[1]}`;
      });
      writeFileSync(manifestPath, lines.join("\n"));
    }
  }
  const stagedFiles = walk(stage, stage);
  const hits = scanSecrets(stagedFiles, stage);
  if (hits.length) {
    rmSync(stage, { recursive: true, force: true });
    console.error(`${name} 产物扫描命中疑似密钥，已删除暂存：`);
    for (const hit of hits) console.error(`- ${hit}`);
    process.exit(1);
  }
  const zipName = `LLX-Store-${version}-${name}.zip`;
  const zipPath = join(outDir, zipName);
  rmSync(zipPath, { force: true });
  execFileSync("zip", ["-qr", join("..", zipName), "."], { cwd: stage });
  rmSync(stage, { recursive: true, force: true });
  const data = readFileSync(zipPath);
  const sha = createHash("sha256").update(data).digest("hex");
  // 每个包一份 .sha256，上传托管目录后 install.sh 下载时自动校验
  writeFileSync(`${zipPath}.sha256`, `${sha}  ${zipName}\n`);
  console.log(`${zipName}：${count} 个文件，${(data.length / 1024 / 1024).toFixed(1)} MB，SHA-256 ${sha}`);
  return { zipName, sha, count };
}

mkdirSync(outDir, { recursive: true });
const open = buildEdition("开源版", { open: true });
const self = buildEdition("自用版", { open: false });
writeFileSync(join(outDir, "SHA256SUMS.txt"),
  `${open.sha}  ${open.zipName}\n${self.sha}  ${self.zipName}\n`);
console.log(`完成，产物在 ${outDir}/，未发布到任何公开位置。`);
