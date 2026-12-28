"use client";

import { useCallback, useState } from "react";
import { api } from "../lib/api";

interface Notice {
  enabled: boolean;
  title: string;
  body: string;
}

/**
 * 注册分店/商家违规提示弹窗：提交前弹出总部配置的文案，
 * 必须点「我已知晓并遵守」确认后才继续提交；总部停用时直接放行。
 */
export function useRegistrationNotice() {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState<(() => void) | null>(null);

  const confirmThen = useCallback(async (action: () => void) => {
    try {
      const result = await api<Notice>("/v1/registration-notice");
      if (!result.enabled) {
        action();
        return;
      }
      setNotice(result);
      setPending(() => action);
    } catch {
      // 文案读取失败时用默认提示，仍须确认，不静默放行。
      setNotice({
        enabled: true,
        title: "经营规范提示",
        body: "禁止发布或销售违规商品、从事欺诈引流等违规经营行为。一经发现，平台有权冻结店铺、封停账号并追究责任。",
      });
      setPending(() => action);
    }
  }, []);

  const dialog = notice ? (
    <div className="notice-dialog-backdrop" role="presentation">
      <div className="notice-dialog" role="alertdialog" aria-modal="true" aria-label={notice.title}>
        <h2>{notice.title}</h2>
        <p>{notice.body}</p>
        <div className="notice-dialog-actions">
          <button
            type="button"
            className="notice-dialog-cancel"
            onClick={() => {
              setNotice(null);
              setPending(null);
            }}
          >
            取消
          </button>
          <button
            type="button"
            className="notice-dialog-confirm"
            onClick={() => {
              const action = pending;
              setNotice(null);
              setPending(null);
              action?.();
            }}
          >
            我已知晓并遵守
          </button>
        </div>
      </div>
    </div>
  ) : null;

  return { confirmThen, dialog };
}
