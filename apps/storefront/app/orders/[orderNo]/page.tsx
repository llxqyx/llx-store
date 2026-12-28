"use client";

import Link from "next/link";
import { use, useCallback, useEffect, useState } from "react";
import { api, formatPrice } from "../../lib/api";
import { StatusBadge } from "../../components/ui";
import { statusLabel } from "../../lib/format";

interface OrderDetail {
  orderNo: string;
  email: string;
  status: string;
  subtotalMinor: number;
  discountMinor: number;
  shippingMinor: number;
  totalMinor: number;
  currency: string;
  couponCode: string | null;
  expiresAt: string | null;
  paidAt: string | null;
  items: Array<{
    id: string;
    productName: string;
    variantName: string | null;
    quantity: number;
    unitPriceMinor: number;
    lineTotalMinor: number;
  }>;
  payments: Array<{
    id: string;
    provider: string;
    status: string;
    amountMinor: number;
    refundedMinor: number;
    checkoutUrl: string | null;
    qrState: string | null;
    qrReference: string | null;
    qrReviewNote: string | null;
  }>;
  refunds: Array<{ id: string; amountMinor: number; status: string; reason: string | null }>;
  deliveries: Array<{
    id: string;
    type: string;
    status: string;
    content: { cardKeys?: string[]; content?: string; assetName?: string; downloadToken?: string } | null;
    downloadExpiresAt: string | null;
  }>;
  fulfillmentTasks: Array<{ id: string; mode: string; status: string; lastError: string | null }>;
  shipments: Array<{ id: string; carrier: string | null; trackingNumber: string | null; status: string }>;
  events: Array<{ id: string; fromStatus: string | null; toStatus: string; reason: string | null; createdAt: string }>;
}

interface PaymentMethod {
  code: string;
  name: string;
  type: string;
  qrCodeUrl: string | null;
  qrInstructions: string | null;
  accountName: string | null;
  integrationMode?: string;
  simulated?: boolean;
  realIntegration?: string;
  alipayProduct?: string | null;
  alipayEnvironment?: string | null;
}


/** 本地直传地址同源相对化，避免跨源导致 Failed to fetch。 */
function relativeUploadUrl(uploadUrl: string): string {
  try {
    const parsed = new URL(uploadUrl, window.location.origin);
    if (parsed.pathname.startsWith("/v1/storage/mock-upload/")) return `${parsed.pathname}${parsed.search}`;
  } catch { /* 保持原地址 */ }
  return uploadUrl;
}

export default function OrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ orderNo: string }>;
  searchParams: Promise<{ accessToken?: string }>;
}) {
  const { orderNo } = use(params);
  const { accessToken } = use(searchParams);
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [providerCode, setProviderCode] = useState("mock");
  const [qrPayment, setQrPayment] = useState<{ id: string; checkoutUrl: string | null } | null>(null);
  const [alipayQr, setAlipayQr] = useState<{ paymentId: string; imageUrl: string } | null>(null);
  const [qrReference, setQrReference] = useState("");
  const [qrProofFile, setQrProofFile] = useState<File | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const query = accessToken ? `?accessToken=${encodeURIComponent(accessToken)}` : "";
      const [orderResult, methodResult] = await Promise.all([
        api<OrderDetail>(`/v1/orders/${encodeURIComponent(orderNo)}${query}`),
        api<{ items: PaymentMethod[] }>("/v1/payment-methods"),
      ]);
      setOrder({...orderResult,items:orderResult.items??[],payments:orderResult.payments??[],refunds:orderResult.refunds??[],deliveries:orderResult.deliveries??[],fulfillmentTasks:orderResult.fulfillmentTasks??[],shipments:orderResult.shipments??[],events:orderResult.events??[]});
      setMethods(methodResult.items);
      if (methodResult.items[0]) setProviderCode(methodResult.items[0].code);
      // 刷新页面后恢复未过期的支付宝当面付二维码（码串存在 checkoutUrl）。
      const precreateCodes = new Set(
        methodResult.items.filter((method) => method.alipayProduct === "precreate").map((method) => method.code),
      );
      const pendingAlipay = [...(orderResult.payments ?? [])].reverse()
        .find((payment) => payment.status === "PENDING" && precreateCodes.has(payment.provider) && payment.checkoutUrl);
      if (pendingAlipay?.checkoutUrl) {
        const QRCode = (await import("qrcode")).default;
        setAlipayQr({
          paymentId: pendingAlipay.id,
          imageUrl: await QRCode.toDataURL(pendingAlipay.checkoutUrl, { width: 280, margin: 1 }),
        });
      }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "订单加载失败");
    }
  }, [accessToken, orderNo]);

  useEffect(() => { void load(); }, [load]);

  async function showAlipayQr(paymentId: string, qrCode: string) {
    const QRCode = (await import("qrcode")).default;
    const imageUrl = await QRCode.toDataURL(qrCode, { width: 280, margin: 1 });
    setAlipayQr({ paymentId, imageUrl });
  }

  async function pay() {
    setError(null);
    setMessage(null);
    try {
      const payment = await api<{ id: string; provider: string; checkoutUrl: string | null; qrCode?: string | null; product?: string | null }>(
        `/v1/orders/${encodeURIComponent(orderNo)}/payments`,
        {
          method: "POST",
          headers: { "idempotency-key": (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`) },
          body: JSON.stringify({ providerCode, accessToken }),
        },
      );
      if (payment.provider === "mock") {
        await api("/v1/payments/mock/complete", {
          method: "POST",
          body: JSON.stringify({ paymentId: payment.id, outcome: "succeeded", accessToken }),
        });
        setMessage("支付已确认，订单已更新为已支付。");
        await load();
      } else if (methods.find((method) => method.code === providerCode)?.simulated) {
        // 支付宝/微信/易支付模拟模式（仅非生产）：内部模拟签名确认，
        // 不产生真实资金，真实联调完成前不得当作真实收款。
        await api("/v1/payments/simulated/complete", {
          method: "POST",
          body: JSON.stringify({ paymentId: payment.id, outcome: "succeeded", accessToken }),
        });
        setMessage("模拟支付已确认（不产生真实资金），订单已更新为已支付。");
        await load();
      } else if (methods.find((method) => method.code === providerCode)?.type === "QR_CODE") {
        setQrPayment(payment);
        setMessage("请扫码支付订单金额，付款后提交付款凭证，管理员确认到账后自动发货。");
        await load();
      } else if (payment.qrCode) {
        // 支付宝当面付：码串在本地渲染为二维码，支付结果以异步通知为准。
        await showAlipayQr(payment.id, payment.qrCode);
        setMessage("请使用支付宝扫码支付，支付完成后点击刷新订单状态。");
        await load();
      } else if (payment.checkoutUrl) {
        window.location.href = payment.checkoutUrl;
      }
    } catch (payError) {
      setError(payError instanceof Error ? payError.message : "支付失败");
    }
  }

  async function submitQrProof() {
    const paymentId = qrPayment?.id ?? order?.payments.find((payment) => payment.status === "PENDING" && payment.checkoutUrl)?.id;
    if (!paymentId || !qrReference.trim()) {
      setError("请填写付款流水号或付款备注");
      return;
    }
    try {
      // 付款截图走私有上传：创建私有资产 -> 直传 -> 服务端校验完成，
      // 截图不生成公开链接，仅管理员可换取短时查看地址。
      let qrProofAssetId: string | undefined;
      if (qrProofFile) {
        const created = await api<{ assetId: string; uploadUrl: string }>(
          `/v1/orders/${encodeURIComponent(orderNo)}/payments/${paymentId}/qr-proof/asset`,
          {
            method: "POST",
            body: JSON.stringify({
              accessToken,
              filename: qrProofFile.name,
              contentType: qrProofFile.type,
              sizeBytes: qrProofFile.size,
            }),
          },
        );
        const uploadResponse = await fetch(relativeUploadUrl(created.uploadUrl), {
          method: "PUT",
          headers: { "content-type": qrProofFile.type },
          body: qrProofFile,
        });
        if (!uploadResponse.ok) throw new Error("付款截图上传失败，请重试");
        await api(`/v1/orders/${encodeURIComponent(orderNo)}/payments/${paymentId}/qr-proof/complete`, {
          method: "POST",
          body: JSON.stringify({ accessToken, assetId: created.assetId }),
        });
        qrProofAssetId = created.assetId;
      }
      const result = await api<{ message: string }>(
        `/v1/orders/${encodeURIComponent(orderNo)}/payments/${paymentId}/qr-proof`,
        {
          method: "POST",
          body: JSON.stringify({ accessToken, qrReference: qrReference.trim(), qrProofAssetId }),
        },
      );
      setMessage(result.message);
      await load();
    } catch (proofError) {
      setError(proofError instanceof Error ? proofError.message : "提交凭证失败");
    }
  }

  async function cancel() {
    setError(null);
    try {
      await api(`/v1/orders/${encodeURIComponent(orderNo)}/cancel`, {
        method: "POST",
        body: JSON.stringify({ accessToken, reason: "客户在订单页取消" }),
      });
      setMessage("订单已取消，预留库存和优惠券已释放。");
      await load();
    } catch (cancelError) {
      setError(cancelError instanceof Error ? cancelError.message : "取消订单失败");
    }
  }

  if (error && !order) return <main className="page-shell"><div className="empty-state">{error}</div></main>;
  if (!order) return <main className="page-shell"><div className="empty-state">正在加载订单…</div></main>;

  return (
    <main className="page-shell">
      <Link className="back-link" href="/account">← 返回客户中心</Link>
      <div className="account-heading">
        <div>
          <p className="eyebrow">ORDER DETAIL</p>
          <h1>{order.orderNo}</h1>
          <p className="muted">{order.email}</p>
        </div>
        <StatusBadge status={order.status} />
      </div>
      {message ? <div className="alert alert-success">{message}</div> : null}
      {error ? <div className="alert alert-error">{error}</div> : null}

      <div className="checkout-grid">
        <section className="panel">
          <h2>商品</h2>
          {order.items.map((item) => (
            <div className="summary-item" key={item.id}>
              <span>{item.productName}{item.variantName ? ` · ${item.variantName}` : ""} × {item.quantity}</span>
              <strong>{formatPrice(item.lineTotalMinor, order.currency)}</strong>
            </div>
          ))}
          <dl>
            <div><dt>小计</dt><dd>{formatPrice(order.subtotalMinor, order.currency)}</dd></div>
            <div><dt>优惠{order.couponCode ? `（${order.couponCode}）` : ""}</dt><dd>-{formatPrice(order.discountMinor, order.currency)}</dd></div>
            <div><dt>运费</dt><dd>{formatPrice(order.shippingMinor, order.currency)}</dd></div>
            <div className="summary-total"><dt>合计</dt><dd>{formatPrice(order.totalMinor, order.currency)}</dd></div>
          </dl>

          <h2>交付信息</h2>
          {order.deliveries.length === 0 ? <p className="muted">支付成功后，交付信息会显示在这里。</p> : order.deliveries.map((delivery) => (
            <div className="panel" key={delivery.id}>
              <strong>{statusLabel(delivery.status)}</strong>
              {delivery.content?.cardKeys?.map((key) => <p key={key}><code>{key}</code></p>)}
              {delivery.content?.content ? <p>{delivery.content.content}</p> : null}
              {delivery.content?.downloadToken ? (
                <p>
                  <a href={`${process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000"}/v1/downloads/${delivery.content.downloadToken}?tenant=${process.env.NEXT_PUBLIC_TENANT_SLUG ?? "demo"}`} target="_blank" rel="noreferrer">
                    下载{delivery.content.assetName ? ` ${delivery.content.assetName}` : "数字文件"}
                  </a>
                  {delivery.downloadExpiresAt ? <small> · 有效期至 {new Date(delivery.downloadExpiresAt).toLocaleString("zh-CN")}</small> : null}
                </p>
              ) : null}
            </div>
          ))}

          <h2>履约状态</h2>
          {order.fulfillmentTasks.length === 0 ? <p className="muted">尚未生成履约任务。</p> : order.fulfillmentTasks.map((task) => (
            <div className="summary-item" key={task.id}>
              <span>{task.mode}</span>
              <strong>{statusLabel(task.status)}</strong>
            </div>
          ))}
          {order.shipments.map((shipment) => (
            <div className="summary-item" key={shipment.id}>
              <span>物流 {shipment.carrier ?? ""} {shipment.trackingNumber ?? ""}</span>
              <strong>{statusLabel(shipment.status)}</strong>
            </div>
          ))}

          <h2>状态记录</h2>
          {order.events.map((event) => (
            <div className="summary-item" key={event.id}>
              <span>{event.fromStatus ? `${event.fromStatus} → ` : ""}{event.toStatus}{event.reason ? ` · ${event.reason}` : ""}</span>
              <small>{new Date(event.createdAt).toLocaleString("zh-CN")}</small>
            </div>
          ))}
        </section>

        <aside className="panel summary">
          <h2>支付</h2>
          {order.status === "PENDING_PAYMENT" ? (
            <>
              <label>
                支付方式
                <select value={providerCode} onChange={(event) => setProviderCode(event.target.value)}>
                  {methods.map((method) => (
                    <option key={method.code} value={method.code}>{method.name}{method.simulated ? "（模拟）" : method.alipayEnvironment === "sandbox" ? "（沙箱环境）" : ""}</option>
                  ))}
                </select>
              </label>
              <p className="muted">码支付需扫码付款并提交凭证，管理员确认到账后自动发货。</p>
              <button className="button button-primary button-wide" onClick={() => void pay()}>立即支付</button>
              {methods.find((method) => method.code === providerCode)?.type === "QR_CODE" ? (
                <div className="qr-payment-box">
                  <h3>扫码支付</h3>
                  <p>应付金额：<strong>{formatPrice(order.totalMinor, order.currency)}</strong></p>
                  {methods.find((method) => method.code === providerCode)?.accountName ? <p>收款账户：{methods.find((method) => method.code === providerCode)?.accountName}</p> : null}
                  {methods.find((method) => method.code === providerCode)?.qrInstructions ? <p className="muted">{methods.find((method) => method.code === providerCode)?.qrInstructions}</p> : null}
                  {(qrPayment?.checkoutUrl || methods.find((method) => method.code === providerCode)?.qrCodeUrl) ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img className="qr-code-image" src={qrPayment?.checkoutUrl ?? methods.find((method) => method.code === providerCode)?.qrCodeUrl ?? ""} alt="收款二维码" />
                  ) : <p className="muted">管理员尚未配置收款码图片。</p>}
                  <label>付款流水号 / 付款备注<input value={qrReference} onChange={(event) => setQrReference(event.target.value)} placeholder="填写付款单号，或付款备注中的订单号" /></label>
                  <label>付款截图（可选，私有上传）<input type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/avif" onChange={(event) => setQrProofFile(event.target.files?.[0] ?? null)} /></label>
                  <button className="button button-primary button-wide" type="button" onClick={() => void submitQrProof()}>我已付款，提交凭证</button>
                </div>
              ) : null}
              {alipayQr ? (
                <div className="qr-payment-box">
                  <h3>支付宝扫码支付</h3>
                  <p>应付金额：<strong>{formatPrice(order.totalMinor, order.currency)}</strong></p>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img className="qr-code-image" src={alipayQr.imageUrl} alt="支付宝付款二维码" />
                  <p className="muted">请使用支付宝扫一扫付款，二维码 30 分钟内有效；支付结果以支付宝异步通知为准。</p>
                  <button className="button button-primary button-wide" type="button" onClick={() => void load()}>我已支付，刷新订单状态</button>
                </div>
              ) : null}
              <button className="button button-secondary button-wide" onClick={() => void cancel()}>取消订单</button>
            </>
          ) : (
            <p className="muted">订单当前状态：{statusLabel(order.status)}</p>
          )}

          <h3>支付记录</h3>
          {order.payments.length === 0 ? <p className="muted">暂无支付记录。</p> : order.payments.map((payment) => (
            <div className="summary-item" key={payment.id}>
              <span>{payment.provider} · {statusLabel(payment.status)}{payment.qrState ? ` · ${statusLabel(payment.qrState)}` : ""}</span>
              <strong>{formatPrice(payment.amountMinor, order.currency)}</strong>
            </div>
          ))}

          <h3>退款记录</h3>
          {order.refunds.length === 0 ? <p className="muted">暂无退款记录。</p> : order.refunds.map((refund) => (
            <div className="summary-item" key={refund.id}>
              <span>{statusLabel(refund.status)}{refund.reason ? ` · ${refund.reason}` : ""}</span>
              <strong>{formatPrice(refund.amountMinor, order.currency)}</strong>
            </div>
          ))}
        </aside>
      </div>
    </main>
  );
}
