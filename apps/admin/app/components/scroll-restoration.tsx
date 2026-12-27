"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

// 后台滚动位置保存与恢复：
// - 主内容区按路由保存，打开曾经访问过的页面或浏览器返回时恢复到离开时的位置；
//   从未访问过的新页面从顶部开始。
// - 左侧菜单单独保存一份，切换页面时菜单保持原位置，不重新滚回顶部。
// - 恢复一律瞬间定位（不做平滑滚动动画）；内容异步加载导致页面高度变化时
//   在短时间内持续校正，用户一旦主动滚动/触摸/按键立即停止校正，不与用户抢滚动。
// - 位置只存本机 sessionStorage，关闭标签页即失效，不上传服务端。
const PAGE_KEY_PREFIX = "llx-admin-scroll:";
const SIDEBAR_KEY = "llx-admin-sidebar-scroll";
const RESTORE_WINDOW_MS = 3000;

function readSaved(key: string): number | null {
  try {
    const raw = sessionStorage.getItem(key);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function writeSaved(key: string, value: number) {
  try {
    sessionStorage.setItem(key, String(Math.round(value)));
  } catch {
    // 本机存储不可用时放弃保存，不影响页面使用。
  }
}

export function AdminScrollRestoration() {
  const pathname = usePathname();
  // 恢复校正期间不保存滚动位置，避免把未加载完时的钳制位置覆盖掉目标位置。
  const restoringRef = useRef(false);
  // 当前已确认的路由。页面切换瞬间地址已变、恢复逻辑未启动时触发的滚动事件
  // 不能记到新页面头上，否则新页面会继承上一页的滚动位置。
  const currentPathRef = useRef<string | null>(null);

  useEffect(() => {
    if ("scrollRestoration" in window.history) {
      window.history.scrollRestoration = "manual";
    }

    let frame = 0;
    const savePage = () => {
      if (restoringRef.current) return;
      const current = currentPathRef.current;
      if (!current || window.location.pathname + window.location.search !== current) return;
      writeSaved(PAGE_KEY_PREFIX + current, window.scrollY);
    };
    const saveSidebar = () => {
      if (restoringRef.current) return;
      const sidebar = document.querySelector<HTMLElement>(".admin-sidebar");
      if (sidebar) writeSaved(SIDEBAR_KEY, sidebar.scrollTop);
    };
    const onScroll = (event: Event) => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        if (event.target === document) savePage();
        else saveSidebar();
      });
    };
    // 恢复校正未完成时不保存，避免未加载完的钳制位置覆盖已保存位置。
    const onPageHide = () => {
      savePage();
      saveSidebar();
    };
    // 点击链接离开当前页前，先把当前位置存好，返回时才能准确恢复。
    const onClick = (event: MouseEvent) => {
      if ((event.target as HTMLElement | null)?.closest?.("a[href]")) {
        savePage();
        saveSidebar();
      }
    };
    // 捕获阶段监听，窗口滚动与侧栏内部滚动都能收到。
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("click", onClick, { capture: true });
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("click", onClick, { capture: true });
      window.removeEventListener("pagehide", onPageHide);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);

  useEffect(() => {
    currentPathRef.current = window.location.pathname + window.location.search;
    const pageKey = PAGE_KEY_PREFIX + currentPathRef.current;
    const targetY = readSaved(pageKey) ?? 0;
    const targetSidebar = readSaved(SIDEBAR_KEY);
    let cancelled = false;
    restoringRef.current = true;

    const apply = () => {
      if (cancelled) return;
      if (Math.abs(window.scrollY - targetY) > 1) {
        window.scrollTo({ top: targetY, left: 0, behavior: "instant" as ScrollBehavior });
      }
      if (targetSidebar !== null) {
        const sidebar = document.querySelector<HTMLElement>(".admin-sidebar");
        if (sidebar && Math.abs(sidebar.scrollTop - targetSidebar) > 1) {
          sidebar.scrollTop = targetSidebar;
        }
      }
    };
    const stop = () => {
      cancelled = true;
      restoringRef.current = false;
      observer.disconnect();
      window.clearInterval(timer);
      window.clearTimeout(deadline);
      window.removeEventListener("wheel", stop);
      window.removeEventListener("touchstart", stop);
      window.removeEventListener("keydown", stop);
      window.removeEventListener("pointerdown", stop);
    };

    apply();
    // 内容异步加载、菜单分组展开都会改变高度，变化时重新校正到保存位置。
    const observer = new MutationObserver(apply);
    observer.observe(document.body, { childList: true, subtree: true });
    const timer = window.setInterval(apply, 120);
    const deadline = window.setTimeout(stop, RESTORE_WINDOW_MS);
    // 用户主动操作后立即停止校正，并恢复正常保存。
    window.addEventListener("wheel", stop, { passive: true });
    window.addEventListener("touchstart", stop, { passive: true });
    window.addEventListener("keydown", stop);
    window.addEventListener("pointerdown", stop);
    return stop;
  }, [pathname]);

  return null;
}
