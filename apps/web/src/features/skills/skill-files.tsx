/// <reference lib="esnext.typedarrays" />
import type { SkillFile } from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { saveBytes } from '../../app/save-file.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SKILLS_COPY as C } from '../../copy/skills.ts';
import styles from './skills.module.css';

export const encodeFile = (text: string) => new TextEncoder().encode(text).toBase64();
export const readUpload = async (file: File) => new Uint8Array(await file.arrayBuffer()).toBase64();

export function fileContent(data: string) {
  const bytes = Uint8Array.fromBase64(data);
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function FileTree({
  files,
  selected,
  select,
  prefix = '',
}: {
  files: SkillFile[];
  selected: string;
  select(path: string): void;
  prefix?: string;
}) {
  const folders = Map.groupBy(files, (file) => {
    const slash = file.path.indexOf('/', prefix.length);
    return slash < 0 ? '' : file.path.slice(0, slash + 1);
  });
  return (
    <div className={styles.tree}>
      {[...folders].map(([dir, children]) =>
        dir ? (
          <details key={dir} open>
            <summary>{dir.slice(prefix.length)}</summary>
            <FileTree files={children} prefix={dir} selected={selected} select={select} />
          </details>
        ) : (
          children.map(({ path }) => (
            <button key={path} type="button" title={path} aria-pressed={path === selected} onClick={() => select(path)}>
              {path.slice(prefix.length)}
            </button>
          ))
        ),
      )}
    </div>
  );
}

function Resource({
  file,
  files,
  onChange,
  select,
}: {
  file: SkillFile;
  files: SkillFile[];
  onChange?: ((files: SkillFile[]) => void) | undefined;
  select(path: string): void;
}) {
  const [path, setPath] = useState(file.path);
  const duplicate = path !== file.path && (files.some((item) => item.path === path) || path === C.source);
  const text = fileContent(file.data);
  const save = useMutation({
    mutationFn: () => saveBytes(file.path.slice(file.path.lastIndexOf('/') + 1), Uint8Array.fromBase64(file.data)),
  });
  const upload = useRef<HTMLInputElement>(null);
  const replace = useMutation({ mutationFn: readUpload, onSuccess: (data) => change({ ...file, data }) });
  function change(next: SkillFile) {
    if (onChange) onChange(files.map((item) => (item === file ? next : item)));
    select(next.path);
  }
  return (
    <div className={styles.resource}>
      {onChange && (
        <>
          <div className="row wrap">
            <input
              className="input grow"
              aria-label={C.filePath}
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
            <Button
              size="sm"
              disabled={duplicate || path === file.path || !path}
              onClick={() => change({ ...file, path })}
            >
              {C.rename}
            </Button>
          </div>
          {duplicate && (
            <p className="hint" role="alert">
              {C.duplicateFile}
            </p>
          )}
        </>
      )}
      {text === null ? (
        <p className="hint">{C.binary}</p>
      ) : onChange ? (
        <textarea
          className={`input ${styles.source}`}
          spellCheck={false}
          aria-label={file.path}
          value={text}
          onChange={(e) => change({ ...file, data: encodeFile(e.target.value) })}
        />
      ) : (
        <pre className={styles.markdown}>{text}</pre>
      )}
      <div className="row wrap">
        <Button size="sm" pending={save.isPending} onClick={() => save.mutate()}>
          {C.download}
        </Button>
        {onChange && (
          <>
            <Button size="sm" pending={replace.isPending} onClick={() => upload.current?.click()}>
              {C.replace}
            </Button>
            <input
              ref={upload}
              hidden
              type="file"
              aria-label={C.replace}
              onChange={(event) => {
                const selected = event.target.files?.[0];
                if (selected) replace.mutate(selected);
                event.target.value = '';
              }}
            />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                onChange(files.filter((item) => item !== file));
                select(C.source);
              }}
            >
              {C.removeFile}
            </Button>
          </>
        )}
      </div>
      {save.isError && <ErrorState error={save.error} />}
      {replace.isError && <ErrorState error={replace.error} message={C.importFailed} />}
    </div>
  );
}

export function SkillFiles({
  source,
  files,
  onChange,
  onSource,
}: {
  source: string;
  files: SkillFile[];
  onChange?: (files: SkillFile[]) => void;
  onSource?: (source: string) => void;
}) {
  const sourceId = useId();
  const [selected, select] = useState<string>(C.source);
  const [path, setPath] = useState('');
  const [adding, setAdding] = useState(false);
  const upload = useRef<HTMLInputElement>(null);
  const active = files.find((file) => file.path === selected);
  const duplicate = (name: string) => name === C.source || files.some((file) => file.path === name);
  function add(name: string, data: string) {
    if (onChange) onChange([...files, { path: name, data }]);
    select(name);
    setPath('');
    setAdding(false);
  }
  const read = useMutation({
    mutationFn: async (file: File) => ({ name: path || file.name, data: await readUpload(file) }),
    onSuccess: ({ name, data }) => {
      if (duplicate(name)) setPath(name);
      else add(name, data);
    },
  });
  return (
    <div className={styles.resource}>
      {files.length > 0 && (
        <FileTree files={[{ path: C.source, data: '' }, ...files]} selected={selected} select={select} />
      )}
      {active ? (
        <Resource key={active.path} file={active} files={files} onChange={onChange} select={select} />
      ) : onSource ? (
        <div className="field">
          <label className="label" htmlFor={sourceId}>
            {C.source}
          </label>
          <textarea
            id={sourceId}
            className={`input ${styles.source}`}
            value={source}
            onChange={(e) => onSource(e.target.value)}
            spellCheck={false}
          />
        </div>
      ) : (
        <pre className={styles.markdown}>{source}</pre>
      )}
      {onChange && (
        <>
          <Button size="sm" icon="plus" aria-expanded={adding} onClick={() => setAdding(!adding)}>
            {C.addFile}
          </Button>
          {adding && (
            <>
              <input
                className="input"
                placeholder={C.pathHint}
                aria-label={C.newFilePath}
                value={path}
                onChange={(e) => setPath(e.target.value)}
              />
              <div className="row wrap">
                <Button size="sm" disabled={!path || duplicate(path)} onClick={() => add(path, '')}>
                  {C.addText}
                </Button>
                <Button
                  size="sm"
                  pending={read.isPending}
                  disabled={duplicate(path)}
                  onClick={() => upload.current?.click()}
                >
                  {C.upload}
                </Button>
                <input
                  type="file"
                  hidden
                  ref={upload}
                  aria-label={C.upload}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) read.mutate(file);
                    event.target.value = '';
                  }}
                />
              </div>
              {duplicate(path) && (
                <p role="alert" className="hint">
                  {C.duplicateFile}
                </p>
              )}
              {read.isError && <ErrorState error={read.error} message={C.importFailed} />}
            </>
          )}
        </>
      )}
    </div>
  );
}
