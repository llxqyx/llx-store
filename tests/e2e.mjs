import { chromium } from "playwright-core";
import { mkdir } from "node:fs/promises";

const storefrontUrl = process.env.STOREFRONT_URL ?? "http://127.0.0.1:3300";
const adminUrl = process.env.ADMIN_URL ?? "http://127.0.0.1:3100";
const adminEmail = process.env.E2E_ADMIN_EMAIL ?? "admin@example.com";
const adminPassword = process.env.E2E_ADMIN_PASSWORD ?? "AdminPassword123";
const screenshotDir = process.env.E2E_SCREENSHOT_DIR ?? "docs/screenshots";

await mkdir(screenshotDir, { recursive: true });
const browser = await chromium.launch({ headless: true });

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(storefrontUrl, { waitUntil: "networkidle" });
  await page.getByText("LLX Store 演示店").first().waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${screenshotDir}/storefront-desktop.png`, fullPage: true });
  console.log("OK storefront home and brand");

  const productLink = page.locator('a[href^="/product/"]').first();
  await productLink.waitFor({ timeout: 15000 });
  await productLink.click();
  await page.getByRole("button", { name: "加入购物车" }).waitFor({ timeout: 15000 });
  const variantButtons = page.locator(".variant-options button");
  if ((await variantButtons.count()) > 0) await variantButtons.first().click();
  await page.getByRole("button", { name: "加入购物车" }).click();
  await page.getByText("已加入购物车").waitFor({ timeout: 15000 });
  console.log("OK product detail and add to cart");

  await page.getByRole("link", { name: /购物车/ }).first().click();
  await page.getByRole("heading", { name: "购物车" }).waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${screenshotDir}/cart-desktop.png`, fullPage: true });
  console.log("OK cart page");

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  await mobile.goto(storefrontUrl, { waitUntil: "networkidle" });
  await mobile.getByText("LLX Store 演示店").first().waitFor({ timeout: 15000 });
  await mobile.screenshot({ path: `${screenshotDir}/storefront-mobile.png`, fullPage: true });
  console.log("OK mobile storefront");

  const admin = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await admin.goto(adminUrl, { waitUntil: "networkidle" });
  await admin.getByLabel("邮箱").fill(adminEmail);
  await admin.getByLabel("密码", { exact: true }).fill(adminPassword);
  await admin.getByRole("button", { name: "登录", exact: true }).click();
  await admin.getByText("店铺模式与白标品牌").waitFor({ timeout: 20000 });
  await admin.screenshot({ path: `${screenshotDir}/admin-desktop.png`, fullPage: true });
  console.log("OK admin login and multitenant panel");
} finally {
  await browser.close();
}
