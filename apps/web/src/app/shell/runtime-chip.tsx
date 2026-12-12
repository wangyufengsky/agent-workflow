import { RuntimeStatus, STATUS_TONE } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { RUNTIME_STATUS_LABEL } from '../../copy/runtime.ts';
import { runtimeQuery } from '../../features/runtime/runtime.queries.ts';
import { ROUTES } from '../routes.ts';

export function runtimeRoute(status: RuntimeStatus) {
  return status === RuntimeStatus.NotInstalled || status === RuntimeStatus.VersionMismatch
    ? ROUTES.environment
    : ROUTES.runtime;
}

/** 订阅 runtime.updated 更新的真实查询，查看状态时不启动服务。 */
export function RuntimeChip() {
  const runtime = useQuery(runtimeQuery);
  if (runtime.isError) return <ErrorState error={runtime.error} onRetry={() => void runtime.refetch()} />;
  if (runtime.isPending) return <span className="hint grow">{COMMON_COPY.loading}</span>;
  const { status } = runtime.data;
  return (
    <Link to={runtimeRoute(status)} className="runtime-chip" data-testid="runtime-chip">
      <span className={`dot tone-${STATUS_TONE.runtime[status]}`} aria-hidden="true" />
      <span>{RUNTIME_STATUS_LABEL[status]}</span>
    </Link>
  );
}
