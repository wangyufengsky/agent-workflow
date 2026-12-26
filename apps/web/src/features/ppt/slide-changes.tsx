import { PPT_COPY as C } from '../../copy/ppt.ts';
import styles from './ppt.module.css';
import type { SlideDraftFields } from './slide-draft.ts';

const F = C.field;

/** 同版式只展示将被覆盖的当前值。换了版式则保留原输入供复制。 */
export function SlideChanges({ edited, latest }: { edited: SlideDraftFields; latest: SlideDraftFields | undefined }) {
  const source = latest ?? edited;
  const items: { label: string; value: string }[] = [];
  function add(label: string, value: string | null | undefined) {
    items.push({ label, value: value || C.emptyField });
  }
  if (edited.title !== undefined) add(F.title, source.title);
  if (edited.subtitle !== undefined) add(F.subtitle, source.subtitle);
  if (edited.bullets) add(F.bullets, source.bullets?.join('\n'));
  for (const side of ['left', 'right'] as const) {
    if (edited[side]?.heading !== undefined) add(F[side] + F.heading, source[side]?.heading);
    if (edited[side]?.bullets) add(F[side] + F.bullets, source[side]?.bullets?.join('\n'));
  }
  if (edited.cards) add(C.layouts.cards, source.cards?.map((c) => [c.heading, c.body].join('\n')).join('\n'));
  if (edited.steps)
    add(C.layouts.steps, source.steps?.map((s) => [s.label, s.detail].filter(Boolean).join('\n')).join('\n'));
  if (edited.stats) add(C.layouts.stats, source.stats?.map((s) => [s.value, s.label].join(' ')).join('\n'));
  if (edited.columns) add(F.columns, source.columns?.join('|'));
  if (edited.rows) add(F.rows, source.rows?.map((row) => row.join('|')).join('\n'));
  if (edited.language !== undefined) add(F.language, source.language);
  if (edited.code !== undefined) add(F.code, source.code);
  if (edited.caption !== undefined) add(F.caption, source.caption);
  if (edited.quote !== undefined) add(F.quote, source.quote);
  if (edited.attribution !== undefined) add(F.attribution, source.attribution);
  if (edited.notes !== undefined) add(C.notes, source.notes);
  return (
    <div className={styles.slideChanges} role="status">
      <strong>{latest ? C.pageChanged : C.layoutChanged}</strong>
      <div className={styles.changedFields}>
        {items.map(({ label, value }) => (
          <div key={label}>
            <div className="hint">{label}</div>
            <div>{value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
