import {
  AlertTriangle,
  Gauge,
  LayoutDashboard,
  Network,
  Radar,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import type { PageConfig, PageId } from "../hooks/useNavigation";

const PAGE_ICONS: Record<PageId, LucideIcon> = {
  overview: LayoutDashboard,
  errors: AlertTriangle,
  network: Network,
  performance: Gauge,
  assistant: Sparkles,
};

export interface SidebarProps {
  activePage: PageId;
  pages: readonly PageConfig[];
  onSelectPage: (pageId: PageId) => void;
}

export function Sidebar({ activePage, pages, onSelectPage }: SidebarProps) {
  return (
    <aside className="dl-sidebar" aria-label="Dashboard navigation">
      <div className="dl-brand">
        <div className="dl-brand-logo" aria-hidden="true">
          <Radar size={18} strokeWidth={2.2} />
        </div>
        <div className="dl-brand-text">
          <span className="dl-brand-name">DevLens</span>
          <span className="dl-brand-tag">DevTools</span>
        </div>
      </div>

      <nav className="dl-nav">
        <ul className="dl-nav-list">
          {pages.map((page) => {
            const Icon = PAGE_ICONS[page.id];
            const isActive = page.id === activePage;

            return (
              <li key={page.id}>
                <button
                  type="button"
                  className={`dl-nav-item ${isActive ? "is-active" : ""}`}
                  onClick={() => onSelectPage(page.id)}
                  aria-current={isActive ? "page" : undefined}
                >
                  <Icon
                    size={16}
                    strokeWidth={2}
                    className="dl-nav-icon"
                    aria-hidden="true"
                  />
                  <span className="dl-nav-label">{page.label}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
    </aside>
  );
}
