"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { ImageStrip } from "./components/image-strip";
import { ProductCard } from "./components/product-card";
import { api, type Category, type Product } from "./lib/api";

interface ProductResult {
  items: Product[];
  pagination: { page: number; totalPages: number; total: number };
}

/** 后端按 Host 识别当前域名归属：主站 / 分站 / 商家 / 未绑定 / 已停用。 */
interface HostContext {
  kind: "main" | "branch" | "merchant" | "unbound" | "frozen";
  hostname: string | null;
  shopName: string | null;
  merchant: { id: string; name: string; announcement: string | null } | null;
  message: string | null;
}

export default function HomeClient() {
  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [query, setQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [category, setCategory] = useState("");
  const [kind, setKind] = useState("");
  const [sort, setSort] = useState("newest");
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [campaigns, setCampaigns] = useState<Array<{ id: string; name: string; description: string | null; type: string; salePriceMinor: number | null; discountPercent: number; endsAt: string; remainingStock: number | null; product: { slug: string; name: string; priceMinor: number; currency: string; images?: Array<{ url: string; altText: string | null }> } | null }>>([]);
  const [now, setNow] = useState(Date.now());
  const [error, setError] = useState<string | null>(null);
  const [brandName, setBrandName] = useState("商城");
  const [bannerUrl, setBannerUrl] = useState<string | null>(null);
  const [hostContext, setHostContext] = useState<HostContext | null>(null);
  const [hostReady, setHostReady] = useState(false);
  const hostBlocked = hostContext?.kind === "unbound" || hostContext?.kind === "frozen";
  const merchantContext = hostContext?.kind === "merchant" ? hostContext.merchant : null;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ page: String(page), pageSize: "24", sort });
    params.set("locale", localStorage.getItem("llx-locale") ?? "zh-CN");
    params.set("currency", localStorage.getItem("llx-currency") ?? "CNY");
    if (submittedQuery.trim()) params.set("q", submittedQuery.trim());
    if (category) params.set("category", category);
    if (kind) params.set("kind", kind);
    try {
      const [categoryResult, productResult] = await Promise.all([
        api<{ items: Category[] }>("/v1/categories"),
        api<ProductResult>(`/v1/products?${params.toString()}`),
      ]);
      setCategories(categoryResult.items);
      setProducts(productResult.items);
      setTotalPages(productResult.pagination.totalPages);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "商品加载失败");
    } finally {
      setLoading(false);
    }
  }, [category, kind, page, sort, submittedQuery]);

  // 先确认当前域名归属再加载商品：未绑定/已停用域名不加载商品；
  // host-context 请求失败时回落主站现有行为，不阻断正常购物。
  useEffect(() => {
    let cancelled = false;
    api<HostContext>("/v1/host-context")
      .then((result) => { if (!cancelled) setHostContext(result); })
      .catch(() => {
        if (!cancelled) {
          setHostContext({ kind: "main", hostname: null, shopName: null, merchant: null, message: null });
        }
      })
      .finally(() => { if (!cancelled) setHostReady(true); });
    return () => { cancelled = true; };
  }, []);

  // 站外搜索链接与结构化数据 SearchAction 以 ?q= 进入首页时直接按词搜索。
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const keyword = params.get("q")?.trim();
    if (keyword) {
      setQuery(keyword);
      setSubmittedQuery(keyword);
    }
    const categorySlug = params.get("category")?.trim();
    if (categorySlug) setCategory(categorySlug);
  }, []);

  useEffect(() => {
    if (!hostReady || hostBlocked) return;
    void load();
  }, [load, hostReady, hostBlocked]);

  useEffect(() => {
    if (merchantContext?.name) document.title = merchantContext.name;
    else if (hostContext?.kind === "unbound") document.title = "域名未绑定";
    else if (hostContext?.kind === "frozen") document.title = "店铺已停用";
  }, [hostContext, merchantContext]);

  useEffect(() => {
    if (!hostReady || hostBlocked) return;
    void api<{ brand: { brandName: string; backgroundImageUrl: string | null } | null }>("/v1/store/brand")
      .then((result) => {
        if (!result.brand) return;
        setBrandName(result.brand.brandName);
        const bg = result.brand.backgroundImageUrl;
        setBannerUrl(bg && !bg.startsWith("linear-gradient(") ? bg : null);
      })
      .catch(() => undefined);
    void api<{ items: typeof campaigns }>("/v1/campaigns").then((result) => setCampaigns(result.items)).catch(() => undefined);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hostReady, hostBlocked]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPage(1);
    setSubmittedQuery(query);
  }

  if (!hostReady) {
    return (
      <main className="page-shell">
        <div className="empty-state">正在加载…</div>
      </main>
    );
  }

  if (hostBlocked) {
    const frozen = hostContext?.kind === "frozen";
    return (
      <main className="page-shell">
        <section className="hero">
          <h1>{frozen ? "店铺已停用" : "域名未绑定"}</h1>
          <p>
            {hostContext?.message
              ?? (frozen
                ? "该店铺当前已停用，暂时无法访问。如有疑问，请联系店铺管理员。"
                : "当前域名尚未绑定任何店铺，请确认域名是否正确，或联系平台管理员完成绑定。")}
          </p>
          {hostContext?.hostname ? <p className="muted">当前域名：{hostContext.hostname}</p> : null}
        </section>
      </main>
    );
  }

  return (
    <main className="page-shell">
      <section className="hero">
        {bannerUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="hero-banner" src={bannerUrl} alt={brandName} fetchPriority="high" decoding="async" />
        ) : null}
        <h1>{merchantContext?.name ?? `${brandName}官方商城`}</h1>
        <p>选择商品和规格，加入购物车后即可结算。</p>
        <form className="search-bar" onSubmit={search}>
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索商品名称、说明或 SKU" aria-label="搜索商品" />
          <button className="button button-primary" type="submit">搜索</button>
        </form>
      </section>

      <ImageStrip placement="首页" heading="精选推荐" />

      {!merchantContext || merchantContext.announcement ? (
        <section className="showcase-announcement" aria-label="店铺公告">
          <h2>{merchantContext ? "商家公告" : "店铺公告"}</h2>
          <p>{merchantContext?.announcement
            ?? "欢迎来到本店。商品价格、库存和交付方式以商品详情页为准，下单前请确认规格与收货信息。"}</p>
          <p className="showcase-notice">支付成功后可在客户中心查看订单、交付内容和售后进度。</p>
        </section>
      ) : null}

      {campaigns.length ? (
        <section className="panel">
          <h2>限时活动</h2>
          <div className="product-grid">
            {campaigns.map((campaign) => {
              const seconds = Math.max(0, Math.floor((new Date(campaign.endsAt).getTime() - now) / 1000));
              const hours = Math.floor(seconds / 3600);
              const minutes = Math.floor((seconds % 3600) / 60);
              const remainSeconds = seconds % 60;
              return (
                <article className="product-card" key={campaign.id}>
                  {campaign.product?.images?.[0] ? (
                    <a className="product-image-link" href={`/product/${campaign.product.slug}`}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        style={{ display: "block", width: "100%", aspectRatio: "16 / 10", objectFit: "cover" }}
                        src={campaign.product.images[0].url}
                        alt={campaign.product.images[0].altText ?? campaign.product.name}
                        loading="lazy"
                        onError={(event) => { event.currentTarget.style.display = "none"; }}
                      />
                    </a>
                  ) : null}
                  <div className="product-body">
                    <div className="badges"><span>{campaign.type === "FLASH_SALE" ? "限时秒杀" : campaign.type === "PERCENT_OFF" ? "折扣活动" : "满减活动"}</span></div>
                    <h3>{campaign.name}</h3>
                    <p>{campaign.description ?? campaign.product?.name ?? ""}</p>
                    {campaign.salePriceMinor !== null && campaign.product ? (
                      <p><strong>秒杀价 ¥{(campaign.salePriceMinor / 100).toFixed(2)}</strong> <del>¥{(campaign.product.priceMinor / 100).toFixed(2)}</del></p>
                    ) : null}
                    {campaign.discountPercent ? <p><strong>{campaign.discountPercent}% OFF</strong></p> : null}
                    <p className="muted">倒计时 {hours}:{String(minutes).padStart(2, "0")}:{String(remainSeconds).padStart(2, "0")}{campaign.remainingStock !== null ? ` · 剩余 ${campaign.remainingStock}` : ""}</p>
                    {campaign.product ? <a className="button button-primary" href={`/product/${campaign.product.slug}`}>立即抢购</a> : null}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      <h2 className="showcase-category-title"># 精选商品</h2>
      <section className="catalog-toolbar" aria-label="商品筛选">
        <div className="category-tabs">
          {/* 分类用真实链接，搜索引擎可沿内链抓取各分类落地页。 */}
          <a href="/" className={!category ? "active" : ""}>全部</a>
          {categories.map((item) => (
            <a key={item.id} href={`/?category=${encodeURIComponent(item.slug)}`} className={category === item.slug ? "active" : ""}>
              {item.name} · {item.productCount}
            </a>
          ))}
        </div>
        <div className="filter-row">
          <select value={kind} onChange={(event) => { setKind(event.target.value); setPage(1); }} aria-label="商品类型">
            <option value="">全部类型</option>
            <option value="PHYSICAL">实物商品</option>
            <option value="CARD_KEY">激活码</option>
            <option value="DIGITAL_FILE">数字文件</option>
            <option value="MEMBERSHIP">会员订阅</option>
            <option value="SERVICE">数字服务</option>
          </select>
          <select value={sort} onChange={(event) => { setSort(event.target.value); setPage(1); }} aria-label="排序">
            <option value="newest">最新上架</option>
            <option value="price_asc">价格从低到高</option>
            <option value="price_desc">价格从高到低</option>
            <option value="name_asc">名称排序</option>
          </select>
        </div>
      </section>

      {error ? <div className="alert alert-error">{error}<button onClick={() => void load()}>重试</button></div> : null}
      {loading ? <div className="empty-state">正在加载商品…</div> : null}
      {!loading && !error && products.length === 0 ? <div className="empty-state">没有找到符合条件的商品。</div> : null}
      <section className="product-grid">
        {products.map((product) => <ProductCard key={product.id} product={product} />)}
      </section>
      {totalPages > 1 ? (
        <nav className="pagination" aria-label="商品分页">
          <button disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>上一页</button>
          <span>{page} / {totalPages}</span>
          <button disabled={page >= totalPages} onClick={() => setPage((value) => value + 1)}>下一页</button>
        </nav>
      ) : null}
    </main>
  );
}
