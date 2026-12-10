import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { PERFORMANCE_COPY as C } from '../../copy/tasks.ts';
import { useReverifyPerformance } from '../tasks/tasks.queries.ts';

export function PerformanceReverify({ id, paths }: { id: string; paths: string[] }) {
  const [open, setOpen] = useState(false);
  const [added, setAdded] = useState('');
  const reverify = useReverifyPerformance();
  return (
    <>
      <Button size="sm" icon="refresh" onClick={() => setOpen(true)}>
        {C.reverify}
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={C.reverify}
        footer={
          <Button
            variant="primary"
            pending={reverify.isPending}
            onClick={() => {
              const paths = added
                .split('\n')
                .map((path) => path.trim())
                .filter(Boolean);
              reverify.mutate(
                { id, ...(paths.length === 0 ? {} : { paths }) },
                {
                  onSuccess: () => {
                    setOpen(false);
                    setAdded('');
                  },
                },
              );
            }}
          >
            {C.reverify}
          </Button>
        }
      >
        <div className="col">
          <p className="hint">{C.keptScope}</p>
          <p className="hint">{C.gitChanges}</p>
          <ul>
            {paths.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
          <label className="col">
            <span className="label">{C.widen}</span>
            <textarea
              className="textarea mono"
              rows={3}
              value={added}
              onChange={(event) => setAdded(event.target.value)}
            />
          </label>
          {reverify.isError && <ErrorState error={reverify.error} />}
        </div>
      </Dialog>
    </>
  );
}
