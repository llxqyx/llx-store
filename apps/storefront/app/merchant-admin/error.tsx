"use client";

import { useEffect } from "react";

/**
 * 商家后台错误页：页面脚本异常时显示可恢复的中文提示，
 * 不落到框架默认英文异常页。重试先重新渲染本页，
 * 仍失败时整页刷新（网站更新后旧页面脚本失效的常见恢复方式）。
 */
export default function MerchantAdminError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("商家后台页面异常", error);
  }, [error]);

  return (
    <div className="merchant-console mc-center">
      <div className="mc-card mc-error" role="alert">
        <h1>商家后台暂时无法打开</h1>
        <p>
          页面加载出现异常，商家资料、商品和订单数据不受影响。
          请先重试；如果网站刚更新过，刷新页面后即可继续使用。
        </p>
        <div className="mc-actions">
          <button type="button" className="mc-btn mc-btn-primary" onClick={() => reset()}>
            重新加载
          </button>
          <button
            type="button"
            className="mc-btn"
            onClick={() => window.location.reload()}
          >
            刷新页面
          </button>
          <a className="mc-btn" href="/account">
            返回客户中心
          </a>
        </div>
      </div>
    </div>
  );
}
