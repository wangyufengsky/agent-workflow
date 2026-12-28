import type { ReactNode } from 'react';
import { Icon } from '../../components/icon.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { STREAM_COPY } from '../../copy/attempts.ts';
import { QuoteButton } from './conversation-references.tsx';
import styles from './exploration-group.module.css';
import type { ExplorationGroupData } from './exploration-group.ts';

export function ExplorationGroup({ group, children }: { group: ExplorationGroupData; children: ReactNode }) {
  const hasFailed = group.failedCount > 0;
  const titleParts = [
    group.readCount > 0 ? C.exploreRead(group.readCount) : '',
    group.searchCount > 0 ? C.exploreSearch(group.searchCount) : '',
    group.commandCount > 0 ? C.exploreCommand(group.commandCount) : '',
  ].filter((part) => part !== '');
  const metaParts = [
    group.thoughtSeconds > 0 ? C.exploreThoughts(STREAM_COPY.duration(group.thoughtSeconds * 1000)) : '',
    group.autoAllowedCount > 0 ? C.exploreAuto(group.autoAllowedCount) : '',
  ].filter((part) => part !== '');

  return (
    <details
      className={styles.group}
      data-exploration
      data-failed={hasFailed || undefined}
      data-testid="exploration-group"
    >
      <summary className={styles.head}>
        <span className={styles.icon} aria-hidden="true">
          <Icon name={hasFailed ? 'alert' : 'layers'} size="sm" />
        </span>
        <span className={styles.title}>{titleParts.join(' · ')}</span>
        {metaParts.length > 0 && <span className={styles.meta}>{metaParts.join(' · ')}</span>}
        <span className={styles.right}>
          {hasFailed && <span className={styles.failed}>{C.exploreFailed(group.failedCount)}</span>}
          <QuoteButton
            citation={{
              kind: 'card',
              text: [...titleParts, ...metaParts, hasFailed && C.exploreFailed(group.failedCount)]
                .filter(Boolean)
                .join(' · '),
            }}
          />
          <span className={styles.chev} aria-hidden="true">
            <Icon name="chevRight" size="sm" />
          </span>
        </span>
      </summary>
      <div className={styles.body}>{children}</div>
    </details>
  );
}
