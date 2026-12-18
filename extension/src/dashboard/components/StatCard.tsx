import type { LucideIcon } from "lucide-react";

export type StatCardTone = "blue" | "red" | "amber" | "purple" | "emerald";

export interface StatCardProps {
  title: string;
  value: number | string;
  icon: LucideIcon;
  description: string;
  tone?: StatCardTone;
}

export function StatCard({
  title,
  value,
  icon: Icon,
  description,
  tone = "blue",
}: StatCardProps) {
  return (
    <article className="dl-stat-card">
      <div className="dl-stat-card-top">
        <h3 className="dl-stat-card-title">{title}</h3>
        <span
          className={`dl-stat-card-icon dl-stat-card-icon--${tone}`}
          aria-hidden="true"
        >
          <Icon size={17} strokeWidth={2} />
        </span>
      </div>

      <p className="dl-stat-card-value">{value}</p>
      <p className="dl-stat-card-description">{description}</p>
    </article>
  );
}
