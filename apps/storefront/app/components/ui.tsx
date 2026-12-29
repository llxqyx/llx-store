"use client";

import { useState, type ReactNode } from "react";
import { statusLabel } from "../lib/format";

export function StatusBadge({ status }: { status: string | null | undefined }) {
  return <span className="status">{statusLabel(status)}</span>;
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <div className="empty-state">{children}</div>;
}

export function ProductImage({
  src,
  alt,
  className = "product-image",
}: {
  src?: string | null;
  alt: string;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <span className={className}>
      {src && !failed ? (
        // 商品图片由店铺配置或对象存储提供，失败时统一显示占位。
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={alt} loading="lazy" decoding="async" onError={() => setFailed(true)} />
      ) : (
        <span className="image-placeholder">暂无图片</span>
      )}
    </span>
  );
}
