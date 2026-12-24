import { builtinSkillId, type DevelopmentAgentDTO, DevelopmentRole, SKILL_SELECTION_MAX } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { type KeyboardEvent, type RefObject, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMAND_COPY as CMD } from '../../copy/commands.ts';
import { BUILTIN_SKILL_COPY, SKILLS_COPY as C } from '../../copy/skills.ts';
import { skillCatalogQuery, skillsQuery } from './skills.queries.ts';
import styles from './slash-skills.module.css';

type Choice = {
  id: string;
  name: string;
  title: string;
  description: string;
  group: string;
  run?: (remaining: string) => boolean;
};
type Commands = { items: Choice[]; pending: boolean; error: unknown };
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
  agent?: DevelopmentAgentDTO,
) {
  const [manual, showSkills] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null),
    [active, setActive] = useState(0);
  const listId = useId(),
    restore = useRef<number | null>(null);
  const before = text.slice(0, cursor ?? 0);
  const inCode =
    before.split(/```|~~~/u).length % 2 === 0 || before.slice(before.lastIndexOf('\n') + 1).split('`').length % 2 === 0;
  const fragment = manual
    ? ''
    : enabled && !inCode && cursor !== null && !/\S/u.test(text[cursor] ?? '')
      ? text.slice(0, cursor).match(/(?:^|\s)(\/[^/\s]*)$/u)?.[1]
      : undefined;
  const open = fragment !== undefined;
  const library = useQuery({ ...skillsQuery, enabled: open || selected.length > 0 });
  const catalog = useQuery({ ...skillCatalogQuery, enabled: open || selected.length > 0 });
  const user = (library.data ?? [])
    .filter((s) => s.assistantEnabled && (s.projectId === undefined || s.projectId === projectId))
    .map((s) => ({ id: s.id, name: s.name, title: s.name, description: s.description }));
  const builtin = (catalog.data?.builtin ?? [])
    .filter((s) => s.assistantEnabled)
    .map((s) => {
      const details = BUILTIN_SKILL_COPY[s.name];
      const copy = agent && agent.role !== DevelopmentRole.Build ? (details?.readOnly ?? details) : details;
      return {
        id: builtinSkillId(s.name),
        name: s.name,
        title: copy?.title ?? s.name,
        description: copy?.description ?? s.description,
      };
    });
  const available = (name: string) => agent?.builtinSkillNames?.includes(name) ?? true;
  const all = [...user, ...builtin.filter((s) => available(s.name))];
  const label = (id: string) => {
    const original = builtin.find((s) => s.id === id);
    if (original && !available(original.name)) return C.unavailableForRole(original.title);
    return all.find((s) => s.id === id)?.title ?? id;
  };
  const search = fragment?.slice(1).toLowerCase() ?? '';
  const atLimit = selected.length >= SKILL_SELECTION_MAX;
  const leading = !manual && commands && before.trimStart() === fragment ? commands : undefined;
  const skills: Choice[] = atLimit
    ? []
    : all.filter((s) => !selected.includes(s.id)).map((s) => ({ ...s, group: CMD.skill }));
  const items = leading?.items ?? [];
  const results = [
    ...items.filter((i) => i.group === CMD.builtin),
    ...skills,
    ...items.filter((i) => i.group !== CMD.builtin),
  ]
    .filter((s) => matches(s.name, search) || matches(s.title, search) || s.description.toLowerCase().includes(search))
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
  function choose(i: number) {
    const item = results[i];
    if (!item || cursor === null || fragment === undefined) return;
    const start = cursor - fragment.length;
    const remaining = text.slice(0, start) + text.slice(cursor);
    if (!item.run) {
      select([...selected, item.id]);
      restore.current = start;
    }
    if (!item.run || item.run(remaining)) setText(remaining);
    showSkills(false);
    setCursor(null);
    setActive(0);
  }
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return true;
    if (!open) return false;
    if (e.key === 'Escape') {
      showSkills(false);
      setCursor(null);
      e.preventDefault();
      return true;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (results.length) setActive((index + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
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
          <div className={styles.menu} style={position}>
            <div className={styles.heading}>
              {leading ? CMD.title : C.pickForMessage}
              <small>{leading ? CMD.keys : C.slashKeys}</small>
            </div>
            {library.isError || catalog.isError ? <ErrorState error={library.error ?? catalog.error} /> : null}
            {leading?.error ? <ErrorState error={leading.error} /> : null}
            <div id={listId} role="listbox" aria-label={leading ? CMD.title : C.pick}>
              {results.map((s, i) => (
                <div key={s.id}>
                  {leading && s.group !== results[i - 1]?.group && <div className={styles.heading}>{s.group}</div>}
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
                  </button>
                </div>
              ))}
            </div>
            {atLimit ? (
              <p>{C.limit(SKILL_SELECTION_MAX)}</p>
            ) : (
              !results.length && (
                <p>{leading?.pending || library.isPending || catalog.isPending ? C.loading : C.noMatches}</p>
              )
            )}
          </div>,
          document.body,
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
      onBlur: () => {
        showSkills(false);
        setCursor(null);
      },
    },
  };
}
