"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, formatPrice, productHref, type Product } from "../lib/api";

interface StripItem {
  id: string;
  title: string;
  imageUrl: string;
  href: string | null;
  priceText: string | null;
}

/**
 * 图片展示区：优先显示后台「内容与广告」里该位置直传的图片广告；
 * 未配置广告时自动用本店商品图填充，避免页面只有文字。
 * 图片加载失败的条目直接移除，不留破图。
 */
export function ImageStrip({ placement, heading }: { placement: "首页" | "客户中心"; heading: string }) {
  const [items, setItems] = useState<StripItem[]>([]);
  const [failed, setFailed] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const ads = await api<{ items: Array<{ id: string; title: string; imageUrl: string | null; linkUrl: string | null }> }>(
          `/v1/store/ads?placement=${encodeURIComponent(placement)}`,
        );
        const adItems = (ads.items ?? [])
          .filter((item) => item.imageUrl)
          .map((item) => ({ id: item.id, title: item.title, imageUrl: item.imageUrl as string, href: item.linkUrl, priceText: null }));
        if (adItems.length > 0) {
          if (!cancelled) setItems(adItems.slice(0, 4));
          return;
        }
      } catch {
        // 广告接口不可用时继续走商品图兜底。
      }
      try {
        const result = await api<{ items: Product[] }>("/v1/products?page=1&pageSize=12&sort=newest");
        const productItems = (result.items ?? [])
          .filter((product) => product.images?.[0]?.url)
          .slice(0, 4)
          .map((product) => ({
            id: product.id,
            title: product.name,
            imageUrl: product.images[0].url,
            href: productHref(product),
            priceText: formatPrice(product.displayPriceMinor ?? product.priceMinor, product.displayCurrency ?? product.currency),
          }));
        if (!cancelled) setItems(productItems);
      } catch {
        // 商品图也取不到时整区不显示，不留空白占位。
      }
    })();
    return () => { cancelled = true; };
  }, [placement]);

  const visible = items.filter((item) => !failed.has(item.id));
  if (visible.length === 0) return null;

  return (
    <section className="image-strip" aria-label={heading}>
      <div className="image-strip-head">
        <h2>{heading}</h2>
        <Link href="/">全部商品 ›</Link>
      </div>
      <div className={`image-strip-grid image-strip-count-${Math.min(visible.length, 4)}`}>
        {visible.map((item) => {
          const card = (
            <>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={item.imageUrl}
                alt={item.title}
                loading="lazy"
                decoding="async"
                onError={() => setFailed((prev) => new Set(prev).add(item.id))}
              />
              <span className="image-strip-caption">
                <strong>{item.title}</strong>
                {item.priceText ? <em>{item.priceText}</em> : null}
              </span>
            </>
          );
          return item.href ? (
            item.href.startsWith("/") ? (
              <Link key={item.id} className="image-strip-card" href={item.href}>{card}</Link>
            ) : (
              <a key={item.id} className="image-strip-card" href={item.href} target="_blank" rel="noreferrer">{card}</a>
            )
          ) : (
            <div key={item.id} className="image-strip-card">{card}</div>
          );
        })}
      </div>
    </section>
  );
}
