import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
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

// 工作台菜单选中后会卸载菜单项。弹窗没有 Radix Trigger，按实际入口归还焦点。
export function useMenuDialogFocus(input?: RefObject<HTMLElement | null>) {
  const source = useRef<Element | null>(null);
  return {
    onOpenAutoFocus(event: Event) {
      source.current = document.activeElement;
      if (input?.current) {
        event.preventDefault();
        input.current.focus();
      }
    },
    onCloseAutoFocus() {
      // 已经转交给助手或选中别处时，不把焦点移回来。
      if (document.activeElement === document.body && source.current instanceof HTMLElement) {
        source.current.focus({ preventScroll: true });
      }
    },
  };
}

/** Lightweight popover menu with zero external dependencies, matching the V2 minimal workbench design. */
export function ActionMenu({ label, triggerClassName = 'icon-btn', triggerRef, items }: Props) {
  const [open, setOpen] = useState(false);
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
    if (!btn) return;
    // 菜单在正文之外。原记录滚出视野后，不能继续用回车操作那条记录。
    const source = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) setOpen(false);
    });
    source.observe(btn);
    const enabled = () => [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? [])];
    enabled()[0]?.focus();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!menuRef.current?.contains(target) && !btnRef.current?.contains(target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        setOpen(false);
        btn.focus();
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
      source.disconnect();
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={attach}
        type="button"
        className={open ? `${triggerClassName} ${styles.menuAnchor}` : triggerClassName}
        aria-label={label}
        title={label}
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
          <div ref={menuRef} className={styles.menuBox} role="menu" aria-label={label}>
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
                    btnRef.current?.focus({ preventScroll: true });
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
