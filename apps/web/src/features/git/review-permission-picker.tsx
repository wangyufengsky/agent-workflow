import type { GitReviewDTO } from '@aw/shared';
import { ErrorState } from '../../components/error-state.tsx';
import { PermissionPicker } from '../permissions/permission-picker.tsx';
import { useSetGitReviewPermissionMode } from './git.queries.ts';

export function ReviewPermissionPicker({ review }: { review: Pick<GitReviewDTO, 'id' | 'permissionMode'> }) {
  const update = useSetGitReviewPermissionMode(review.id);
  return (
    <>
      <PermissionPicker
        scope="review"
        value={review.permissionMode}
        disabled={update.isPending}
        onChange={(mode) => update.mutate(mode)}
      />
      {update.isError && <ErrorState error={update.error} />}
    </>
  );
}
