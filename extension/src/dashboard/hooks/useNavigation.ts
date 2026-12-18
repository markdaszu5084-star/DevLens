import { useState } from "react";

export type PageId =
  | "overview"
  | "errors"
  | "network"
  | "performance"
  | "assistant";

export interface PageConfig {
  id: PageId;
  label: string;
  title: string;
  description: string;
}

const DASHBOARD_PAGES: readonly PageConfig[] = [
  {
    id: "overview",
    label: "Overview",
    title: "Overview",
    description: "Summary of diagnostics, issue counts, and recent findings.",
  },
  {
    id: "errors",
    label: "JavaScript Errors",
    title: "JavaScript Errors",
    description: "Runtime exceptions, uncaught rejections, and console errors.",
  },
  {
    id: "network",
    label: "Network Monitor",
    title: "Network Monitor",
    description: "Failed HTTP requests, error responses, and slow endpoints.",
  },
  {
    id: "performance",
    label: "Performance",
    title: "Performance",
    description: "Long tasks, layout shifts, and rendering bottlenecks.",
  },
  {
    id: "assistant",
    label: "AI Assistant",
    title: "AI Assistant",
    description: "Intelligent debugging workspace and diagnostic guidance.",
  },
];

export function useNavigation(initialPage: PageId = "overview") {
  const [activePage, setActivePage] = useState<PageId>(initialPage);

  const currentPage =
    DASHBOARD_PAGES.find((page) => page.id === activePage) ?? DASHBOARD_PAGES[0];

  return {
    activePage,
    setActivePage,
    currentPage,
    pages: DASHBOARD_PAGES,
  };
}
