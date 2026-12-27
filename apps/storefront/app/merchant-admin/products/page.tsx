"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, formatPrice, fulfillmentLabels, kindLabels } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { ImageUploader, imageAssetIdFromUrl, type UploadedImage } from "../image-uploader";
import { useMerchant } from "../merchant-shell";
import { asArray, asNumber, errorText, label, Notice, PAGE_SIZE, Pagination, productStatusLabel } from "../ui";

interface MerchantProduct {
  id: string;
  name: string;
  sku: string;
  slug: string;
  description: string | null;
  categoryId: string | null;
  category: { id: string; name: string } | null;
  kind: string;
  fulfillmentMode: string;
  priceMinor: number;
  compareAtPriceMinor: number | null;
  currency: string;
  stock: number;
  reservedStock: number;
  status: string;
  sortOrder: number;
  images: Array<{ id: string; url: string; isPrimary: boolean; sortOrder: number }>;
  updatedAt: string;
}

const UNLIMITED_STOCK = 999999999;

export default function MerchantProductsPage() {
  const { frozen } = useMerchant();
  const [items, setItems] = useState<MerchantProduct[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editing, setEditing] = useState<MerchantProduct | "new" | null>(null);
  const [categories, setCategories] = useState<Array<{ id: string; name: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (status) params.set("status", status);
      if (keyword) params.set("q", keyword);
      const result = await api<{ items: MerchantProduct[]; total: number }>(
        `/v1/merchant/products?${params}`,
      );
      setItems(asArray(result.items));
      setTotal(asNumber(result.total));
    } catch (loadError) {
      setError(errorText(loadError, "商品列表加载失败"));
    } finally {
      setLoading(false);
    }
  }, [page, status, keyword]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    api<{ items: Array<{ id: string; name: string }> }>("/v1/categories")
      .then((result) => setCategories(asArray(result.items)))
      .catch(() => setCategories([]));
    if (new URLSearchParams(window.location.search).get("new") === "1") setEditing("new");
  }, []);

  async function act(product: MerchantProduct, action: "publish" | "unpublish" | "delete") {
    const confirmText =
      action === "delete" ? `确认删除商品「${product.name}」吗？已有订单的商品会归档下架并保留历史记录。`
      : action === "unpublish" ? `确认下架商品「${product.name}」吗？下架后买家将无法购买。`
      : null;
    if (confirmText && !window.confirm(confirmText)) return;
    setBusyId(product.id);
    setError(null);
    setMessage(null);
    try {
      if (action === "delete") {
        const result = await api<{ message: string }>(`/v1/merchant/products/${product.id}`, { method: "DELETE" });
        setMessage(result.message);
      } else {
        await api(`/v1/merchant/products/${product.id}/${action}`, { method: "POST", body: "{}" });
        setMessage(action === "publish" ? "商品已上架。" : "商品已下架。");
      }
      await load();
    } catch (actError) {
      setError(errorText(actError, "商品操作失败"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="mc-page">
      <Notice error={error} message={message} />
      <section className="mc-card">
        <div className="mc-toolbar">
          <form className="mc-search" onSubmit={(event) => { event.preventDefault(); setPage(1); setKeyword(query.trim()); }}>
            <input value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索商品名称" aria-label="搜索商品" />
            <button type="submit" className="mc-btn">搜索</button>
          </form>
          <select value={status} aria-label="按状态筛选商品"
            onChange={(event) => { setPage(1); setStatus(event.target.value); }}>
            <option value="">全部状态</option>
            <option value="ACTIVE">已上架</option>
            <option value="DRAFT">已下架</option>
            <option value="ARCHIVED">已归档</option>
          </select>
          <button type="button" className="mc-btn mc-btn-primary" disabled={frozen}
            onClick={() => setEditing("new")}>
            发布商品
          </button>
        </div>

        {editing ? (
          <ProductForm
            product={editing === "new" ? null : editing}
            categories={categories}
            onCancel={() => setEditing(null)}
            onSaved={async (text) => { setEditing(null); setMessage(text); await load(); }}
            onError={setError}
          />
        ) : null}

        {loading ? <div className="mc-empty">正在加载商品…</div> : null}
        {!loading && items.length === 0 ? (
          <div className="mc-empty">暂无商品。点击「发布商品」添加商品，商品图片从本机上传。</div>
        ) : null}
        {!loading && items.length > 0 ? (
          <div className="mc-table-wrap">
            <table className="mc-table mc-product-table">
              <thead>
                <tr><th>商品</th><th>售价</th><th>库存</th><th>分类 / 类型</th><th>状态</th><th>更新时间</th><th>操作</th></tr>
              </thead>
              <tbody>
                {items.map((product) => {
                  const image = product.images?.[0]?.url;
                  const busy = busyId === product.id;
                  return (
                    <tr key={product.id}>
                      <td>
                        <div className="mc-product-cell">
                          {image ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={image} alt="" loading="lazy" />
                          ) : <span className="mc-thumb-empty" aria-hidden="true">图</span>}
                          <div>
                            <strong>{product.name}</strong>
                            <small>货号 {product.sku} · 图片 {product.images?.length ?? 0} 张</small>
                          </div>
                        </div>
                      </td>
                      <td>
                        {formatPrice(product.priceMinor, product.currency)}
                        {product.compareAtPriceMinor ? (
                          <small className="mc-strike">{formatPrice(product.compareAtPriceMinor, product.currency)}</small>
                        ) : null}
                      </td>
                      <td>{product.stock >= UNLIMITED_STOCK ? "不限" : product.stock}</td>
                      <td>{product.category?.name ?? "未分类"}<small>{kindLabels[product.kind] ?? product.kind}</small></td>
                      <td><span className="mc-badge">{label(productStatusLabel, product.status)}</span></td>
                      <td>{formatDateTime(product.updatedAt)}</td>
                      <td>
                        <div className="mc-row-actions">
                          <button type="button" className="mc-btn mc-btn-small" disabled={frozen || busy}
                            onClick={() => setEditing(product)}>编辑</button>
                          {product.status === "DRAFT" ? (
                            <button type="button" className="mc-btn mc-btn-small" disabled={frozen || busy}
                              onClick={() => void act(product, "publish")}>上架</button>
                          ) : null}
                          {product.status === "ACTIVE" ? (
                            <button type="button" className="mc-btn mc-btn-small" disabled={busy}
                              onClick={() => void act(product, "unpublish")}>下架</button>
                          ) : null}
                          <button type="button" className="mc-btn mc-btn-small mc-btn-danger" disabled={busy}
                            onClick={() => void act(product, "delete")}>删除</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
        <Pagination page={page} total={total} pageSize={PAGE_SIZE} onPage={setPage} />
      </section>
    </div>
  );
}

function ProductForm({
  product,
  categories,
  onCancel,
  onSaved,
  onError,
}: {
  product: MerchantProduct | null;
  categories: Array<{ id: string; name: string }>;
  onCancel: () => void;
  onSaved: (message: string) => Promise<void>;
  onError: (text: string | null) => void;
}) {
  const initialImages: UploadedImage[] = (product?.images ?? []).map((image) => ({
    assetId: imageAssetIdFromUrl(image.url),
    url: image.url,
  }));
  const [images, setImages] = useState<UploadedImage[]>(initialImages);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const price = Number(form.get("price"));
    const compareAt = String(form.get("compareAtPrice") ?? "").trim();
    const stock = String(form.get("stock") ?? "").trim();
    if (!Number.isFinite(price) || price <= 0) {
      onError("请填写正确的商品价格。");
      return;
    }
    if (compareAt && Number(compareAt) < price) {
      onError("划线价不能低于售价。");
      return;
    }
    // 图片未改动时不传 imageAssetIds，存量图片原样保留；
    // 改动后只提交直传资产 id，旧链接图片须重新上传后才能保存。
    const imagesChanged =
      images.length !== initialImages.length ||
      images.some((image, index) => image.url !== initialImages[index]?.url);
    let imageAssetIds: string[] | undefined;
    if (!product || imagesChanged) {
      if (images.some((image) => !image.assetId)) {
        onError("有图片不是直传图片，请移除后重新上传再保存。");
        return;
      }
      imageAssetIds = images.map((image) => image.assetId as string);
    }
    const publish = form.get("publish") === "on";
    const body: Record<string, unknown> = {
      name: String(form.get("name") ?? "").trim(),
      sku: String(form.get("sku") ?? "").trim() || undefined,
      categoryId: String(form.get("categoryId") ?? "") || null,
      kind: String(form.get("kind") ?? "PHYSICAL"),
      fulfillmentMode: String(form.get("fulfillmentMode") ?? "MANUAL"),
      description: String(form.get("description") ?? "").trim() || null,
      priceMinor: Math.round(price * 100),
      compareAtPriceMinor: compareAt ? Math.round(Number(compareAt) * 100) : null,
      stock: stock === "" ? null : Math.max(0, Math.floor(Number(stock))),
      sortOrder: Math.floor(Number(form.get("sortOrder") ?? 0)) || 0,
      status: publish ? "ACTIVE" : "DRAFT",
      ...(imageAssetIds === undefined ? {} : { imageAssetIds }),
    };
    setSubmitting(true);
    onError(null);
    try {
      if (product) {
        await api(`/v1/merchant/products/${product.id}`, { method: "PATCH", body: JSON.stringify(body) });
        await onSaved("商品已保存。");
      } else {
        await api("/v1/merchant/products", { method: "POST", body: JSON.stringify(body) });
        await onSaved(publish ? "商品已发布并上架。" : "商品已保存为下架状态，可稍后上架。");
      }
    } catch (submitError) {
      onError(errorText(submitError, "商品保存失败"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="mc-form mc-form-panel" onSubmit={submit}>
      <h2>{product ? `编辑商品：${product.name}` : "发布商品"}</h2>
      <div className="mc-form-grid">
        <label className="mc-wide">
          商品名称
          <input name="name" required maxLength={200} defaultValue={product?.name ?? ""} />
        </label>
        <div className="mc-wide mc-field">
          <span>商品图片</span>
          <ImageUploader
            images={images}
            onChange={setImages}
            max={9}
            hint="支持 JPG/PNG/WebP/GIF/AVIF，单张不超过 10 MB；第一张为主图，可用箭头调整顺序。"
          />
        </div>
        <label>
          商品分类
          <select name="categoryId" defaultValue={product?.categoryId ?? ""}>
            <option value="">未分类</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>{category.name}</option>
            ))}
          </select>
        </label>
        <label>
          商品类型
          <select name="kind" defaultValue={product?.kind ?? "PHYSICAL"}>
            {Object.entries(kindLabels).map(([value, text]) => (
              <option key={value} value={value}>{text}</option>
            ))}
          </select>
        </label>
        <label>
          交付方式
          <select name="fulfillmentMode" defaultValue={product?.fulfillmentMode ?? "MANUAL"}>
            {Object.entries(fulfillmentLabels).map(([value, text]) => (
              <option key={value} value={value}>{text}</option>
            ))}
          </select>
        </label>
        <label>
          排序（数字小靠前）
          <input name="sortOrder" type="number" step="1" defaultValue={product?.sortOrder ?? 0} />
        </label>
        <label>
          售价（元）
          <input name="price" type="number" min="0.01" step="0.01" required inputMode="decimal"
            defaultValue={product ? (product.priceMinor / 100).toFixed(2) : ""} />
        </label>
        <label>
          划线价（元，可选）
          <input name="compareAtPrice" type="number" min="0" step="0.01" inputMode="decimal"
            defaultValue={product?.compareAtPriceMinor ? (product.compareAtPriceMinor / 100).toFixed(2) : ""} />
        </label>
        <label>
          库存（留空为不限）
          <input name="stock" type="number" min="0" step="1" inputMode="numeric"
            defaultValue={!product || product.stock >= UNLIMITED_STOCK ? "" : product.stock} />
        </label>
        <label>
          货号（可选，留空自动生成）
          <input name="sku" maxLength={80} defaultValue={product?.sku ?? ""} />
        </label>
        <label className="mc-wide">
          商品描述（可选）
          <textarea name="description" maxLength={5000} rows={4} defaultValue={product?.description ?? ""} />
        </label>
        <label className="mc-checkbox mc-wide">
          <input name="publish" type="checkbox" defaultChecked={product ? product.status === "ACTIVE" : true} />
          保存后立即上架销售（不勾选则保存为下架）
        </label>
      </div>
      <div className="mc-actions">
        <button type="submit" className="mc-btn mc-btn-primary" disabled={submitting}>
          {submitting ? "正在保存…" : "保存商品"}
        </button>
        <button type="button" className="mc-btn" disabled={submitting} onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}
