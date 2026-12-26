import { type ReactNode, useState } from 'react';
import styles from './result-details.module.css';

/** 展开后才挂载编辑器或请求执行记录，收起时释放。 */
export function ResultDetails({
  label,
  initiallyOpen = false,
  children,
}: {
  label: string;
  initiallyOpen?: boolean;
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details className={styles.details} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{label}</summary>
      {open && <div className="col">{typeof children === 'function' ? children(() => setOpen(false)) : children}</div>}
    </details>
  );
}
