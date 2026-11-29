import type { ReactNode } from 'react';
import { classNames } from '../lib/format';

export function Panel({
  children,
  className,
  ...rest
}: {
  children: ReactNode;
  className?: string;
} & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <section className={classNames('glass', className)} {...rest}>
      {children}
    </section>
  );
}

export function PanelHead({
  icon,
  title,
  sub,
  right,
}: {
  icon?: ReactNode;
  title: string;
  sub?: string;
  right?: ReactNode;
}) {
  return (
    <div className="panel-head">
      <div>
        <div className="panel-title">
          {icon}
          <span>{title}</span>
        </div>
        {sub ? <p className="section-sub">{sub}</p> : null}
      </div>
      {right}
    </div>
  );
}

export function Badge({
  children,
  tone = 'default',
  className,
  ...rest
}: {
  children: ReactNode;
  tone?: 'default' | 'emerald' | 'cyan' | 'amber' | 'crimson' | 'violet';
  className?: string;
} & React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span className={classNames('chip', tone === 'default' ? '' : tone, className)} {...rest}>
      {children}
    </span>
  );
}

export function Dot({ tone = 'off' }: { tone?: 'live' | 'cyan' | 'amber' | 'crimson' | 'off' }) {
  return <span className={classNames('dot', tone)} aria-hidden="true" />;
}

export function Readout({
  label,
  value,
  unit,
  tone,
  className,
}: {
  label: string;
  value: ReactNode;
  unit?: string;
  tone?: 'emerald' | 'cyan' | 'crimson' | 'amber';
  className?: string;
}) {
  return (
    <div className={classNames('g-readout', className)}>
      <span>{label}</span>
      <strong className={tone}>
        {value}
        {unit ? <small style={{ fontSize: 8, marginLeft: 3, opacity: 0.55 }}>{unit}</small> : null}
      </strong>
    </div>
  );
}

export function EmptyState({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="empty-state">
      {icon}
      <span>{children}</span>
    </div>
  );
}

export function ProgressBar({ value, max = 100 }: { value: number; max?: number }) {
  const width = Math.max(0, Math.min(100, (value / Math.max(1, max)) * 100));
  return (
    <div className="meter" role="progressbar" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
      <i style={{ width: `${width}%` }} />
    </div>
  );
}
