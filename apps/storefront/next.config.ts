// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { NextConfig } from "next";

const config: NextConfig = {
  // QQ/微信等抓取分享卡片时只读 <head> 里的标题与 OG 标签。
  // 默认流式输出会把 metadata 放到页面底部，QQ 抓不到就只显示裸链接，
  // 因此让这类客户端走阻塞式 metadata，标签直接写进 <head>。
  htmlLimitedBots:
    /QQ|MicroMessenger|Tencent|Qzone|WeChat|MQQBrowser|QQBrowser|Telegram|Twitterbot|facebookexternalhit|WhatsApp|Slackbot|Discordbot|LinkedInBot|Baiduspider|Bytespider|Googlebot|bingbot|Applebot|YandexBot|DuckDuckBot|bot|crawler|spider/i,
  compress: true,
  poweredByHeader: false,
  async headers() {
    return [
      {
        // 带内容哈希的构建产物可长期缓存，重复访问与爬虫抓取都更快。
        source: "/_next/static/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
        ],
      },
      {
        // 站点图标与分享图文件名固定、靠版本号刷新，缓存一周并允许后台更新。
        source: "/:file(favicon.ico|icon-192.png|og-store.jpg|logo-llxjt.jpg|logo-llxjt.png|banner-llxjt.jpg)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=604800, stale-while-revalidate=86400",
          },
        ],
      },
      {
        // 站点地图与 robots 允许短缓存，减轻爬虫高频抓取对 API 的压力。
        source: "/:file(sitemap.xml|robots.txt)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=3600, stale-while-revalidate=86400",
          },
        ],
      },
    ];
  },
};

export default config;
