import { DevelopmentRole, delegationCallSchema } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { ErrorState } from '../../components/error-state.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DEVELOPMENT_COPY } from '../../copy/development.ts';
import { attachmentQuery } from '../attachments/attachments.api.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { UsedSkills } from '../skills/used-skills.tsx';
import { conversationsQuery } from './assistant.queries.ts';
import styles from './cards.module.css';

function Material({ id }: { id: string }) {
  const query = useQuery(attachmentQuery(id));
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return <span>{query.data?.name ?? COMMON_COPY.loading}</span>;
}
export function DelegationProposal({ input }: { input: Record<string, unknown> }) {
  const job = delegationCallSchema.parse(input);
  const parent = useQuery(conversationsQuery).data?.find((item) => item.id === job.id);
  const project = useQuery(projectsQuery).data?.find((p) => p.id === (job.targetProjectId ?? parent?.projectId));
  const { delegationSource: checkout } = job;
  const direct = checkout?.workspaceId === null;
  const role = Object.values(DevelopmentRole).find((role) => role === job.agentId);
  return (
    <dl className={styles.params}>
      <div className={styles.param}>
        <dt>{C.goal}</dt>
        <dd>{job.goal}</dd>
      </div>
      <div className={styles.param}>
        <dt>{C.expected}</dt>
        <dd>{job.expected}</dd>
      </div>
      <div className={styles.param}>
        <dt>{C.role}</dt>
        <dd>{role ? DEVELOPMENT_COPY.roles[role] : C.customAgent}</dd>
      </div>
      <div className={styles.param}>
        <dt>{C.location}</dt>
        <dd>
          {project?.name}
          {checkout ? (
            <>
              <p>{checkout.directory}</p>
              <p>
                {checkout.branch ?? C.detached} {checkout.head?.slice(0, 10)}
              </p>
              <p>{job.isolated ? C.separate : direct ? C.direct : C.shared}</p>
              {job.isolated && <p>{C.clean}</p>}
            </>
          ) : (
            <p>{C.sourceUnavailable}</p>
          )}
        </dd>
      </div>
      <div className={styles.param}>
        <dt>{C.access}</dt>
        <dd>{job.allowWrite ? (job.isolated ? C.write : direct ? C.directWrite : C.sharedWrite) : C.onlyRead}</dd>
      </div>
      {job.skills && (
        <div className={styles.param}>
          <dt>{C.delegatedSkills}</dt>
          <dd>
            <UsedSkills skills={job.skills} label="" />
          </dd>
        </div>
      )}
      {job.material && (
        <div className={styles.param}>
          <dt>{C.material}</dt>
          <dd>{job.material}</dd>
        </div>
      )}
      {job.attachmentIds?.map((id) => (
        <div className={styles.param} key={id}>
          <dt>{C.file}</dt>
          <dd>
            <Material id={id} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
