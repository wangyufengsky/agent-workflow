import { snapshotPersonalTabOp } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { PERSONAL_BROWSER_COPY as C } from '../../copy/browser.ts';
import { EVIDENCE_COPY } from '../../copy/browser-evidence.ts';
import styles from './browser.module.css';
import { EvidencePanel } from './personal-evidence.tsx';

export function SharePage({
  tabId,
  close,
  onShare,
}: {
  tabId: string;
  close: () => void;
  onShare: (text: string) => void;
}) {
  const [evidence, setEvidence] = useState(false);
  const [selection, setSelection] = useState(true);
  const snapshot = useQuery({
    queryKey: ['personal-snapshot', tabId, selection],
    queryFn: () => callOperation(snapshotPersonalTabOp, { tabId, selection }),
    gcTime: 0,
    staleTime: Infinity,
  });
  const result = snapshot.data;
  const body = result === undefined || !result.text.trim() ? '' : C.body(result.title, result.url, result.text);
  if (evidence) return <EvidencePanel tabId={tabId} mode="open" close={close} />;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={C.preview}
      description={C.shareHint}
      footer={
        <>
          <Button onClick={close}>{C.cancel}</Button>
          <Button
            variant="primary"
            disabled={!body}
            onClick={() => {
              close();
              onShare(body);
            }}
          >
            {C.insert}
          </Button>
        </>
      }
    >
      <div className="row">
        <Button
          size="sm"
          aria-pressed={selection}
          variant={selection ? 'primary' : 'secondary'}
          onClick={() => setSelection(true)}
        >
          {C.selection}
        </Button>
        <Button
          size="sm"
          aria-pressed={!selection}
          variant={!selection ? 'primary' : 'secondary'}
          onClick={() => setSelection(false)}
        >
          {C.page}
        </Button>
        <Button size="sm" onClick={() => setEvidence(true)}>
          {EVIDENCE_COPY.open}
        </Button>
      </div>
      {snapshot.isPending && <span className="spin" />}
      {snapshot.isError && <ErrorState error={snapshot.error} />}
      {result !== undefined && (
        <>
          {result.truncated && <p className="hint">{C.truncated}</p>}
          <p className={styles.preview}>{body || (selection ? C.noSelection : C.noText)}</p>
        </>
      )}
    </Dialog>
  );
}
