import { createPatch } from 'diff';
import { useMemo } from 'react';
import { DiffView } from '../../components/diff/diff-view.tsx';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import s from './command.module.css';

export function RemoteDiff({
  path,
  before,
  after,
  from = C.current,
  to = C.proposed,
  split = false,
}: {
  path: string;
  before: string;
  after: string;
  from?: string;
  to?: string;
  split?: boolean;
}) {
  const file = useMemo(() => ({ path, diff: createPatch(path, before, after) }), [path, before, after]);
  return (
    <div className={s.remoteDiff} data-testid="ssh-diff">
      <div className={s.diffTargets}>
        <span>− {from}</span>
        <span>＋ {to}</span>
      </div>
      {before === after ? (
        <p className="hint">{C.same}</p>
      ) : (
        <DiffView mode={split ? 'split' : 'unified'} file={file} />
      )}
    </div>
  );
}
