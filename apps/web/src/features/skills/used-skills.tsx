import { ErrorCode, hostSkillName, type SkillRef } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { SKILLS_COPY as C } from '../../copy/skills.ts';
import { SkillFiles } from './skill-files.tsx';
import styles from './skills.module.css';
import { skillVersionQuery } from './skills.queries.ts';

function PublishedFiles({ skill }: { skill: SkillRef }) {
  const query = useQuery(skillVersionQuery(skill.id, skill.version));
  if (query.isPending) return <p className="hint">{C.loading}</p>;
  if (query.isError) {
    if (query.error instanceof ApiError && query.error.code === ErrorCode.SkillNotFound)
      return <p className="hint">{C.versionUnavailable}</p>;
    return <ErrorState error={query.error} />;
  }
  return (
    <>
      <p className="hint">
        {C.origin} · {query.data.origin ?? C.original}
      </p>
      <SkillFiles source={query.data.source} files={query.data.files} />
    </>
  );
}

export const versionName = ({ id, name, version }: SkillRef) =>
  hostSkillName(id) ? C.hostLabel(name) : `${name} · ${C.version(version)}`;

export function UsedSkills({ skills, label = C.used }: { skills: readonly SkillRef[]; label?: string }) {
  const [selected, setSelected] = useState<SkillRef>();
  return (
    <div className={`hint ${styles.used}`}>
      {label}
      {skills.map((item) =>
        hostSkillName(item.id) ? (
          <span className="mono" key={item.id} title={C.hostCurrent}>
            {versionName(item)}
          </span>
        ) : item.id.startsWith('builtin:') ? (
          <span className="mono" key={item.id} title={C.builtinReadOnly}>
            {versionName(item)}
          </span>
        ) : (
          <button type="button" className="mono" key={item.id} aria-haspopup="dialog" onClick={() => setSelected(item)}>
            {versionName(item)}
          </button>
        ),
      )}
      {selected && (
        <Dialog
          open
          title={versionName(selected)}
          description={C.viewVersion}
          onOpenChange={(open) => {
            if (!open) setSelected(undefined);
          }}
          footer={<Button onClick={() => setSelected(undefined)}>{COMMON_COPY.close}</Button>}
        >
          <PublishedFiles skill={selected} />
        </Dialog>
      )}
    </div>
  );
}
