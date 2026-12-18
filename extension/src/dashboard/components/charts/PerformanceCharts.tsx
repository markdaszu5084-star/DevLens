import { useState } from "react";

export interface LineSeriesPoint {
  label: string;
  value: number | null;
}

export interface LineSeriesConfig {
  id: string;
  label: string;
  color: string;
  points: readonly LineSeriesPoint[];
}

export interface LineThresholdMarker {
  label: string;
  value: number;
  color: string;
}

export interface LineTrendChartProps {
  ariaLabel: string;
  series: readonly LineSeriesConfig[];
  unit: string;
  threshold?: LineThresholdMarker;
}

export function LineTrendChart({
  ariaLabel,
  series,
  unit,
  threshold,
}: LineTrendChartProps) {
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);

  const width = 480;
  const height = 186;
  const padLeft = 56;
  const padRight = 24;
  const padTop = 18;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const numericValues: number[] = [];
  let maxPointCount = 0;
  for (const s of series) {
    if (s.points.length > maxPointCount) {
      maxPointCount = s.points.length;
    }
    for (const p of s.points) {
      if (p.value !== null && Number.isFinite(p.value)) {
        numericValues.push(p.value);
      }
    }
  }
  if (threshold && Number.isFinite(threshold.value)) {
    numericValues.push(threshold.value);
  }

  const rawMax = numericValues.length > 0 ? Math.max(...numericValues) : 1;
  const yMax = rawMax > 0 ? rawMax * 1.15 : 1;

  const toX = (index: number, count: number): number => {
    if (count <= 1) {
      return padLeft + plotW / 2;
    }
    return padLeft + (index / (count - 1)) * plotW;
  };

  const toY = (val: number): number => {
    const ratio = Math.min(1, Math.max(0, val / yMax));
    return padTop + plotH - ratio * plotH;
  };

  const labels = series[0]?.points.map((p) => p.label) ?? [];
  const activeIndex =
    selectedIndex !== null && selectedIndex < labels.length
      ? selectedIndex
      : null;

  return (
    <div className="dl-chart-container">
      <svg
        className="dl-chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={ariaLabel}
      >
        {[0, 0.5, 1].map((tick) => {
          const tickVal = tick * yMax;
          const y = toY(tickVal);
          const formatted =
            unit === ""
              ? tickVal.toFixed(2)
              : `${Math.round(tickVal)}${unit ? ` ${unit}` : ""}`;
          return (
            <g key={tick}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                className="dl-chart-grid-line"
              />
              <text
                x={padLeft - 6}
                y={y + 4}
                className="dl-chart-axis-text"
                textAnchor="end"
              >
                {formatted}
              </text>
            </g>
          );
        })}

        {threshold && (
          <g>
            <line
              x1={padLeft}
              y1={toY(threshold.value)}
              x2={width - padRight}
              y2={toY(threshold.value)}
              stroke={threshold.color}
              strokeWidth={1.25}
              strokeDasharray="4 4"
            />
            <text
              x={width - padRight}
              y={Math.max(padTop + 10, toY(threshold.value) - 4)}
              fill={threshold.color}
              className="dl-chart-threshold-label"
              textAnchor="end"
            >
              {threshold.label}
            </text>
          </g>
        )}

        {activeIndex !== null && (
          <line
            x1={toX(activeIndex, maxPointCount)}
            y1={padTop}
            x2={toX(activeIndex, maxPointCount)}
            y2={padTop + plotH}
            stroke="rgba(96, 165, 250, 0.45)"
            strokeWidth={1}
            strokeDasharray="3 3"
          />
        )}

        {series.map((s) => {
          const coords: Array<{
            x: number;
            y: number;
            val: number;
            label: string;
            idx: number;
          }> = [];
          s.points.forEach((pt, idx) => {
            if (pt.value !== null && Number.isFinite(pt.value)) {
              coords.push({
                x: toX(idx, maxPointCount),
                y: toY(pt.value),
                val: pt.value,
                label: pt.label,
                idx,
              });
            }
          });
          const polylinePoints = coords.map((c) => `${c.x},${c.y}`).join(" ");
          return (
            <g key={s.id}>
              {coords.length >= 2 && (
                <polyline
                  fill="none"
                  stroke={s.color}
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  points={polylinePoints}
                />
              )}
              {coords.map((c) => (
                <circle
                  key={`${s.id}-${c.idx}`}
                  cx={c.x}
                  cy={c.y}
                  r={activeIndex === c.idx ? 5 : 3.5}
                  fill={s.color}
                  className="dl-chart-point-dot"
                  onClick={() =>
                    setSelectedIndex((prev) => (prev === c.idx ? null : c.idx))
                  }
                >
                  <title>{`${s.label} (${c.label}): ${c.val}${unit ? ` ${unit}` : ""}`}</title>
                </circle>
              ))}
            </g>
          );
        })}

        {labels.map((label, idx) => {
          if (
            labels.length > 6 &&
            idx !== 0 &&
            idx !== labels.length - 1 &&
            idx % Math.ceil(labels.length / 5) !== 0
          ) {
            return null;
          }
          const anchor =
            labels.length <= 1
              ? "middle"
              : idx === 0
                ? "start"
                : idx === labels.length - 1
                  ? "end"
                  : "middle";
          return (
            <text
              key={`${label}-${idx}`}
              x={toX(idx, labels.length)}
              y={height - 6}
              className="dl-chart-axis-text"
              textAnchor={anchor}
            >
              {label}
            </text>
          );
        })}
      </svg>

      <div className="dl-chart-legend">
        {series.map((s) => (
          <span key={s.id} className="dl-chart-legend-item">
            <span className="dl-chart-swatch" style={{ backgroundColor: s.color }} />
            <span>{s.label}</span>
          </span>
        ))}
      </div>

      {labels.length > 0 && (
        <div className="dl-chart-point-pills" role="group" aria-label="Inspect chart point">
          {labels.map((label, idx) => (
            <button
              key={`${label}-btn-${idx}`}
              type="button"
              className={`dl-chart-point-pill ${
                activeIndex === idx ? "is-active" : ""
              }`}
              aria-pressed={activeIndex === idx}
              onClick={() =>
                setSelectedIndex((prev) => (prev === idx ? null : idx))
              }
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {activeIndex !== null && (
        <div className="dl-chart-detail-strip" aria-live="polite">
          <strong>{labels[activeIndex]}:</strong>{" "}
          {series
            .map((s) => {
              const pt = s.points[activeIndex];
              const val = pt?.value;
              return `${s.label}: ${
                val !== null && val !== undefined
                  ? `${val}${unit ? ` ${unit}` : ""}`
                  : "Unavailable"
              }`;
            })
            .join(" · ")}
        </div>
      )}
    </div>
  );
}

export interface BarItem {
  id: string;
  label: string;
  value: number | null;
  color: string;
  detail?: string;
}

export interface BarComparisonChartProps {
  ariaLabel: string;
  items: readonly BarItem[];
  unit: string;
  thresholdValue?: number;
  thresholdLabel?: string;
}

export function BarComparisonChart({
  ariaLabel,
  items,
  unit,
  thresholdValue,
  thresholdLabel,
}: BarComparisonChartProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const maxVal = Math.max(
    1,
    thresholdValue ?? 0,
    ...items.map((item) =>
      item.value !== null && Number.isFinite(item.value) ? item.value : 0
    )
  );

  const selectedItem =
    selectedId !== null
      ? items.find((item) => item.id === selectedId) ?? null
      : null;

  return (
    <div className="dl-bar-chart" role="img" aria-label={ariaLabel}>
      {thresholdValue !== undefined && thresholdLabel && (
        <div className="dl-bar-threshold-note">
          Threshold baseline: <strong>{thresholdLabel}</strong>
        </div>
      )}
      {items.map((item) => {
        const hasValue = item.value !== null && Number.isFinite(item.value);
        const numericValue = hasValue ? (item.value as number) : 0;
        const pct = hasValue
          ? Math.min(100, Math.max(2, (numericValue / maxVal) * 100))
          : 0;
        const isSelected = selectedId === item.id;
        return (
          <button
            key={item.id}
            type="button"
            className={`dl-bar-row dl-bar-row-btn ${isSelected ? "is-selected" : ""}`}
            aria-pressed={isSelected}
            onClick={() =>
              setSelectedId((prev) => (prev === item.id ? null : item.id))
            }
          >
            <div className="dl-bar-row-head">
              <span className="dl-bar-label" title={item.label}>
                {item.label}
              </span>
              <span className="dl-bar-value">
                {hasValue ? (
                  <>
                    {numericValue}
                    {unit ? ` ${unit}` : ""}
                    {item.detail ? ` · ${item.detail}` : ""}
                  </>
                ) : (
                  (item.detail ?? "Unavailable")
                )}
              </span>
            </div>
            <div className="dl-bar-track">
              {hasValue && (
                <div
                  className="dl-bar-fill"
                  style={{ width: `${pct}%`, backgroundColor: item.color }}
                />
              )}
            </div>
          </button>
        );
      })}

      {selectedItem && (
        <div className="dl-chart-detail-strip" aria-live="polite">
          <strong>{selectedItem.label}</strong>
          <span>
            {selectedItem.value !== null
              ? ` — ${selectedItem.value}${unit ? ` ${unit}` : ""}`
              : " — Unavailable"}
            {selectedItem.detail ? ` (${selectedItem.detail})` : ""}
          </span>
        </div>
      )}
    </div>
  );
}

export interface DoughnutSlice {
  id: string;
  label: string;
  count: number;
  percentage: number;
  color: string;
  detail?: string;
}

export interface DoughnutChartProps {
  ariaLabel: string;
  total: number;
  centerLabel: string;
  slices: readonly DoughnutSlice[];
}

export function DoughnutChart({
  ariaLabel,
  total,
  centerLabel,
  slices,
}: DoughnutChartProps) {
  const [selectedSliceId, setSelectedSliceId] = useState<string | null>(null);

  const radius = 58;
  const strokeWidth = 18;
  const circumference = 2 * Math.PI * radius;
  const nonZeroSlices = slices.filter((s) => s.count > 0);
  const offsetAccumulated = nonZeroSlices.reduce<number[]>((acc, _slice, idx) => {
    const prev =
      idx === 0
        ? 0
        : (acc[idx - 1] ?? 0) +
          (nonZeroSlices[idx - 1]!.count / total) * circumference;
    acc.push(prev);
    return acc;
  }, []);

  const selectedSlice =
    selectedSliceId !== null
      ? slices.find((s) => s.id === selectedSliceId) ?? null
      : null;

  return (
    <div className="dl-chart-container">
      <div className="dl-doughnut-layout">
        <svg
          className="dl-doughnut-svg"
          viewBox="0 0 160 160"
          role="img"
          aria-label={ariaLabel}
        >
          <circle
            cx="80"
            cy="80"
            r={radius}
            fill="none"
            stroke="rgba(148, 163, 184, 0.16)"
            strokeWidth={strokeWidth}
          />
          {total > 0 &&
            nonZeroSlices.map((slice, idx) => {
              const segmentLen = (slice.count / total) * circumference;
              const offset = offsetAccumulated[idx] ?? 0;
              const isSelected = selectedSliceId === slice.id;
              return (
                <circle
                  key={slice.id}
                  cx="80"
                  cy="80"
                  r={radius}
                  fill="none"
                  stroke={slice.color}
                  strokeWidth={isSelected ? strokeWidth + 3 : strokeWidth}
                  strokeDasharray={`${segmentLen} ${circumference}`}
                  strokeDashoffset={-offset}
                  transform="rotate(-90 80 80)"
                  className="dl-chart-point-dot"
                  onClick={() =>
                    setSelectedSliceId((prev) =>
                      prev === slice.id ? null : slice.id
                    )
                  }
                >
                  <title>{`${slice.label}: ${slice.count} (${slice.percentage}%)`}</title>
                </circle>
              );
            })}
          <text x="80" y="76" textAnchor="middle" className="dl-doughnut-total">
            {total}
          </text>
          <text x="80" y="94" textAnchor="middle" className="dl-doughnut-sub">
            {centerLabel}
          </text>
        </svg>

        <ul className="dl-doughnut-legend">
          {slices.map((slice) => {
            const isSelected = selectedSliceId === slice.id;
            return (
              <li key={slice.id}>
                <button
                  type="button"
                  className={`dl-doughnut-legend-item dl-doughnut-legend-btn ${
                    isSelected ? "is-selected" : ""
                  }`}
                  aria-pressed={isSelected}
                  onClick={() =>
                    setSelectedSliceId((prev) =>
                      prev === slice.id ? null : slice.id
                    )
                  }
                >
                  <span
                    className="dl-chart-swatch"
                    style={{ backgroundColor: slice.color }}
                  />
                  <span className="dl-doughnut-legend-name">{slice.label}</span>
                  <span className="dl-doughnut-legend-val">
                    {slice.count} ({slice.percentage}%)
                    {slice.detail ? ` · ${slice.detail}` : ""}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      {selectedSlice && (
        <div className="dl-chart-detail-strip" aria-live="polite">
          <strong>{selectedSlice.label}:</strong> {selectedSlice.count} item(s) (
          {selectedSlice.percentage}% of total)
          {selectedSlice.detail ? ` · Average ${selectedSlice.detail}` : ""}
        </div>
      )}
    </div>
  );
}
