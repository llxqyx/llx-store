"use client";

import Link from "next/link";
import { FormEvent, use, useCallback, useEffect, useState } from "react";
import { ProductCard } from "../../components/product-card";
import { api, type Category, type MerchantShop, type Product } from "../../lib/api";

interface ProductResult {
  items: Product[];
  pagination: { page: number; totalPages: number; total: number };
}

/**
 * 商家店铺页：入驻商家商品只在这里展示，不进主站前台。
 * 商品与分类接口都带 merchantId，服务端只返回该商家商品。
 */
export default function MerchantShopPage({ params }: { params: Promise<{ merchantId: string }> }) {
  const { merchantId } = use(params);
  const [shop, setShop] = useState<MerchantShop | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [query, setQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [category, setCategory] = useState("");
  const [sort, setSort] = useState("newest");
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({
      merchantId,
      page: String(page),
      pageSize: "24",
      sort,
    });
    params.set("locale", localStorage.getItem("llx-locale") ?? "zh-CN");
    params.set("currency", localStorage.getItem("llx-currency") ?? "CNY");
    if (submittedQuery.trim()) params.set("q", submittedQuery.trim());
    if (category) params.set("category", category);
    try {
      const [shopResult, categoryResult, productResult] = await Promise.all([
        api<MerchantShop>(`/v1/merchants/${encodeURIComponent(merchantId)}`),
        api<{ items: Category[] }>(`/v1/categories?merchantId=${encodeURIComponent(merchantId)}`),
        api<ProductResult>(`/v1/products?${params.toString()}`),
      ]);
      setShop(shopResult);
      setCategories(categoryResult.items.filter((item) => item.productCount > 0));
      setProducts(productResult.items);
      setTotalPages(productResult.pagination.totalPages);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "商家店铺加载失败");
    } finally {
      setLoading(false);
    }
  }, [category, merchantId, page, sort, submittedQuery]);

  useEffect(() => { void load(); }, [load]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPage(1);
    setSubmittedQuery(query);
  }

  if (error && !shop) {
    return (
      <main className="page-shell">
        <div className="empty-state">{error}</div>
        <Link className="back-link" href="/">← 返回主站</Link>
      </main>
    );
  }

  return (
    <main className="page-shell">
      <Link className="back-link" href="/">← 返回主站</Link>
      <section className="hero">
        <h1>{shop?.name ?? "商家店铺"}</h1>
        <p>{shop?.businessScope ?? "本店商品由入驻商家提供，下单前请确认规格与收货信息。"}</p>
        {shop ? <p className="muted">在售商品 {shop.productCount} 件</p> : null}
        <form className="search-bar" onSubmit={search}>
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索本店商品名称、说明或 SKU" aria-label="搜索本店商品" />
          <button className="button button-primary" type="submit">搜索</button>
        </form>
      </section>

      <h2 className="showcase-category-title"># 本店商品</h2>
      <section className="catalog-toolbar" aria-label="商品筛选">
        <div className="category-tabs">
          <button className={!category ? "active" : ""} onClick={() => { setCategory(""); setPage(1); }}>全部</button>
          {categories.map((item) => (
            <button key={item.id} className={category === item.slug ? "active" : ""} onClick={() => { setCategory(item.slug); setPage(1); }}>
              {item.name} · {item.productCount}
            </button>
          ))}
        </div>
        <div className="filter-row">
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
      {!loading && !error && products.length === 0 ? <div className="empty-state">本店暂无符合条件的商品。</div> : null}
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
