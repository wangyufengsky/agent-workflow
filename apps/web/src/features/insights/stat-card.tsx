import type { ReactNode } from 'react';
import { Icon, type IconName } from '../../components/icon.tsx';
import styles from './insights.module.css';

export type StatTone = 'accent' | 'ok' | 'warn' | 'danger' | 'wait' | 'done';

/** One figure: a button when it drills into the tasks behind it (19 §3.2). */
export function StatCard({
  label,
  value,
  sub,
  icon,
  tone,
  onOpen,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  icon?: IconName;
  tone?: StatTone;
  onOpen?: () => void;
}) {
  const isDrillable = onOpen !== undefined;
  const body = (
    <>
      <span className={styles.statHead}>
        <span className={styles.statLabel}>{label}</span>
        <span className="row">
          {isDrillable && (
            <span className={styles.statDrillArrow} aria-hidden="true">
              <Icon name="external" size="sm" />
            </span>
          )}
          {icon !== undefined && (
            <span className={styles.statIcon} aria-hidden="true">
              <Icon name={icon} size="sm" />
            </span>
          )}
        </span>
      </span>
      <span className={styles.statValue}>{value}</span>
      {sub !== undefined && <span className={styles.statSub}>{sub}</span>}
    </>
  );
  return onOpen === undefined ? (
    <div className={styles.stat} data-tone={tone}>
      {body}
    </div>
  ) : (
    <button type="button" className={styles.stat} data-tone={tone} onClick={onOpen}>
      {body}
    </button>
  );
}
