import type { ErrorCode } from '@aw/shared';
import type { UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { ApiError } from '../../api/client.ts';

export type Presence =
  | { state: 'loading' }
  | { state: 'deleted' }
  | { state: 'present'; status?: ReactNode }
  | { state: 'error'; error: unknown };

/** 只有当前对象的不存在错误才意味着已删除，网络及其他错误要显示给用户。 */
export function byDetail(query: UseQueryResult, notFound: ErrorCode, status?: ReactNode): Presence {
  if (query.isError) {
    return query.error instanceof ApiError && query.error.code === notFound
      ? { state: 'deleted' }
      : { state: 'error', error: query.error };
  }
  return query.data === undefined
    ? { state: 'loading' }
    : { state: 'present', ...(status === undefined ? {} : { status }) };
}

export function byList<T>(query: UseQueryResult<T[]>, found: (item: T) => boolean): Presence {
  if (query.isError) return { state: 'error', error: query.error };
  if (query.data === undefined) return { state: 'loading' };
  return query.data.some(found) ? { state: 'present' } : { state: 'deleted' };
}
