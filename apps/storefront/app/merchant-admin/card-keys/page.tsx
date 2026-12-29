"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { asArray, errorText, Notice } from "../ui";

interface CardKeyProduct {
  id: string;
  name: string;
  sku: string;
  stock: number;
  reservedStock: number;
  status: string;
  counts: Record<string, number>;
}

export default function MerchantCardKeysPage() {
  const [items, setItems] = useState<CardKeyProduct[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api<{ items: CardKeyProduct[] }>("/v1/merchant/card-keys/summary");
      setItems(asArray(result.items));
      setError(null);
    } catch (loadError) {
      setError(errorText(loadError, "卡密库存加载失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const exportOnce = form.get("exportOnce") === "on";
    try {
      const result = await api<{ generated: number; values?: string[] }>("/v1/merchant/card-keys/generate", {
        method: "POST",
        body: JSON.stringify({
          productId: form.get("productId"),
          quantity: Number(form.get("quantity") ?? 100),
          prefix: String(form.get("prefix") ?? "").trim() || undefined,
          length: Number(form.get("length") ?? 16),
          charset: form.get("charset"),
          groupSize: Number(form.get("groupSize") ?? 4),
          separator: form.get("separator"),
          avoidAmbiguous: form.get("avoidAmbiguous") === "on",
          exportOnce,
        }),
      });
      if (exportOnce && result.values?.length) {
        const blob = new Blob([result.values.join("\n")], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "card-keys.txt";
        link.click();
        URL.revokeObjectURL(url);
      }
      setMessage(`已自动生成并加密入库 ${result.generated} 个卡密，商品库存已同步。`);
      setError(null);
      await load();
    } catch (generateError) {
      setError(errorText(generateError, "生成卡密失败"));
    }
  }

  async function importKeys(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const values = String(form.get("values") ?? "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    try {
      const result = await api<{ imported: number; skipped: number }>("/v1/merchant/card-keys/import", {
        method: "POST",
        body: JSON.stringify({ productId: form.get("productId"), values }),
      });
      formElement.reset();
      setMessage(`卡密导入完成：新增 ${result.imported} 个，跳过重复 ${result.skipped} 个，库存已同步。`);
      setError(null);
      await load();
    } catch (importError) {
      setError(errorText(importError, "导入卡密失败"));
    }
  }

  async function deleteUnused(product: CardKeyProduct) {
    if (!window.confirm(`确定删除「${product.name}」全部未使用卡密？已锁定和已售出的不会删除。`)) return;
    try {
      const result = await api<{ deleted: number }>("/v1/merchant/card-keys/delete-unused", {
        method: "POST",
        body: JSON.stringify({ productId: product.id }),
      });
      setMessage(`已删除未使用卡密 ${result.deleted} 个，库存已同步。`);
      await load();
    } catch (deleteError) {
      setError(errorText(deleteError, "删除卡密失败"));
    }
  }

  return (
    <div className="mc-page">
      <div className="mc-card-head">
        <div>
          <h1>卡密库存</h1>
          <p className="mc-muted">只管理自己卡密商品的库存。下单自动锁定，确认到账自动发卡，取消或超时自动释放。</p>
        </div>
      </div>
      <Notice error={error} message={message} />

      <section className="mc-card">
        <h2>库存概览</h2>
        {loading ? <p className="mc-muted">加载中…</p> : items.length === 0 ? (
          <p className="mc-empty">暂无卡密商品。先在商品管理把商品类型选为「卡密」，再回来生成或导入卡密。</p>
        ) : (
          <div className="mc-table-wrap">
            <table className="mc-table">
              <thead>
                <tr><th>商品</th><th>可用</th><th>已锁定</th><th>已售</th><th>作废</th><th>操作</th></tr>
              </thead>
              <tbody>
                {items.map((product) => (
                  <tr key={product.id}>
                    <td>{product.name}<br /><small className="mc-muted">{product.sku}</small></td>
                    <td>{product.counts.AVAILABLE ?? 0}</td>
                    <td>{product.counts.RESERVED ?? 0}</td>
                    <td>{product.counts.DELIVERED ?? 0}</td>
                    <td>{product.counts.REVOKED ?? 0}</td>
                    <td>
                      <button className="mc-btn" type="button" onClick={() => void deleteUnused(product)}>
                        删除未使用
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="mc-card">
        <h2>卡密自动生成</h2>
        <form className="mc-form" onSubmit={generate}>
          <label>商品
            <select name="productId" required>
              {items.map((product) => (
                <option key={product.id} value={product.id}>{product.name}（{product.sku}）</option>
              ))}
            </select>
          </label>
          <label>生成数量<input name="quantity" type="number" min={1} max={1000} defaultValue={100} required /></label>
          <label>前缀（可选）<input name="prefix" maxLength={20} placeholder="如 LLX" /></label>
          <label>随机长度<input name="length" type="number" min={8} max={64} defaultValue={16} required /></label>
          <label>字符集
            <select name="charset" defaultValue="UPPER_DIGITS">
              <option value="UPPER_DIGITS">大写字母+数字</option>
              <option value="LETTERS_DIGITS">大小写字母+数字</option>
              <option value="DIGITS">纯数字</option>
              <option value="HEX">十六进制</option>
            </select>
          </label>
          <label>每组字符数（0 不分组）<input name="groupSize" type="number" min={0} max={16} defaultValue={4} /></label>
          <label>分隔符
            <select name="separator" defaultValue="-">
              <option value="-">-</option>
              <option value="_">_</option>
              <option value="">无</option>
            </select>
          </label>
          <label><input name="avoidAmbiguous" type="checkbox" defaultChecked /> 避开易混淆字符（0/O/1/I/l）</label>
          <label><input name="exportOnce" type="checkbox" /> 生成后导出一次明文（操作记入审计）</label>
          <p className="mc-muted">生成后直接加密入库并同步商品库存，默认不回显明文。</p>
          <button className="mc-btn mc-btn-primary" type="submit" disabled={items.length === 0}>批量生成并入库</button>
        </form>
      </section>

      <section className="mc-card">
        <h2>手工导入卡密</h2>
        <form className="mc-form" onSubmit={importKeys}>
          <label>商品
            <select name="productId" required>
              {items.map((product) => (
                <option key={product.id} value={product.id}>{product.name}（{product.sku}）</option>
              ))}
            </select>
          </label>
          <label>卡密（每行一个）<textarea name="values" required rows={6} /></label>
          <p className="mc-muted">卡密加密保存，后台不显示明文，重复自动跳过。</p>
          <button className="mc-btn mc-btn-primary" type="submit" disabled={items.length === 0}>加密导入卡密</button>
        </form>
      </section>
    </div>
  );
}
