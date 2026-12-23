import { useQuery } from '@tanstack/react-query';
import { SESSION_COPY } from '../../copy/sessions.ts';
import { conversationsQuery } from './assistant.queries.ts';
import s from './development.module.css';

/** 子会话顶部已有父子面包屑与首条消息卡片；仅在主会话已删除时提示来源状态。 */
export function DelegationSource({ parentId }: { childId: string; parentId: string }) {
  const chats = useQuery(conversationsQuery);
  const parent = chats.data?.find((chat) => chat.id === parentId);
  if (!chats.data || parent) return null;
  return <div className={s.block}>{SESSION_COPY.parentRemoved}</div>;
}
