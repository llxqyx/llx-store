"use client";

import { useEffect, type ReactNode } from "react";
import { statusLabel } from "../lib/format";

export function StatusBadge({ status }: { status: string | null | undefined }) {
  return <span className="status">{statusLabel(status)}</span>;
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="muted">{children}</p>;
}

/** 后台统一弹窗：遮罩点击 / Esc 关闭，内容区滚动，手机端贴底全宽。 */
export function AdminDialog({
  title,
  description,
  onClose,
  children,
}: {
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);

  return (
    <div className="dialog-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="dialog-panel" role="dialog" aria-modal="true" aria-label={title}>
        <div className="dialog-head">
          <div>
            <h2>{title}</h2>
            {description ? <p className="muted">{description}</p> : null}
          </div>
          <button type="button" className="dialog-close" aria-label="关闭弹窗" onClick={onClose}>×</button>
        </div>
        <div className="dialog-body">{children}</div>
      </section>
    </div>
  );
}

/** 后台统一表格容器：横向滚动 + 粘性表头，手机端不撑破页面。 */
export function DataTable({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="table-wrap" role="region" aria-label={label} tabIndex={0}>
      <table className="data-table">{children}</table>
    </div>
  );
}
