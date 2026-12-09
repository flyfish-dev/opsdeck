import type { ReactNode } from 'react';

export function Card({ title, value, hint }: { title: string; value: ReactNode; hint?: string }) {
  return (
    <section className="card metric-card">
      <div className="muted">{title}</div>
      <div className="metric-value">{value}</div>
      {hint ? <div className="hint">{hint}</div> : null}
    </section>
  );
}
