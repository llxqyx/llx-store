"use client";

/**
 * 支付方式列表（结算页预选与订单页付款共用）。
 * 数据来自 GET /v1/payment-methods；LLX Pay 的 llxPayMode=TEST 时
 * 必须明确标注测试模式，避免客户误以为已真实扣款。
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
  return isLlxPay(method) ? "LLX Pay" : method.name;
}

/** 支付记录里的 provider 代码转展示名。 */
export function providerDisplayName(provider: string, methods: PaymentMethod[]): string {
  const method = methods.find((item) => item.code === provider);
  if (method) return paymentMethodName(method);
  if (provider === "llx-pay") return "LLX Pay";
  return provider;
}

function methodDescription(method: PaymentMethod): string {
  if (isLlxPay(method)) {
    return method.llxPayMode === "TEST"
      ? "跳转到 LLX Pay 支付页完成付款。当前为测试模式，不产生真实扣款。"
      : "跳转到 LLX Pay 支付页完成付款，支付结果以系统通知为准。";
  }
  if (method.type === "QR_CODE") return "扫码付款后提交凭证，管理员确认到账后自动发货。";
  if (method.simulated) return "模拟支付，仅用于联调，不产生真实资金。";
  if (method.alipayEnvironment === "sandbox") return "支付宝沙箱环境，不产生真实资金。";
  return "在线支付，支付结果以系统通知为准。";
}

function methodBadge(method: PaymentMethod): { text: string; tone: "test" | "formal" | "muted" } | null {
  if (isLlxPay(method)) {
    return method.llxPayMode === "TEST"
      ? { text: "测试模式，不产生真实扣款", tone: "test" }
      : { text: "正式模式", tone: "formal" };
  }
  if (method.type === "QR_CODE") return { text: "正式收款", tone: "formal" };
  if (method.simulated) return { text: "模拟", tone: "test" };
  if (method.alipayEnvironment === "sandbox") return { text: "沙箱环境", tone: "test" };
  return null;
}

/**
 * 默认选中项：正式收款的码支付优先，避免客户在未留意时
 * 默认走测试模式的 LLX Pay；无码支付时选第一个非测试方式。
 */
export function defaultProviderCode(methods: PaymentMethod[]): string {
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
