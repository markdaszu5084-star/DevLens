import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

export interface HeaderProps {
  title: string;
  description: string;
  isConnected?: boolean;
  onRefresh?: () => void;
}

export function Header({
  title,
  description,
  isConnected = true,
  onRefresh,
}: HeaderProps) {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleRefreshClick = () => {
    onRefresh?.();
    setIsRefreshing(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setIsRefreshing(false);
      timerRef.current = null;
    }, 550);
  };

  return (
    <header className="dl-header">
      <div className="dl-header-heading">
        <h1 className="dl-header-title">{title}</h1>
        <p className="dl-header-description">{description}</p>
      </div>

      <div className="dl-header-actions">
        <div
          className={`dl-connection-status ${
            isConnected ? "is-connected" : "is-disconnected"
          }`}
          role="status"
          aria-live="polite"
        >
          <span className="dl-connection-dot" aria-hidden="true" />
          <span>{isConnected ? "DevTools Connected" : "Disconnected"}</span>
        </div>

        <button
          type="button"
          className="dl-refresh-button"
          onClick={handleRefreshClick}
          aria-label="Refresh view"
          title="Refresh"
        >
          <RefreshCw
            size={15}
            strokeWidth={2}
            className={isRefreshing ? "dl-spin" : undefined}
            aria-hidden="true"
          />
          <span>Refresh</span>
        </button>
      </div>
    </header>
  );
}
