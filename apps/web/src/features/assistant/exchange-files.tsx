import { GitTreeEntryType, SESSION_MAX_FILES, SESSION_SOURCE_CHARS } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { EXCHANGE_COPY as C } from '../../copy/continuity.ts';
import { gitTreeQuery } from '../git/git.queries.ts';
import s from './continuity.module.css';

export function ExchangeFiles({
  id,
  commit,
  paths,
  change,
}: {
  id: string;
  commit: string;
  paths: string[];
  change: (paths: string[]) => void;
}) {
  const [path, setPath] = useState('');
  const query = useQuery(gitTreeQuery(id, commit, path));
  return (
    <div className={s.stack}>
      <div className={s.wrap}>
        {path && (
          <Button size="sm" icon="chevLeft" onClick={() => setPath(path.split('/').slice(0, -1).join('/'))}>
            {C.parent}
          </Button>
        )}
        <span className={s.quiet}>/{path}</span>
      </div>
      {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
      <div className={s.picker}>
        {query.data?.map((f) => {
          if (f.name.startsWith('.') || f.symlink || f.type === GitTreeEntryType.Commit) return null;
          const picked = paths.includes(f.path);
          return (
            <div className={s.pick} key={f.path}>
              {f.type === GitTreeEntryType.Tree ? (
                <Button variant="ghost" icon="folder" size="sm" onClick={() => setPath(f.path)}>
                  {f.name}
                </Button>
              ) : (
                <label className={s.check}>
                  <input
                    type="checkbox"
                    checked={picked}
                    disabled={
                      !picked && (paths.length >= SESSION_MAX_FILES || !f.size || f.size > SESSION_SOURCE_CHARS * 4)
                    }
                    onChange={() => change(picked ? paths.filter((p) => p !== f.path) : [...paths, f.path])}
                  />
                  {f.name}
                </label>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
