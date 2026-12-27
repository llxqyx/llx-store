export type TenantMode = "INDEPENDENT" | "RESELLER" | "WHITE_LABEL";
export type ProductKind = "PHYSICAL" | "CARD_KEY" | "DIGITAL_FILE" | "MEMBERSHIP" | "SERVICE";
export type FulfillmentMode = "AUTO" | "MANUAL" | "SUPPLIER_API";
export type PaymentStatus = "PENDING" | "PAID" | "FAILED" | "REFUNDED" | "PARTIALLY_REFUNDED";
export type RefundStatus = "PENDING" | "SUCCEEDED" | "FAILED";
export type SupplierOrderStatus = "PENDING" | "FULFILLED" | "FAILED" | "CANCELLED";

export interface TenantContext {
  tenantId: string;
  tenantSlug: string;
  mode: TenantMode;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface PaymentCreateInput {
  tenantId: string;
  orderId: string;
  orderNo: string;
  amountMinor: number;
  currency: string;
  returnUrl: string;
  notifyUrl: string;
  idempotencyKey: string;
}

export interface PaymentCreateResult {
  providerTradeId: string;
  checkoutUrl?: string;
  expiresAt?: string;
}

export interface PaymentWebhookResult {
  verified: boolean;
  orderId: string;
  providerTradeId: string;
  amountMinor: number;
  currency: string;
  eventId: string;
  status: Extract<PaymentStatus, "PENDING" | "PAID" | "FAILED">;
  paidAt?: string;
}

export interface PaymentQueryResult {
  providerTradeId: string;
  status: PaymentStatus;
  amountMinor?: number;
  currency?: string;
  paidAt?: string;
}

export interface PaymentRefundInput {
  tenantId: string;
  orderId: string;
  providerTradeId: string;
  amountMinor: number;
  currency: string;
  reason?: string;
  idempotencyKey: string;
}

export interface PaymentRefundResult {
  providerRefundId: string;
  status: RefundStatus;
}

export interface PaymentAdapter {
  readonly code: string;
  create(input: PaymentCreateInput): Promise<PaymentCreateResult>;
  verifyWebhook(headers: Record<string, string>, body: unknown): Promise<PaymentWebhookResult>;
  query(providerTradeId: string): Promise<PaymentQueryResult>;
  refund(input: PaymentRefundInput): Promise<PaymentRefundResult>;
}

export interface SupplierProductSnapshot {
  externalSku: string;
  name: string;
  description?: string;
  costMinor: number;
  currency: string;
  stock: number | null;
  active: boolean;
}

export interface SupplierCreateOrderInput {
  tenantId: string;
  orderId: string;
  externalSku: string;
  quantity: number;
  clientOrderId: string;
  idempotencyKey: string;
}

export interface SupplierOrderResult {
  supplierOrderId: string;
  status: SupplierOrderStatus;
  deliveryPayload?: unknown;
}

export interface SupplierAdapter {
  readonly code: string;
  testConnection(): Promise<boolean>;
  listProducts(cursor?: string): Promise<{ items: SupplierProductSnapshot[]; nextCursor?: string }>;
  createOrder(input: SupplierCreateOrderInput): Promise<SupplierOrderResult>;
  queryOrder(supplierOrderId: string): Promise<SupplierOrderResult>;
  cancelOrder(supplierOrderId: string, idempotencyKey: string): Promise<SupplierOrderResult>;
}
