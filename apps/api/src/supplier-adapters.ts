import { createHash } from "node:crypto";
import { AppError } from "./errors.js";

export interface SupplierProductSnapshot {
  supplierSku: string;
  name: string;
  costMinor: number;
  currency: string;
  stock: number | null;
}

export interface SupplierOrderResult {
  supplierOrderId: string;
  status: "SUCCEEDED" | "PROCESSING" | "FAILED";
  deliveryContent?: string;
  detail?: Record<string, unknown>;
}

export interface SupplierAdapter {
  readonly type: "MOCK" | "GENERIC_API";
  syncProducts(): Promise<SupplierProductSnapshot[]>;
  submitOrder(input: {
    orderNo: string;
    supplierSku: string;
    quantity: number;
    idempotencyKey: string;
  }): Promise<SupplierOrderResult>;
  queryOrder(supplierOrderId: string): Promise<SupplierOrderResult>;
}

export class MockSupplierAdapter implements SupplierAdapter {
  readonly type = "MOCK" as const;

  async syncProducts(): Promise<SupplierProductSnapshot[]> {
    return [
      {
        supplierSku: "MOCK-SUPPLIER-CARD-30D",
        name: "Mock 供应商激活码 30 天",
        costMinor: 1200,
        currency: "CNY",
        stock: 100,
      },
    ];
  }

  async submitOrder(input: {
    orderNo: string;
    supplierSku: string;
    quantity: number;
    idempotencyKey: string;
  }): Promise<SupplierOrderResult> {
    const suffix = createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 12).toUpperCase();
    return {
      supplierOrderId: `mock_supplier_${suffix}`,
      status: "SUCCEEDED",
      deliveryContent: `MOCK-SUPPLIER-KEY-${suffix}`,
      detail: { orderNo: input.orderNo, supplierSku: input.supplierSku, quantity: input.quantity },
    };
  }

  async queryOrder(supplierOrderId: string): Promise<SupplierOrderResult> {
    return { supplierOrderId, status: "SUCCEEDED" };
  }
}

export class GenericSupplierAdapter implements SupplierAdapter {
  readonly type = "GENERIC_API" as const;

  private notConfigured(): never {
    throw new AppError(
      501,
      "SUPPLIER_NOT_CONFIGURED",
      "供应商尚未完成协议配置：请提供接口文档、鉴权方式、商品字段、下单/查单规则和测试环境",
    );
  }

  async syncProducts(): Promise<SupplierProductSnapshot[]> {
    return this.notConfigured();
  }

  async submitOrder(): Promise<SupplierOrderResult> {
    return this.notConfigured();
  }

  async queryOrder(): Promise<SupplierOrderResult> {
    return this.notConfigured();
  }
}
