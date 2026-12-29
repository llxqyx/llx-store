"use client";

import Link from "next/link";
import { FormEvent, use, useEffect, useMemo, useState } from "react";
import {
  api,
  formatPrice,
  fulfillmentLabels,
  kindLabels,
  type Product,
} from "../../lib/api";

export default function ProductDetail({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  const [product, setProduct] = useState<Product | null>(null);
  const [variantId, setVariantId] = useState<string>("");
  const [quantity, setQuantity] = useState(1);
  const [message, setMessage] = useState<string | null>(null);
  const [reviews, setReviews] = useState<Array<{ id: string; rating: number; title: string | null; body: string; verifiedPurchase: boolean; adminReply: string | null; user: { displayName: string | null; email: string } }>>([]);
  const [averageRating, setAverageRating] = useState(0);
  const [favorited, setFavorited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 商家商品只在商家店铺上下文打开：链接带 merchantId 时透传给接口校验，
  // 无上下文访问商家商品接口返回不存在，主站只展示自营商品。
  const [merchantId, setMerchantId] = useState<string | null>(null);

  useEffect(() => {
    const contextMerchantId = new URLSearchParams(window.location.search).get("merchantId");
    setMerchantId(contextMerchantId);
    const merchantQuery = contextMerchantId ? `&merchantId=${encodeURIComponent(contextMerchantId)}` : "";
    void api<Product>(`/v1/products/${encodeURIComponent(slug)}?locale=${localStorage.getItem("llx-locale") ?? "zh-CN"}&currency=${localStorage.getItem("llx-currency") ?? "CNY"}${merchantQuery}`)
      .then((result) => {
        setProduct(result);
        setVariantId(result.variants[0]?.id ?? "");
      })
      .catch((loadError) =>
        setError(loadError instanceof Error ? loadError.message : "商品加载失败"),
      );
    void api<{ reviews: typeof reviews; averageRating: number }>(`/v1/products/${encodeURIComponent(slug)}/reviews`)
      .then((result) => { setReviews(result.reviews); setAverageRating(result.averageRating); })
      .catch(() => undefined);
  }, [slug]);

  const variant = useMemo(
    () => product?.variants.find((item) => item.id === variantId) ?? null,
    [product, variantId],
  );


  async function toggleFavorite() {
    try {
      const result = await api<{ favorited: boolean }>(`/v1/products/${encodeURIComponent(slug)}/favorite`, { method: "POST", body: "{}" });
      setFavorited(result.favorited);
      setMessage(result.favorited ? "已收藏。" : "已取消收藏。");
    } catch (favoriteError) {
      setError(favoriteError instanceof Error ? favoriteError.message : "收藏失败，请先登录");
    }
  }

  async function submitReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api(`/v1/products/${encodeURIComponent(slug)}/reviews`, {
        method: "POST",
        body: JSON.stringify({
          rating: Number(form.get("rating")),
          title: form.get("title") || undefined,
          body: form.get("body"),
        }),
      });
      formElement.reset();
      const result = await api<{ reviews: typeof reviews; averageRating: number }>(`/v1/products/${encodeURIComponent(slug)}/reviews`);
      setReviews(result.reviews);
      setAverageRating(result.averageRating);
      setMessage("评价已提交，奖励 10 积分。");
    } catch (reviewError) {
      setError(reviewError instanceof Error ? reviewError.message : "评价失败");
    }
  }

  async function addToCart() {
    if (!product) return;
    setError(null);
    setMessage(null);
    try {
      await api("/v1/cart/items", {
        method: "POST",
        body: JSON.stringify({
          productId: product.id,
          variantId: variant?.id ?? null,
          quantity,
        }),
      });
      setMessage("已加入购物车。");
    } catch (addError) {
      setError(addError instanceof Error ? addError.message : "加入购物车失败");
    }
  }

  if (error && !product) {
    return <main className="page-shell"><div className="empty-state">{error}</div></main>;
  }
  if (!product) {
    return <main className="page-shell"><div className="empty-state">正在加载商品…</div></main>;
  }

  const price = variant?.displayPriceMinor ?? product.displayPriceMinor ?? variant?.priceMinor ?? product.priceMinor;
  const comparePrice = variant?.compareAtPriceMinor ?? product.compareAtPriceMinor;
  const availableStock = variant?.availableStock ?? product.availableStock;
  const image = product.images[0];

  return (
    <main className="page-shell">
      {merchantId && product.merchant ? (
        <Link className="back-link" href={`/merchant/${product.merchant.id}`}>← 返回{product.merchant.name}</Link>
      ) : (
        <Link className="back-link" href="/">← 返回商品列表</Link>
      )}
      <section className="detail-grid">
        <div className="detail-image">
          {image ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={image.url} alt={image.altText ?? product.name} fetchPriority="high" decoding="async" />
          ) : (
            <span>{product.name.slice(0, 1)}</span>
          )}
        </div>
        <div className="detail-panel">
          <div className="badges">
            <span>{kindLabels[product.kind] ?? product.kind}</span>
            <span>{fulfillmentLabels[product.fulfillmentMode] ?? product.fulfillmentMode}</span>
            {product.category ? <span>{product.category.name}</span> : null}
            {product.merchant ? (
              <span><Link href={`/merchant/${product.merchant.id}`}>商家店铺：{product.merchant.name}</Link></span>
            ) : null}
          </div>
          <h1>{product.name}</h1>
          <p className="muted">SKU：{variant?.sku ?? product.sku} · 评分 {averageRating ? averageRating.toFixed(1) : "暂无"}（{reviews.length} 条评价）</p>
          <p>{product.description ?? "暂无商品说明"}</p>
          <div className="detail-price">
            <strong>{formatPrice(price, product.displayCurrency ?? product.currency)}</strong>
            {comparePrice ? <del>{formatPrice(comparePrice, product.currency)}</del> : null}
          </div>
          <p className={availableStock === 0 ? "stock stock-out" : "stock"}>
            {availableStock === null ? "可订购" : availableStock === 0 ? "已售罄" : `可用库存 ${availableStock}`}
          </p>

          {product.variants.length ? (
            <fieldset className="variant-group">
              <legend>选择规格</legend>
              {product.variants.map((item) => (
                <button
                  key={item.id}
                  className={item.id === variantId ? "variant active" : "variant"}
                  onClick={() => setVariantId(item.id)}
                  disabled={item.availableStock === 0}
                >
                  <span>{item.name}</span>
                  <strong>{formatPrice(item.displayPriceMinor ?? item.priceMinor, product.displayCurrency ?? product.currency)}</strong>
                </button>
              ))}
            </fieldset>
          ) : null}

          <label className="quantity-field">
            数量
            <input
              type="number"
              min="1"
              max="10000"
              value={quantity}
              onChange={(event) => setQuantity(Math.max(1, Number(event.target.value) || 1))}
            />
          </label>

          {message ? <div className="alert alert-success">{message} <Link href="/cart">查看购物车</Link></div> : null}
          {error ? <div className="alert alert-error">{error}</div> : null}
          <button
            className="button button-primary button-wide"
            onClick={() => void addToCart()}
            disabled={availableStock === 0}
          >
            加入购物车
          </button>
          <button className="button button-wide" type="button" onClick={() => void toggleFavorite()}>
            {favorited ? "取消收藏" : "收藏商品"}
          </button>
        </div>
      </section>
      <section className="panel">
        <h2>商品评价</h2>
        {reviews.length === 0 ? <p className="muted">暂无评价。</p> : reviews.map((review) => (
          <article className="order-row" key={review.id}>
            <div>
              <strong>{"★".repeat(review.rating)}{"☆".repeat(5 - review.rating)} {review.title ?? ""}</strong>
              <p>{review.body}</p>
              <small>{review.user.displayName ?? review.user.email}{review.verifiedPurchase ? " · 已验证购买" : ""}</small>
              {review.adminReply ? <p className="muted">店铺回复：{review.adminReply}</p> : null}
            </div>
          </article>
        ))}
        <form className="form-panel" onSubmit={submitReview}>
          <h3>发表评价</h3>
          <label>评分
            <select name="rating" defaultValue="5">
              <option value="5">5 星</option><option value="4">4 星</option><option value="3">3 星</option><option value="2">2 星</option><option value="1">1 星</option>
            </select>
          </label>
          <label>标题<input name="title" /></label>
          <label>评价内容<textarea name="body" required /></label>
          <button className="button button-primary" type="submit">提交评价</button>
        </form>
      </section>
    </main>
  );
}
