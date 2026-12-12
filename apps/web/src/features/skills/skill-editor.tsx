import {
  createSkillOp,
  ErrorCode,
  type SaveSkill,
  type SkillFile,
  USER_SKILL_MAX_CHARS,
  type UserSkillDTO,
  updateSkillOp,
} from '@aw/shared';
import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SKILLS_COPY as C } from '../../copy/skills.ts';
import { SkillFiles } from './skill-files.tsx';
import { PackageError } from './skill-import.tsx';
import { skillVersionQuery } from './skills.queries.ts';

export type SkillDraft = SaveSkill & {
  id?: string;
  version?: number;
  name?: string;
  title: string;
  assistant?: boolean;
};
export const skillTemplate = '---\nname: my-skill\ndescription: \n---\n\n';

function changeList(before: SaveSkill | undefined, source: string, files: SkillFile[]) {
  const current = new Map(files.map((file) => [file.path, file.data]));
  current.set(C.source, source);
  const original = new Map(before?.files?.map((file) => [file.path, file.data]));
  if (before) original.set(C.source, before.source);
  return [...new Set([...original.keys(), ...current.keys()])]
    .filter((path) => original.get(path) !== current.get(path))
    .map((path) => ({
      path,
      change: !current.has(path) ? C.change.remove : original.has(path) ? C.change.edit : C.change.add,
    }));
}

export function SkillEditor({
  draft,
  library,
  onClose,
  onSaved,
}: {
  draft: SkillDraft;
  library: UserSkillDTO[];
  onClose(): void;
  onSaved(id: string): void;
}) {
  const [source, setSource] = useState(draft.source);
  const [files, setFiles] = useState(draft.files ?? []);
  const cache = useQueryClient();
  const [conflict, setConflict] = useState(draft.name);
  const existing = draft.id === undefined ? library.find((skill) => skill.name === conflict) : undefined;
  const queries = existing ? [skillVersionQuery(existing.id, existing.version)] : [];
  const [previous] = useQueries({ queries });
  const changes = changeList(draft.id ? draft : previous?.data, source, files);
  const save = useMutation({
    mutationFn: (update: boolean) => {
      const payload = { source, files, origin: draft.origin, projectId: draft.projectId };
      const target = update ? existing : draft;
      return target?.id === undefined
        ? callOperation(createSkillOp, payload)
        : callOperation(updateSkillOp, { ...payload, id: target.id, baseVersion: target.version });
    },
    onError: (error) => {
      if (
        error instanceof ApiError &&
        error.code === ErrorCode.SkillNameTaken &&
        typeof error.details?.name === 'string'
      )
        setConflict(error.details.name);
    },
    onSuccess: async ({ id }) => {
      await cache.invalidateQueries({ queryKey: queryKeys.skills });
      onSaved(id);
      onClose();
    },
  });
  const invalid = source.trim() === '' || source.length > USER_SKILL_MAX_CHARS;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose();
      }}
      title={draft.title}
      description={draft.assistant ? C.draftHint : C.sourceHint}
      footer={
        <>
          <Button onClick={onClose} disabled={save.isPending}>
            {C.cancel}
          </Button>
          {existing && existing.projectId === draft.projectId && (
            <Button
              disabled={invalid || !previous?.data || !changes.length}
              pending={save.isPending}
              onClick={() => save.mutate(true)}
            >
              {C.update}
            </Button>
          )}
          <Button variant="primary" onClick={() => save.mutate(false)} pending={save.isPending} disabled={invalid}>
            {C.save}
          </Button>
        </>
      }
    >
      {draft.origin && (
        <p className="hint">
          {C.origin} · {draft.origin} {draft.name && <> → {draft.name}</>}
        </p>
      )}
      {existing && (
        <p className="hint">
          {existing.projectId === draft.projectId
            ? C.conflictHint(existing.name, existing.version)
            : C.differentProject}
        </p>
      )}
      {previous?.isError && <ErrorState error={previous.error} />}
      <SkillFiles
        source={source}
        files={files}
        onSource={(text) => {
          setSource(text);
          if (save.isError) save.reset();
        }}
        onChange={setFiles}
      />
      <details open={Boolean(existing)}>
        <summary>
          {C.changeList} · {changes.length}
        </summary>
        {changes.map(({ path, change }) => (
          <div key={path} className="hint">
            {change} · {path}
          </div>
        ))}
      </details>
      {draft.origin && !draft.id && <p className="hint">{C.folderTrust}</p>}
      {source.length > USER_SKILL_MAX_CHARS && (
        <p role="alert" className="hint">
          {C.tooLong(USER_SKILL_MAX_CHARS)}
        </p>
      )}
      {save.isError && <PackageError error={save.error} />}
    </Dialog>
  );
}
