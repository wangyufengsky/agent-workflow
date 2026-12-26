import * as RadixDialog from '@radix-ui/react-dialog';
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react';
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
  const [activeId, setActiveId] = useState<string>();
  const results = useSessionSearch(query);
  const visible: PaletteItem[] = [...items.filter((item) => matches(item, query)), ...results];
  // 默认高亮也按 ID 保留，晚到的搜索结果不能替换已经显示的回车目标。
  const first = visible[0];
  if (query && activeId === undefined && first && !first.disabled) setActiveId(first.id);
  const current = activeId === undefined ? 0 : visible.findIndex((item) => item.id === activeId);

  useLayoutEffect(() => {
    if (activeId && current >= 0) document.getElementById(`palette-${activeId}`)?.scrollIntoView({ block: 'nearest' });
  }, [activeId, current]);

  const close = (next: boolean) => {
    if (!next) {
      setQuery('');
      setActiveId(undefined);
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
      const start = current < 0 && step < 0 ? 0 : current;
      const next = (start + step + visible.length) % Math.max(visible.length, 1);
      setActiveId(visible[next]?.id);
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
                setActiveId(undefined);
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
                    // 异步插入结果也会触发 mouseenter。只有用户实际移动指针才改变高亮。
                    onMouseMove={() => setActiveId(item.id)}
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
