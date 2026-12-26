import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../components/icon.tsx';
import styles from './workbench.module.css';

export type ActionMenuItem =
  | { kind: 'item'; label: string; hint?: string; danger?: boolean; disabled?: boolean; onSelect(): void }
  | { kind: 'separator' };

type Props = {
  label: string;
  triggerClassName?: string;
  triggerRef?: ((el: HTMLButtonElement | null) => void) | undefined;
  items: readonly ActionMenuItem[];
};

/** Lightweight popover menu with zero external dependencies, matching the V2 minimal workbench design. */
export function ActionMenu({ label, triggerClassName = 'icon-btn', triggerRef, items }: Props) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const attach = useCallback(
    (button: HTMLButtonElement | null) => {
      btnRef.current = button;
      triggerRef?.(button);
    },
    [triggerRef],
  );

  useEffect(() => {
    if (!open) return;
    const btn = btnRef.current;
    if (btn) {
      const r = btn.getBoundingClientRect();
      const left = Math.min(window.innerWidth - 208, Math.max(8, r.right - 196));
      const top = Math.min(window.innerHeight - 160, r.bottom + 6);
      setPos({ top, left });
    }
    const enabled = () => [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? [])];
    enabled()[0]?.focus();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!menuRef.current?.contains(target) && !btnRef.current?.contains(target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        setOpen(false);
        btn?.focus();
        return;
      }
      const focused = document.activeElement;
      if (!(focused instanceof HTMLButtonElement) || !menuRef.current?.contains(focused)) return;
      const items = enabled();
      const index = items.indexOf(focused);
      const move: Partial<Record<string, number>> = {
        ArrowDown: (index + 1) % items.length,
        ArrowUp: (index + items.length - 1) % items.length,
        Home: 0,
        End: items.length - 1,
      };
      const next = move[e.key];
      if (next === undefined) return;
      e.preventDefault();
      items[next]?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={attach}
        type="button"
        className={triggerClassName}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        <Icon name="more" />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            className={styles.menuBox}
            role="menu"
            aria-label={label}
            style={{ position: 'fixed', top: pos.top, left: pos.left }}
          >
            {items.map((item, idx) =>
              item.kind === 'separator' ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: static menu separator order
                <div key={`sep-${idx}`} className={styles.menuSep} />
              ) : (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  disabled={item.disabled}
                  className={`${styles.menuItem} ${item.danger ? styles.menuDanger : ''}`}
                  onClick={() => {
                    setOpen(false);
                    item.onSelect();
                  }}
                >
                  <span>{item.label}</span>
                  {item.hint && <span className={styles.menuHint}>{item.hint}</span>}
                </button>
              ),
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
