"use client";

/**
 * 支付方式列表（结算页预选与订单页付款共用）。
 * 数据来自 GET /v1/payment-methods。两种扫码方式必须分清：
 * - LLX Pay 扫码支付（PROD 自有收款码）：跳转 LLX Pay 收银台扫码，
 *   凭证在收银台提交、核验到账后系统自动入账发货；
 * - 码支付：在本店订单页扫码并提交凭证，管理员在本店后台核验。
 * LLX Pay 的 llxPayMode=TEST 时必须明确标注测试模式，
 * 避免客户误以为已真实扣款。
 */
export interface PaymentMethod {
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
  /** LLX Pay 模式：TEST 测试 / PROD 正式；非 LLX Pay 为 null。 */
  llxPayMode?: "TEST" | "PROD" | null;
}

export function isLlxPay(method: Pick<PaymentMethod, "code" | "type"> | undefined | null): boolean {
  return !!method && (method.type === "LLX_PAY" || method.code === "llx-pay");
}

export function paymentMethodName(method: PaymentMethod): string {
  if (isLlxPay(method)) {
    return method.llxPayMode === "TEST" ? "LLX Pay（测试）" : "LLX Pay 扫码支付";
  }
  return method.name;
}

/** 支付记录里的 provider 代码转展示名。 */
export function providerDisplayName(provider: string, methods: PaymentMethod[]): string {
  const method = methods.find((item) => item.code === provider);
  if (method) return paymentMethodName(method);
  if (provider === "llx-pay") return "LLX Pay 扫码支付";
  return provider;
}

function methodDescription(method: PaymentMethod): string {
  if (isLlxPay(method)) {
    return method.llxPayMode === "TEST"
      ? "跳转到 LLX Pay 收银台完成付款。当前为测试模式，不产生真实扣款。"
      : "跳转到 LLX Pay 收银台扫码付款，核验到账后自动发货；凭证在收银台提交，无需在本店重复提交。";
  }
  if (method.type === "QR_CODE") {
    return "在本店订单页扫码付款并提交凭证，管理员在本店确认到账后自动发货。";
  }
  if (method.simulated) return "模拟支付，仅用于联调，不产生真实资金。";
  if (method.alipayEnvironment === "sandbox") return "支付宝沙箱环境，不产生真实资金。";
  return "在线支付，支付结果以系统通知为准。";
}

function methodBadge(method: PaymentMethod): { text: string; tone: "test" | "formal" | "muted" } | null {
  if (isLlxPay(method)) {
    return method.llxPayMode === "TEST"
      ? { text: "测试模式，不产生真实扣款", tone: "test" }
      : { text: "推荐 · 正式收款", tone: "formal" };
  }
  if (method.type === "QR_CODE") return { text: "正式收款", tone: "formal" };
  if (method.simulated) return { text: "模拟", tone: "test" };
  if (method.alipayEnvironment === "sandbox") return { text: "沙箱环境", tone: "test" };
  return null;
}

/**
 * 默认选中项：PROD 的 LLX Pay 扫码支付优先——收银台按订单金额
 * 绑定、核验后通知自动入账，少一步在本店提交凭证的错配；
 * 码支付保留为并行备选。TEST 的 LLX Pay 永不默认（有正式方式时），
 * 避免客户在未留意时默认走测试模式。
 */
export function defaultProviderCode(methods: PaymentMethod[]): string {
  const llxProd = methods.find(
    (method) => isLlxPay(method) && method.llxPayMode === "PROD",
  );
  if (llxProd) return llxProd.code;
  const qr = methods.find((method) => method.type === "QR_CODE");
  if (qr) return qr.code;
  const formal = methods.find(
    (method) => !method.simulated && method.llxPayMode !== "TEST" && method.alipayEnvironment !== "sandbox",
  );
  return (formal ?? methods[0])?.code ?? "";
}

export function PaymentMethodList({
  methods,
  value,
  onChange,
  name = "paymentMethod",
}: {
  methods: PaymentMethod[];
  value: string;
  onChange: (code: string) => void;
  name?: string;
}) {
  if (methods.length === 0) {
    return <p className="muted">当前店铺暂未开通可用支付方式，请联系店铺客服。</p>;
  }
  return (
    <div className="payment-method-list" role="radiogroup" aria-label="支付方式">
      {methods.map((method) => {
        const badge = methodBadge(method);
        const selected = value === method.code;
        return (
          <label
            key={method.code}
            className={`payment-method-option${selected ? " active" : ""}`}
          >
            <input
              type="radio"
              name={name}
              value={method.code}
              checked={selected}
              onChange={() => onChange(method.code)}
            />
            <span className="payment-method-main">
              <span className="payment-method-title">
                <strong>{paymentMethodName(method)}</strong>
                {badge ? (
                  <span className={`payment-method-badge payment-method-badge-${badge.tone}`}>
                    {badge.text}
                  </span>
                ) : null}
              </span>
              <small>{methodDescription(method)}</small>
            </span>
          </label>
        );
      })}
    </div>
  );
}
