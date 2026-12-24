"use client";

import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { DEFAULT_VM_COLUMNS, parseVmColumns, type VmColumn } from "@/lib/vm-columns";

type Theme = "light" | "dark" | "system";
export type SidebarView = "hosts-and-vms" | "hosts-only" | "vms-only" | "folder-view" | "folder-only";
export type SidebarLayout = "flat" | "tree";
export type SearchMode = "dropdown" | "filter";

interface ThemeContextValue {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  sidebarView: SidebarView;
  setSidebarView: (view: SidebarView) => void;
  sidebarLayout: SidebarLayout;
  setSidebarLayout: (layout: SidebarLayout) => void;
  searchMode: SearchMode;
  setSearchMode: (mode: SearchMode) => void;
  eventPolling: boolean;
  setEventPolling: (enabled: boolean) => void;
  vmColumns: VmColumn[];
  /** null for the default columns. */
  setVmColumns: (columns: VmColumn[] | null) => void;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

const STORAGE_KEY = "xen-theme";
const SIDEBAR_VIEW_KEY = "xen-sidebar-view";
const VALID_SIDEBAR_VIEWS: SidebarView[] = ["hosts-and-vms", "hosts-only", "vms-only", "folder-view", "folder-only"];
const SIDEBAR_LAYOUT_KEY = "xen-sidebar-layout";
const VALID_SIDEBAR_LAYOUTS: SidebarLayout[] = ["flat", "tree"];
const SEARCH_MODE_KEY = "xen-search-mode";
const VALID_SEARCH_MODES: SearchMode[] = ["dropdown", "filter"];
const EVENT_POLLING_KEY = "xen-event-polling";
const VM_COLUMNS_KEY = "xen-vm-columns";

/** The browser's copy, so that the list does not jump on a reload. */
function rememberVmColumns(columns: VmColumn[] | null) {
  if (columns) localStorage.setItem(VM_COLUMNS_KEY, JSON.stringify(columns));
  else localStorage.removeItem(VM_COLUMNS_KEY);
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>("system");
  const [sidebarView, setSidebarViewState] = useState<SidebarView>("hosts-and-vms");
  const [sidebarLayout, setSidebarLayoutState] = useState<SidebarLayout>("flat");
  const [searchMode, setSearchModeState] = useState<SearchMode>("dropdown");
  // On unless the user switched it off (kept per user on the server).
  const [eventPolling, setEventPollingState] = useState(true);
  // The VM list's columns, kept per user on the server as well.
  const [vmColumns, setVmColumnsState] = useState<VmColumn[]>(DEFAULT_VM_COLUMNS);
  const savingColumns = useRef<Promise<unknown>>(Promise.resolve());
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const stored = localStorage.getItem(STORAGE_KEY) as Theme | null;
    if (stored && ["light", "dark", "system"].includes(stored)) {
      setThemeState(stored);
    }
    const storedView = localStorage.getItem(SIDEBAR_VIEW_KEY) as SidebarView | null;
    if (storedView && VALID_SIDEBAR_VIEWS.includes(storedView)) {
      setSidebarViewState(storedView);
    }
    const storedLayout = localStorage.getItem(SIDEBAR_LAYOUT_KEY) as SidebarLayout | null;
    if (storedLayout && VALID_SIDEBAR_LAYOUTS.includes(storedLayout)) {
      setSidebarLayoutState(storedLayout);
    }
    const storedSearchMode = localStorage.getItem(SEARCH_MODE_KEY) as SearchMode | null;
    if (storedSearchMode && VALID_SEARCH_MODES.includes(storedSearchMode)) {
      setSearchModeState(storedSearchMode);
    }
    // The browser's copy while the user's own setting is fetched (below).
    const storedEventPolling = localStorage.getItem(EVENT_POLLING_KEY);
    if (storedEventPolling !== null) {
      setEventPollingState(storedEventPolling !== "false");
    }
    try {
      setVmColumnsState(parseVmColumns(JSON.parse(localStorage.getItem(VM_COLUMNS_KEY) ?? "null")) ?? DEFAULT_VM_COLUMNS);
    } catch {
      // Not readable: the default ones.
    }
    setMounted(true);
  }, []);

  // The user's Auto-Refresh setting and VM list columns, kept on the server. This provider is
  // mounted on the sign-in page already, where there is no user yet, and stays
  // mounted when the sign-in moves on to the app -- so they are fetched on each
  // page change until a signed-in user's answer came, and again after a sign-out.
  const pathname = usePathname();
  const settingsLoaded = useRef(false);
  useEffect(() => {
    if (/^\/(login|signed-out)(\/|$)/.test(pathname ?? "")) {
      settingsLoaded.current = false;
      return;
    }
    if (settingsLoaded.current) return;
    let cancelled = false;
    fetch("/api/auth/settings")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        settingsLoaded.current = true;
        // Never set by this user: on.
        const enabled = typeof data.autoRefresh === "boolean" ? data.autoRefresh : true;
        setEventPollingState(enabled);
        localStorage.setItem(EVENT_POLLING_KEY, String(enabled));
        const columns = parseVmColumns(data.vmColumns);
        setVmColumnsState(columns ?? DEFAULT_VM_COLUMNS);
        rememberVmColumns(columns);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  useEffect(() => {
    if (!mounted) return;

    const root = document.documentElement;

    function applyTheme(t: Theme) {
      if (t === "system") {
        const prefersDark = window.matchMedia(
          "(prefers-color-scheme: dark)"
        ).matches;
        root.classList.toggle("dark", prefersDark);
      } else {
        root.classList.toggle("dark", t === "dark");
      }
    }

    applyTheme(theme);

    if (theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const handler = () => applyTheme("system");
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    }
  }, [theme, mounted]);

  function setTheme(t: Theme) {
    setThemeState(t);
    localStorage.setItem(STORAGE_KEY, t);
  }

  function setSidebarView(v: SidebarView) {
    setSidebarViewState(v);
    localStorage.setItem(SIDEBAR_VIEW_KEY, v);
    if (v === "folder-view" || v === "folder-only") {
      setSidebarLayoutState("flat");
      localStorage.setItem(SIDEBAR_LAYOUT_KEY, "flat");
      setSearchModeState("filter");
      localStorage.setItem(SEARCH_MODE_KEY, "filter");
    }
  }

  function setSidebarLayout(l: SidebarLayout) {
    setSidebarLayoutState(l);
    localStorage.setItem(SIDEBAR_LAYOUT_KEY, l);
  }

  function setSearchMode(m: SearchMode) {
    setSearchModeState(m);
    localStorage.setItem(SEARCH_MODE_KEY, m);
  }

  function setEventPolling(enabled: boolean) {
    setEventPollingState(enabled);
    localStorage.setItem(EVENT_POLLING_KEY, String(enabled));
    fetch("/api/auth/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoRefresh: enabled }),
    }).catch(() => {});
  }

  function setVmColumns(columns: VmColumn[] | null) {
    setVmColumnsState(columns ?? DEFAULT_VM_COLUMNS);
    rememberVmColumns(columns);
    // One after the other: of several quick clicks the last one is kept.
    savingColumns.current = savingColumns.current.then(() =>
      fetch("/api/auth/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vmColumns: columns }),
      }).catch(() => {}),
    );
  }

  // Prevent flash: don't render children until mounted
  // The inline script in layout.tsx handles the initial class
  if (!mounted) {
    return null;
  }

  return (
    <ThemeContext.Provider value={{ theme, setTheme, sidebarView, setSidebarView, sidebarLayout, setSidebarLayout, searchMode, setSearchMode, eventPolling, setEventPolling, vmColumns, setVmColumns }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used within ThemeProvider");
  return ctx;
}
