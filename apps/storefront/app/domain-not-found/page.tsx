export const metadata = {
  title: "404 - 店铺不存在",
  robots: { index: false, follow: false },
};

export default function DomainNotFoundPage() {
  return (
    <main style={{ maxWidth: 560, margin: "80px auto", padding: "0 20px", textAlign: "center" }}>
      <h1>404</h1>
      <p>该域名尚未绑定店铺，或店铺已删除/停用。</p>
      <p>请确认域名是否正确，或联系平台管理员开通。</p>
    </main>
  );
}
