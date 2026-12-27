"use client";

import { useEffect, useState } from "react";
import { api } from "../lib/api";

export function Footer() {
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");

  useEffect(() => {
    void api<{ brand: { footerTitle?: string | null; footerText?: string | null } | null }>("/v1/store/brand")
      .then((result) => {
        setTitle(result.brand?.footerTitle?.trim() ?? "");
        setText(result.brand?.footerText?.trim() ?? "");
      })
      .catch(() => undefined);
  }, []);

  if (!title && !text) return null;
  return (
    <footer className="site-footer">
      {title ? <span>{title}</span> : null}
      {text ? <span>{text}</span> : null}
    </footer>
  );
}
