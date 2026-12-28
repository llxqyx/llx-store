"use client";

import { useEffect, useState } from "react";
import { api } from "../lib/api";

interface MarqueeItem {
  id: string;
  title: string;
  linkUrl: string | null;
}

/** 跑马灯提示：按当前域名归属取数（主站/分站/商家各自配置，互不串显）。 */
export function Marquee() {
  const [items, setItems] = useState<MarqueeItem[]>([]);

  useEffect(() => {
    void api<{ items: MarqueeItem[] }>("/v1/store/marquee")
      .then((result) => setItems(result.items ?? []))
      .catch(() => undefined);
  }, []);

  if (items.length === 0) return null;
  const track = [...items, ...items];
  return (
    <div className="site-marquee" role="region" aria-label="站点提示">
      <div className="site-marquee-track">
        {track.map((item, index) =>
          item.linkUrl ? (
            <a key={`${item.id}-${index}`} href={item.linkUrl} target="_blank" rel="noreferrer">
              {item.title}
            </a>
          ) : (
            <span key={`${item.id}-${index}`}>{item.title}</span>
          ),
        )}
      </div>
    </div>
  );
}
