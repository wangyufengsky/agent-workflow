import {
  type AssistantConversationDTO,
  builtinSkillId,
  DevelopmentRole,
  hostSkillId,
  hostSkillName,
  listHostSkillsOp,
  Platform,
  previewHostSkillOp,
  SKILL_SELECTION_MAX,
} from '@aw/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type KeyboardEvent, type RefObject, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { callOperation } from '../../api/client.ts';
import { UI_PLATFORM } from '../../app/platform.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMAND_COPY as CMD } from '../../copy/commands.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { BUILTIN_SKILL_COPY, SKILLS_COPY as C } from '../../copy/skills.ts';
import { SkillEditor } from './skill-editor.tsx';
import { PackageError } from './skill-import.tsx';
import { skillCatalogQuery, skillsQuery } from './skills.queries.ts';
import styles from './slash-skills.module.css';

type Choice = {
  id: string;
  name: string;
  title: string;
  description: string;
  group: string;
  host?: boolean;
  run?: (remaining: string, quick?: boolean) => boolean;
};
type Commands = {
  items: Choice[];
  pending: boolean;
  error: unknown;
  failure: string | undefined;
  refresh: () => void;
  refreshing: boolean;
};
function matches(value: string, search: string) {
  const lower = value.toLowerCase();
  let i = 0;
  for (const letter of search) {
    i = lower.indexOf(letter, i);
    if (i < 0) return false;
    i++;
  }
  return true;
}

export function useSlashSkills(
  input: RefObject<HTMLTextAreaElement | null>,
  text: string,
  setText: (s: string) => void,
  selected: string[],
  select: (ids: string[]) => void,
  enabled = true,
  projectId?: string | null,
  commands?: Commands,
  conversation?: AssistantConversationDTO,
) {
  const agent = conversation?.agent;
  const [manual, showSkills] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null),
    [active, setActive] = useState(0);
  const listId = useId(),
    restore = useRef<number | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const save = useRef<HTMLButtonElement>(null);
  const refresh = useRef<HTMLButtonElement>(null);
  const reload = useRef<HTMLButtonElement>(null);
  const before = text.slice(0, cursor ?? 0);
  const inCode =
    before.split(/```|~~~/u).length % 2 === 0 || before.slice(before.lastIndexOf('\n') + 1).split('`').length % 2 === 0;
  const token = manual
    ? ''
    : enabled && !inCode && cursor !== null && !/\S/u.test(text[cursor] ?? '')
      ? text.slice(0, cursor).match(/(?:^|\s)(\/[^/\s]*)$/u)?.[1]
      : undefined;
  // 整行粘贴时只匹配行首完整的自定义命令。保留后面的原始参数，仍由用户在预览中发送。
  const prefix =
    enabled && !inCode && !manual && cursor === text.length ? text.match(/^(\/[^\s/]+)[ \t][^\n]*$/u)?.[1] : undefined;
  const full =
    prefix && commands?.items.some((i) => i.group !== CMD.builtin && i.title === prefix) ? prefix : undefined;
  const fragment = full ?? token;
  const open = fragment !== undefined;
  const id = conversation?.id;
  const host = useQuery({
    queryKey: ['skills', 'host', id, conversation?.workspace?.id, conversation?.workspace?.trusted],
    queryFn: async () => (await callOperation(listHostSkillsOp, id ? { id } : {})).items,
    enabled: open,
    staleTime: 15_000,
  });
  const preview = useMutation({
    gcTime: 0,
    mutationFn: (name: string) => callOperation(previewHostSkillOp, { ...(id && { id }), name }),
    onSuccess: close,
  });
  const library = useQuery({ ...skillsQuery, enabled: open || selected.length > 0 });
  const catalog = useQuery({ ...skillCatalogQuery, enabled: open || selected.length > 0 });
  const user = (library.data ?? [])
    .filter((s) => s.assistantEnabled && (s.projectId === undefined || s.projectId === projectId))
    .map((s) => ({
      id: s.id,
      name: s.name,
      title: s.name,
      description: [C.personalVersion(s.version), s.description].join(' · '),
      group: C.title,
    }));
  const external = (host.data ?? []).map((s) => ({
    id: hostSkillId(s.name),
    name: s.name,
    title: s.name,
    host: true,
    description: [C.hostSource[s.source], s.resources ? C.withResources : C.textOnly, s.description]
      .filter(Boolean)
      .join(' · '),
    group: C.host,
  }));
  const builtin = (catalog.data?.builtin ?? [])
    .filter((s) => s.assistantEnabled)
    .map((s) => {
      const details = BUILTIN_SKILL_COPY[s.name];
      const copy = agent && agent.role !== DevelopmentRole.Build ? (details?.readOnly ?? details) : details;
      return {
        id: builtinSkillId(s.name),
        name: s.name,
        title: copy?.title ?? s.name,
        group: CMD.skill,
        description: copy?.description ?? s.description,
      };
    });
  const available = (name: string) => agent?.builtinSkillNames?.includes(name) ?? true;
  const all = [...user, ...external, ...builtin.filter((s) => available(s.name))];
  const label = (id: string) => {
    const name = hostSkillName(id);
    if (name) return C.hostLabel(name);
    const original = builtin.find((s) => s.id === id);
    if (original && !available(original.name)) return C.unavailableForRole(original.title);
    return all.find((s) => s.id === id)?.title ?? id;
  };
  const search = fragment?.slice(1).toLowerCase() ?? '';
  const atLimit = selected.length >= SKILL_SELECTION_MAX;
  const leading = !manual && commands && (full || before.trimStart() === fragment) ? commands : undefined;
  const skills: Choice[] = atLimit ? [] : all.filter((s) => !selected.includes(s.id));
  const items = leading?.items ?? [];
  const results = full
    ? items.filter((i) => i.group !== CMD.builtin && i.title === full)
    : [...items.filter((i) => i.group === CMD.builtin), ...skills, ...items.filter((i) => i.group !== CMD.builtin)]
        .filter(
          (s) => matches(s.name, search) || matches(s.title, search) || s.description.toLowerCase().includes(search),
        )
        .sort((a, b) => Number(b.name.toLowerCase() === search) - Number(a.name.toLowerCase() === search));
  const index = Math.min(active, Math.max(0, results.length - 1));
  const [position, setPosition] = useState<React.CSSProperties>();
  useLayoutEffect(() => {
    if (!open || !input.current) return;
    const place = () => {
      if (!input.current) return;
      const rect = input.current.getBoundingClientRect();
      const above = rect.top - 8;
      const below = innerHeight - rect.bottom - 8;
      const up = above >= 260 || above >= below;
      setPosition({
        left: Math.max(4, rect.left),
        width: Math.min(rect.width, innerWidth - 8),
        maxHeight: Math.min(480, Math.max(60, up ? above : below)),
        ...(up ? { bottom: innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
      });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, input]);

  useLayoutEffect(() => {
    if (input.current?.value === text && restore.current !== null) {
      input.current?.focus();
      input.current?.setSelectionRange(restore.current, restore.current);
      restore.current = null;
    }
  }, [input, text]);
  useLayoutEffect(() => {
    if (open) document.getElementById(listId + '-' + index)?.scrollIntoView({ block: 'nearest' });
  }, [open, listId, index]);
  function choose(i: number, quick = false) {
    const item = results[i];
    if (!item || cursor === null || fragment === undefined) return;
    const end = full?.length ?? cursor;
    const start = end - fragment.length;
    const remaining = text.slice(0, start) + text.slice(end);
    if (!item.run) {
      // 工具按名称取正文。明确改选同名项时只保留刚选的来源。
      const different = selected.filter(
        (key) => (hostSkillName(key) ?? all.find((s) => s.id === key)?.name) !== item.name,
      );
      select([...different, item.id]);
      restore.current = start;
    }
    if (!item.run || item.run(remaining, quick)) setText(remaining);
    close();
    setActive(0);
  }
  function close() {
    showSkills(false);
    setCursor(null);
  }
  // 菜单渲染在 body 下。输入框与菜单间切换焦点时保留光标、筛选和草稿。
  function onBlur({ relatedTarget }: React.FocusEvent) {
    if (relatedTarget === input.current || (relatedTarget instanceof Node && popup.current?.contains(relatedTarget)))
      return;
    close();
  }
  function actionKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    const backToInput = e.currentTarget === save.current ? e.shiftKey : !e.shiftKey;
    if (e.key === 'Escape') close();
    else if (e.key !== 'Tab' || !backToInput) return;
    e.preventDefault();
    input.current?.focus();
  }
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return true;
    if (!open) return false;
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey) {
      const action = e.shiftKey ? (reload.current ?? refresh.current) : save.current;
      if (action && !action.disabled) {
        e.preventDefault();
        action.focus();
        return true;
      }
    }
    if (e.key === 'Escape') {
      close();
      e.preventDefault();
      return true;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (results.length) setActive((index + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
      e.preventDefault();
      return true;
    }
    const mod = UI_PLATFORM === Platform.Darwin ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (e.key === 'Enter' && mod && !e.shiftKey && !e.altKey && results.length) {
      choose(index, true);
      e.preventDefault();
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.ctrlKey && !e.metaKey && results.length) {
      choose(index);
      e.preventDefault();
      return true;
    }
    return false;
  }
  function sync(element: HTMLTextAreaElement) {
    setActive(0);
    setCursor(element.selectionStart === element.selectionEnd ? element.selectionStart : null);
  }
  const panel = enabled && (
    <div className={styles.anchor}>
      {open &&
        createPortal(
          <div ref={popup} className={styles.menu} style={position}>
            <div className={styles.heading}>
              {leading ? CMD.title : C.title + ' · ' + C.pickForMessage}
              <small>{results[index]?.host ? C.hostKeys : leading ? CMD.keys : C.slashKeys}</small>
            </div>
            {library.isError || catalog.isError ? <ErrorState error={library.error ?? catalog.error} /> : null}
            {host.isError || results.some((item) => item.host) ? (
              <div className={styles.hostStatus}>
                <span>{host.isError ? C.hostLoadFailed : C.hostCurrent}</span>
                <button
                  type="button"
                  ref={refresh}
                  onBlur={onBlur}
                  aria-keyshortcuts="Shift+Tab"
                  onKeyDown={actionKeyDown}
                  disabled={host.isFetching}
                  aria-label={C.refreshHost}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    input.current?.focus();
                    void host.refetch();
                  }}
                >
                  {host.isError ? COMMON_COPY.retry : C.refresh}
                </button>
              </div>
            ) : null}
            {preview.isError && <PackageError error={preview.error} />}
            {leading?.error ? <ErrorState error={leading.error} /> : null}
            {leading && (leading.failure || !!leading.error) && (
              <div className={styles.hostStatus}>
                <span>{leading.failure}</span>
                <button
                  type="button"
                  ref={reload}
                  onBlur={onBlur}
                  onKeyDown={actionKeyDown}
                  disabled={leading.refreshing}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    input.current?.focus();
                    leading.refresh();
                  }}
                >
                  {CMD.refresh}
                </button>
              </div>
            )}
            <div id={listId} role="listbox" aria-label={leading ? CMD.title : C.pick}>
              {results.map((s, i) => (
                <div key={s.id}>
                  {s.group !== results[i - 1]?.group && <div className={styles.heading}>{s.group}</div>}
                  <div className={styles.choice}>
                    <button
                      type="button"
                      role="option"
                      id={listId + '-' + i}
                      aria-selected={i === index}
                      tabIndex={-1}
                      onMouseDown={(e) => e.preventDefault()}
                      onPointerMove={() => setActive(i)}
                      onClick={() => choose(i)}
                    >
                      <strong>{s.title}</strong>
                      <span>{s.description}</span>
                      {s.host && <small>{C.useHost}</small>}
                    </button>
                    {s.host && (
                      <button
                        type="button"
                        ref={i === index ? save : undefined}
                        onBlur={onBlur}
                        tabIndex={i === index ? 0 : -1}
                        aria-keyshortcuts={i === index ? 'Tab' : undefined}
                        onKeyDown={actionKeyDown}
                        className={styles.save}
                        disabled={preview.isPending}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          input.current?.focus();
                          preview.mutate(s.name);
                        }}
                      >
                        {C.saveHost}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            {atLimit ? (
              <p>{C.limit(SKILL_SELECTION_MAX)}</p>
            ) : (
              !results.length && (
                <p>
                  {leading?.pending || host.isPending || library.isPending || catalog.isPending
                    ? C.loading
                    : C.noMatches}
                </p>
              )
            )}
          </div>,
          document.body,
        )}
      {preview.data && (
        <SkillEditor
          draft={{ ...preview.data, title: C.saveHost }}
          library={library.data ?? []}
          onClose={() => preview.reset()}
          onCloseAutoFocus={(event) => {
            // 弹窗的原触发按钮随菜单卸载，保存和取消后都回到原输入框。
            event.preventDefault();
            input.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {selected.length > 0 && (
        <div className="row wrap">
          {selected.map((id) => (
            <button
              key={id}
              type="button"
              className="chip"
              onClick={() => select(selected.filter((s) => s !== id))}
              aria-label={C.remove(label(id))}
            >
              {label(id)} ×
            </button>
          ))}
        </div>
      )}
    </div>
  );
  return {
    panel,
    commandWithArguments: !!full,
    openSkills() {
      const el = input.current;
      if (!el) return;
      el.focus();
      setCursor(el.selectionStart);
      setActive(0);
      showSkills(true);
    },
    keyDown,
    sync,
    props: {
      'aria-autocomplete': 'list' as const,
      'aria-controls': open ? listId : undefined,
      'aria-activedescendant': open && results.length ? listId + '-' + index : undefined,
      onClick: (e: React.MouseEvent<HTMLTextAreaElement>) => sync(e.currentTarget),
      onKeyUp: (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) sync(e.currentTarget);
      },
      onBlur,
    },
  };
}
