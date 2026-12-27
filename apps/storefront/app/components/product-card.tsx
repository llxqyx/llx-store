import Link from "next/link";
import { ProductImage } from "./ui";
import {
  formatPrice,
  fulfillmentLabels,
  kindLabels,
  productHref,
  type Product,
} from "../lib/api";

export function ProductCard({ product }: { product: Product }) {
  const image = product.images[0];
  const minVariantPrice = product.variants.length
    ? Math.min(...product.variants.map((variant) => variant.displayPriceMinor ?? variant.priceMinor))
    : null;
  const displayPrice = minVariantPrice ?? product.displayPriceMinor ?? product.priceMinor;
  const soldOut = product.availableStock === 0 && product.variants.every((variant) => variant.availableStock === 0);

  return (
    <article className="product-card">
      <Link href={productHref(product)} className="product-image-link">
        <ProductImage src={image?.url} alt={image?.altText ?? product.name} />
        {product.compareAtPriceMinor && product.compareAtPriceMinor > product.priceMinor ? (
          <em>优惠</em>
        ) : null}
      </Link>
      <div className="product-body">
        <div className="badges">
          <span>{kindLabels[product.kind] ?? product.kind}</span>
          <span>{fulfillmentLabels[product.fulfillmentMode] ?? product.fulfillmentMode}</span>
          {product.category ? <span>{product.category.name}</span> : null}
          {product.merchant ? (
            <span><Link href={`/merchant/${product.merchant.id}`}>{product.merchant.name}</Link></span>
          ) : null}
        </div>
        <h3><Link href={productHref(product)}>{product.name}</Link></h3>
        <p>{product.description ?? "暂无商品说明"}</p>
        <div className="product-meta">
          <div>
            <strong>{formatPrice(displayPrice, product.displayCurrency ?? product.currency)}{minVariantPrice ? " 起" : ""}</strong>
            {product.compareAtPriceMinor ? (
              <del>{formatPrice(product.compareAtPriceMinor, product.currency)}</del>
            ) : null}
          </div>
          <span className={soldOut ? "stock stock-out" : "stock"}>
            {soldOut ? "已售罄" : product.availableStock === null ? "可订购" : `库存 ${product.availableStock}`}
          </span>
        </div>
        <Link className="button button-secondary" href={productHref(product)}>
          查看详情
        </Link>
      </div>
    </article>
  );
}
