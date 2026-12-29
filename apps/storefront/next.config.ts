// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { NextConfig } from "next";

const config: NextConfig = {
  // QQ/微信等抓取分享卡片时只读 <head> 里的标题与 OG 标签。
  // 默认流式输出会把 metadata 放到页面底部，QQ 抓不到就只显示裸链接，
  // 因此让这类客户端走阻塞式 metadata，标签直接写进 <head>。
  htmlLimitedBots:
    /QQ|MicroMessenger|Tencent|Qzone|WeChat|MQQBrowser|QQBrowser|Telegram|Twitterbot|facebookexternalhit|WhatsApp|Slackbot|Discordbot|LinkedInBot|Baiduspider|Bytespider|Googlebot|bingbot|Applebot|YandexBot|DuckDuckBot|bot|crawler|spider/i,
};

export default config;
