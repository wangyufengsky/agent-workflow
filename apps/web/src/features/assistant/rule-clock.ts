import { sessionRulesOp } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { rulesQuery } from './continuity.queries.ts';

// 草稿在本地同步计算，只校准服务端时间和时区。旧网络响应不会带回已过时的表单值。
export function useRuleClock(enabled = true, target?: { id: string; ruleId: string }) {
  const [tick, setTick] = useState(Date.now);
  const query = useQuery({
    queryKey: target ? [...rulesQuery(target.id).queryKey, target.ruleId] : ['assistant-rule-clock'],
    enabled,
    queryFn: async () => {
      const sent = Date.now();
      const { now, zone, items } = await callOperation(sessionRulesOp, target ?? { view: 'clock' });
      const received = Date.now();
      return { zone, item: items[0], offset: now - Math.floor((sent + received) / 2) };
    },
    refetchOnWindowFocus: 'always',
    staleTime: 5000,
    refetchInterval: 30000,
  });
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return { query, now: Math.max(query.dataUpdatedAt, tick) + (query.data?.offset ?? 0), zone: query.data?.zone };
}
