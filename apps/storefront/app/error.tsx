"use client";

export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main className="page-shell">
      <div className="empty-state">
        <h1>页面暂时无法打开</h1>
        <p>页面加载出现异常，账号和订单数据不受影响。请重新加载；如果网站刚更新过，刷新页面后即可继续使用。</p>
        <button
          className="button button-primary"
          type="button"
          onClick={() => { reset(); window.location.reload(); }}
        >
          刷新页面
        </button>
      </div>
    </main>
  );
}
