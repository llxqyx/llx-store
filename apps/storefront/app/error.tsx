"use client";

export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main className="page-shell">
      <div className="empty-state">
        <h1>页面需要刷新</h1>
        <p>网站刚更新，当前页面版本已失效。订单不会丢失，刷新后可继续支付。</p>
        <button className="button button-primary" type="button" onClick={() => { reset(); window.location.reload(); }}>刷新页面</button>
      </div>
    </main>
  );
}
