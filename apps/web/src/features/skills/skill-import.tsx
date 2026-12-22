import {
  discoverSkillsOp,
  type ProjectDTO,
  previewSkillOp,
  SKILL_PACKAGE_MAX_BYTES,
  SKILL_PACKAGE_MAX_FILES,
  type SkillImport,
  type SkillPackage,
  skillIssueSchema,
} from '@aw/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type ChangeEvent, useRef, useState } from 'react';
import { ApiError, callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SKILLS_COPY as C } from '../../copy/skills.ts';
import { readUpload } from './skill-files.tsx';
import styles from './skills.module.css';

export function PackageError({ error }: { error: unknown }) {
  const issue = error instanceof ApiError ? skillIssueSchema.safeParse(error.details).data : undefined;
  return <ErrorState error={error} message={issue && C.pathError(issue)} />;
}

export function SkillImportButtons({
  projects,
  onDraft,
}: {
  projects: ProjectDTO[];
  onDraft: (draft: SkillPackage & { title: string }) => void;
}) {
  const folder = useRef<HTMLInputElement>(null);
  const zip = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const [problem, setProblem] = useState<string>();
  const [candidates, setCandidates] = useState<SkillPackage[]>([]);
  const discovered = useQuery({
    queryKey: ['skills', 'discover', selected],
    enabled: open,
    queryFn: () => callOperation(discoverSkillsOp, selected ? { projectId: selected } : {}),
  });
  function choose(draft: SkillPackage) {
    setOpen(false);
    setCandidates([]);
    onDraft({ ...draft, title: C.importDraft });
  }
  const preview = useMutation({
    // 草稿接管资源后释放上传的 Base64 和预览副本，避免连续导入时留存多个大包。
    gcTime: 0,
    mutationFn: async (input: SkillImport) => callOperation(previewSkillOp, { input }),
    onSuccess: ({ items }) => {
      preview.reset();
      if (items.length === 1 && items[0]) choose(items[0]);
      else setCandidates(items);
    },
  });
  async function upload(event: ChangeEvent<HTMLInputElement>, archive: boolean) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    const first = files[0];
    if (!first) return;
    setProblem(undefined);
    preview.reset();
    if (files.length > SKILL_PACKAGE_MAX_FILES) {
      setProblem(C.tooManyFiles(files.length));
      return;
    }
    const bytes = files.reduce((sum, file) => sum + file.size, 0);
    if (bytes > SKILL_PACKAGE_MAX_BYTES) {
      setProblem(C.tooLarge(bytes, archive ? first.name : undefined));
      return;
    }
    try {
      if (archive) preview.mutate({ zip: await readUpload(first), filename: first.name });
      else
        preview.mutate({
          files: await Promise.all(
            files.map(async (file) => ({ path: file.webkitRelativePath, data: await readUpload(file) })),
          ),
        });
    } catch {
      setProblem(C.importFailed);
    }
  }
  const results = candidates.length > 0;
  const importing = preview.isPending;
  return (
    <>
      <Button disabled={importing} onClick={() => folder.current?.click()}>
        {C.folder}
      </Button>
      <input
        type="file"
        ref={folder}
        hidden
        multiple
        {...{ webkitdirectory: '' }}
        aria-label={C.folder}
        onChange={(e) => void upload(e, false)}
      />
      <Button disabled={importing} onClick={() => zip.current?.click()}>
        {C.archive}
      </Button>
      <input
        type="file"
        ref={zip}
        hidden
        accept=".zip,application/zip"
        aria-label={C.archive}
        onChange={(e) => void upload(e, true)}
      />
      <Button
        disabled={importing}
        onClick={() => {
          preview.reset();
          setProblem(undefined);
          setOpen(true);
        }}
      >
        {C.discover}
      </Button>
      {problem && (
        <p className="banner danger" role="alert">
          {problem}
        </p>
      )}
      {preview.isError && !open && <PackageError error={preview.error} />}
      {(open || results) && (
        <Dialog
          open
          title={results ? C.candidates : C.discover}
          description={C.discovered}
          onOpenChange={(shown) => {
            if (!shown) {
              preview.reset();
              setOpen(false);
              setCandidates([]);
            }
          }}
        >
          <div className={styles.resource}>
            {results ? (
              candidates.map((candidate) => (
                <div className={styles.candidate} key={candidate.origin}>
                  <strong>{candidate.name}</strong>
                  <span className="hint">{candidate.origin}</span>
                  <Button size="sm" onClick={() => choose(candidate)}>
                    {C.openDraft}
                  </Button>
                </div>
              ))
            ) : (
              <>
                <div className="row wrap">
                  <select
                    className="input grow"
                    aria-label={C.sourcePlace}
                    value={selected}
                    onChange={(e) => {
                      preview.reset();
                      setSelected(e.target.value);
                    }}
                  >
                    <option value="">{C.personal}</option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                  <Button size="sm" pending={discovered.isFetching} onClick={() => void discovered.refetch()}>
                    {C.refresh}
                  </Button>
                </div>
                {discovered.isError && <ErrorState error={discovered.error} />}
                {preview.isError && <PackageError error={preview.error} />}
                {discovered.data?.items.length === 0 && <p className="hint">{C.noMatches}</p>}
                {discovered.data?.items.map(({ name, description, location, projectId, conflict }) => (
                  <div className={styles.candidate} key={location}>
                    <strong>
                      {name} {conflict && <span className="chip">{C.conflict}</span>}
                    </strong>
                    <span className="hint">{location}</span>
                    <span>{description}</span>
                    <Button size="sm" disabled={importing} onClick={() => preview.mutate({ location, projectId })}>
                      {C.openDraft}
                    </Button>
                  </div>
                ))}
                {discovered.data?.issues.map((issue) => (
                  <p key={issue.path} className="hint">
                    {C.pathError(issue)}
                  </p>
                ))}
              </>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
