import { type ReactNode, useId } from 'react';
import styles from './settings-group.module.css';

export function SettingsGroup({ title, children, open }: { title: string; children: ReactNode; open?: boolean }) {
  const label = useId();
  return (
    <details className="card" open={open}>
      <summary className={styles.toggle} id={label}>
        {title}
      </summary>
      <section className="card-body" aria-labelledby={label}>
        {children}
      </section>
    </details>
  );
}
