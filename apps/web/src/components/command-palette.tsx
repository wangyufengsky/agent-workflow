import * as RadixDialog from '@radix-ui/react-dialog';
import { type KeyboardEvent, useRef, useState } from 'react';
import { PALETTE_COPY } from '../copy/palette.ts';
import { useSessionSearch } from '../features/assistant/session-rail.tsx';
import styles from './command-palette.module.css';
import { Icon, type IconName } from './icon.tsx';

export type PaletteItem = {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  icon?: IconName;
  shortcut?: string;
  run(): void;
  keepOpen?: boolean;
  disabled?: boolean;
};

function matches(item: PaletteItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q === '' || `${item.label} ${item.keywords ?? ''}`.toLowerCase().includes(q);
}

type CommandPaletteProps = { open: boolean; onOpenChange: (open: boolean) => void; items: PaletteItem[] };

/** ⌘K skeleton (14 §2.1): filter, arrow keys, Enter runs the item and closes. Item sources live in the app shell. */
export function CommandPalette({ open, onOpenChange, items }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const pending = useRef<PaletteItem | null>(null);
  const [active, setActive] = useState(0);
  const results = useSessionSearch(query);
  const visible: PaletteItem[] = [...items.filter((item) => matches(item, query)), ...results];
  const current = Math.min(active, Math.max(visible.length - 1, 0));

  const close = (next: boolean) => {
    if (!next) {
      setQuery('');
      setActive(0);
    }
    onOpenChange(next);
  };
  const run = (item: PaletteItem) => {
    if (item.disabled) return;
    if (item.keepOpen) {
      item.run();
      return;
    }
    pending.current = item;
    close(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next = (current + step + visible.length) % Math.max(visible.length, 1);
      setActive(next);
      const item = visible[next];
      if (item) document.getElementById(`palette-${item.id}`)?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      const item = visible[current];
      if (item !== undefined) run(item);
    }
  };

  let lastGroup: string | undefined;
  return (
    <RadixDialog.Root open={open} onOpenChange={close}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="scrim" />
        <RadixDialog.Content
          className={styles.panel}
          aria-describedby={undefined}
          onCloseAutoFocus={(e) => {
            // 等弹窗交还焦点后再定位消息或启动另一个对话框。
            const item = pending.current;
            if (!item) return;
            pending.current = null;
            if (item.id.startsWith('session-')) e.preventDefault();
            item.run();
          }}
        >
          <RadixDialog.Title className="sr">{PALETTE_COPY.title}</RadixDialog.Title>
          <div className={styles.search}>
            <Icon name="search" />
            <input
              className={styles.input}
              placeholder={PALETTE_COPY.placeholder}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
              role="combobox"
              aria-expanded="true"
              aria-controls="palette-list"
              aria-activedescendant={visible[current] === undefined ? undefined : `palette-${visible[current].id}`}
            />
          </div>
          <div id="palette-list" className={styles.list} role="listbox">
            {visible.length === 0 && <div className={styles.empty}>{PALETTE_COPY.empty}</div>}
            {visible.map((item, index) => {
              const header = item.group !== lastGroup ? <div className={styles.group}>{item.group}</div> : null;
              lastGroup = item.group;
              return (
                <div key={item.id}>
                  {header}
                  <button
                    type="button"
                    id={`palette-${item.id}`}
                    role="option"
                    aria-selected={index === current}
                    disabled={item.disabled}
                    className={styles.item}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => run(item)}
                  >
                    <span className={styles.itemIcon} aria-hidden="true">
                      <Icon name={item.icon ?? 'chevRight'} size="sm" />
                    </span>
                    <span className={styles.label}>{item.label}</span>
                    {(item.hint !== undefined || item.shortcut !== undefined) && (
                      <span className={styles.meta}>
                        {item.hint !== undefined && <span className={styles.hint}>{item.hint}</span>}
                        {item.shortcut !== undefined && <kbd className={styles.kbd}>{item.shortcut}</kbd>}
                      </span>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
          <div className={styles.footer} aria-hidden="true">
            <span className={styles.footerGroup}>
              <span className={styles.footerKeys}>
                <kbd>↑</kbd>
                <kbd>↓</kbd>
              </span>
              {PALETTE_COPY.hintSelect}
            </span>
            <span className={styles.footerSep}>·</span>
            <span className={styles.footerGroup}>
              <kbd>↵</kbd>
              {PALETTE_COPY.hintOpen}
            </span>
            <span className={styles.footerSep}>·</span>
            <span className={styles.footerGroup}>
              <kbd>Esc</kbd>
              {PALETTE_COPY.hintClose}
            </span>
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
