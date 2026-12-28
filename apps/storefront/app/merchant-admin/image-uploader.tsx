"use client";

import { useRef, useState } from "react";
import { api, friendlyErrorMessage } from "../lib/api";

/**
 * 商家图片上传：选择本机文件后上传，服务端校验通过才可保存到商品或设置。
 */
export interface UploadedImage {
  /** 上传资产 id；已有图片回显时可能没有 id，保存时按地址匹配保留。 */
  assetId: string | null;
  url: string;
}

const ACCEPT = "image/jpeg,image/png,image/webp,image/gif,image/avif";
const MAX_BYTES = 10 * 1024 * 1024;

async function uploadOne(file: File): Promise<UploadedImage> {
  const created = await api<{ asset: { id: string }; uploadUrl: string }>(
    "/v1/merchant/uploads",
    {
      method: "POST",
      body: JSON.stringify({
        filename: file.name,
        contentType: file.type,
        sizeBytes: file.size,
      }),
    },
  );
  let target = created.uploadUrl;
  try {
    const parsed = new URL(created.uploadUrl, window.location.origin);
    if (parsed.pathname.startsWith("/v1/storage/mock-upload/")) {
      target = `${parsed.pathname}${parsed.search}`;
    }
  } catch { /* 保持原地址 */ }
  let put: Response;
  try {
    put = await fetch(target, {
      method: "PUT",
      headers: { "content-type": file.type },
      body: file,
      credentials: "include",
    });
  } catch (uploadError) {
    throw new Error(`图片「${file.name}」上传失败：${friendlyErrorMessage(uploadError)}`);
  }
  if (!put.ok) throw new Error(`图片「${file.name}」上传失败（${put.status}），请重试`);
  const completed = await api<{ asset: { id: string; publicUrl: string } }>(
    `/v1/merchant/uploads/${created.asset.id}/complete`,
    { method: "POST", body: "{}" },
  );
  return { assetId: completed.asset.id, url: completed.asset.publicUrl };
}

export function ImageUploader({
  images,
  onChange,
  max = 9,
  disabled = false,
  hint,
}: {
  images: UploadedImage[];
  onChange: (images: UploadedImage[]) => void;
  max?: number;
  disabled?: boolean;
  hint?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(0);
  const [error, setError] = useState<string | null>(null);

  async function pick(files: FileList | null) {
    if (!files?.length) return;
    setError(null);
    const selected = [...files].slice(0, Math.max(0, max - images.length));
    if (selected.length < files.length) {
      setError(`最多上传 ${max} 张图片，已忽略多出的文件。`);
    }
    const next = [...images];
    for (const file of selected) {
      if (!ACCEPT.split(",").includes(file.type)) {
        setError(`「${file.name}」不是支持的图片格式（JPG/PNG/WebP/GIF/AVIF）。`);
        continue;
      }
      if (file.size > MAX_BYTES) {
        setError(`「${file.name}」超过 10 MB，请压缩后再上传。`);
        continue;
      }
      setUploading((count) => count + 1);
      try {
        next.push(await uploadOne(file));
        onChange([...next]);
      } catch (uploadError) {
        setError(uploadError instanceof Error ? uploadError.message : "图片上传失败");
      } finally {
        setUploading((count) => count - 1);
      }
    }
    if (inputRef.current) inputRef.current.value = "";
  }

  function move(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= images.length) return;
    const next = [...images];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  }

  return (
    <div className="mc-uploader">
      <div className="mc-uploader-grid">
        {images.map((image, index) => (
          <figure key={`${image.url}-${index}`} className="mc-uploader-item">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={image.url} alt={index === 0 && max > 1 ? "主图" : "已上传图片"} />
            {max > 1 && index === 0 ? <figcaption>主图</figcaption> : null}
            <div className="mc-uploader-actions">
              {max > 1 ? (
                <>
                  <button type="button" disabled={disabled || index === 0}
                    onClick={() => move(index, -1)} aria-label="前移">←</button>
                  <button type="button" disabled={disabled || index === images.length - 1}
                    onClick={() => move(index, 1)} aria-label="后移">→</button>
                </>
              ) : null}
              <button type="button" disabled={disabled}
                onClick={() => onChange(images.filter((_, i) => i !== index))}>
                移除
              </button>
            </div>
          </figure>
        ))}
        {images.length < max ? (
          <button
            type="button"
            className="mc-uploader-add"
            disabled={disabled || uploading > 0}
            onClick={() => inputRef.current?.click()}
          >
            <strong>{uploading > 0 ? "上传中…" : "上传图片"}</strong>
            <small>选择本机图片{max > 1 ? `，最多 ${max} 张，第一张为主图` : ""}</small>
          </button>
        ) : null}
      </div>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        multiple={max > 1}
        hidden
        onChange={(event) => void pick(event.target.files)}
      />
      {hint ? <small className="mc-hint">{hint}</small> : null}
      {error ? <p className="mc-alert mc-alert-error" role="alert">{error}</p> : null}
    </div>
  );
}

/** 已有商品图回显时从公开地址解析资产 id，编辑保存可原样保留。 */
export function imageAssetIdFromUrl(url: string): string | null {
  const match = url.match(/\/v1\/storage\/public\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}
