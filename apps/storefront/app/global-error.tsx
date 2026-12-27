"use client";

/**
 * 全站兜底错误页：根布局或全局样式加载失败时也会显示。
 * 样式全部内联，不依赖任何外部样式文件，避免异常页无样式。
 */
export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="zh-CN">
      <body
        style={{
          margin: 0,
          background: "#f2f4f7",
          color: "#101828",
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Arial, sans-serif',
        }}
      >
        <main
          style={{
            maxWidth: 560,
            margin: "64px auto",
            padding: "0 16px",
          }}
        >
          <div
            style={{
              background: "#ffffff",
              border: "1px solid #e4e7ec",
              borderRadius: 8,
              padding: 28,
            }}
          >
            <h1 style={{ margin: "0 0 10px", fontSize: 22 }}>页面暂时无法打开</h1>
            <p style={{ margin: "0 0 20px", color: "#667085", lineHeight: 1.6 }}>
              页面加载出现异常，账号和订单数据不受影响。
              请重新加载；如果网站刚更新过，刷新页面后即可继续使用。
            </p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
              <button
                type="button"
                onClick={() => reset()}
                style={{
                  minHeight: 42,
                  padding: "9px 16px",
                  border: "1px solid #175cd3",
                  borderRadius: 8,
                  background: "#175cd3",
                  color: "#ffffff",
                  font: "inherit",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                重新加载
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                style={{
                  minHeight: 42,
                  padding: "9px 16px",
                  border: "1px solid #e4e7ec",
                  borderRadius: 8,
                  background: "#ffffff",
                  color: "#101828",
                  font: "inherit",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                刷新页面
              </button>
            </div>
          </div>
        </main>
      </body>
    </html>
  );
}
