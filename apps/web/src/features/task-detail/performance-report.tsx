import type { PerformanceDiagnosis } from '@aw/shared';
import { PERFORMANCE_COPY as C } from '../../copy/tasks.ts';
import styles from './task-page.module.css';

function Statements({ statements }: { statements: readonly string[] }) {
  return (
    <ul>
      {[...new Set(statements)].map((statement) => (
        <li key={statement}>{statement}</li>
      ))}
    </ul>
  );
}

export function PerformanceReport({ diagnosis }: { diagnosis: PerformanceDiagnosis }) {
  return (
    <section className={styles.block}>
      <h3 className="sec-t">{C.causes}</h3>
      {diagnosis.candidates.length === 0 && <p className="hint">{C.noCandidates}</p>}
      {diagnosis.candidates.map((candidate) => (
        <article key={JSON.stringify(candidate)}>
          <h4>{candidate.cause}</h4>
          <p className="label">{C.evidence}</p>
          <Statements statements={candidate.evidence} />
          {candidate.alternatives.length > 0 && (
            <>
              <p className="label">{C.alternatives}</p>
              <Statements statements={candidate.alternatives} />
            </>
          )}
        </article>
      ))}
      {diagnosis.additionalData.length > 0 && (
        <>
          <h3 className="sec-t">{C.additionalData}</h3>
          <Statements statements={diagnosis.additionalData} />
        </>
      )}
      {diagnosis.experiments !== undefined && diagnosis.experiments.length > 0 && (
        <>
          <h3 className="sec-t">{C.experiments}</h3>
          <Statements statements={diagnosis.experiments} />
        </>
      )}
    </section>
  );
}
