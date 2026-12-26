import type { DeckDTO, KnowledgeConversationDTO, TaskDetailDTO, WorkReference } from '@aw/shared';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '../../api/query-keys.ts';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { WorkbenchLink } from '../workbench/workbench-link.tsx';
import { allCollaborationsQuery } from './collaboration.queries.ts';
import { WorkMenu } from './work-menu.tsx';
import { useOpenWork, type Work, workSelection } from './work-navigation.ts';

// 历史定位按稳定 ID 打开。已载入的原件可补充页码或步骤名，消息列表不逐行取详情。
function labelOf(client: QueryClient, item: Work, ref: WorkReference) {
  const { id } = ref;
  const base = workSelection(item).label;
  if (ref.kind === 'deck' && ref.slideId) {
    const slide = client.getQueryData<DeckDTO>(queryKeys.deck(id))?.slides.find((p) => p.id === ref.slideId);
    return slide ? C.page(item.title, slide.seq) : `${base} · ${C.linkedPosition.deck}`;
  }
  if (ref.kind === 'knowledge_conversation' && ref.turnId) {
    const turn = client
      .getQueryData<KnowledgeConversationDTO>(queryKeys.knowledgeConversation(id))
      ?.turns.find((t) => t.id === ref.turnId);
    return C.answer(
      turn ? item.title : `${item.title} · ${C.linkedPosition.knowledge_conversation}`,
      turn?.seq,
      ref.cite,
    );
  }
  if (ref.kind === 'task' && ref.nodeId) {
    const node = client.getQueryData<TaskDetailDTO>(queryKeys.task(id))?.nodes.find((n) => n.id === ref.nodeId);
    return `${base} · ${node?.title ?? C.linkedPosition.task}`;
  }
  return base;
}

export function WorkLinks({ refs }: { refs: WorkReference[] }) {
  const client = useQueryClient();
  const all = useQuery({ ...allCollaborationsQuery, enabled: false });
  const open = useOpenWork();
  return (
    <div className="row wrap" data-testid="work-links">
      {refs.map((ref) => {
        const key = `${ref.kind}:${ref.id}`;
        if (ref.kind === 'todo' || ref.kind === 'note') return <WorkbenchLink key={key} record={ref} />;
        if (!all.data) return null;
        const item = all.data.items.find((item) => item.kind === ref.kind && item.id === ref.id);
        if (!item || item.kind === 'specialist')
          return (
            <span key={key} className="hint">
              {C.missingWork}
            </span>
          );
        const label = labelOf(client, item, ref);
        return (
          <span key={key} className="row" style={{ maxWidth: '100%', gap: 2 }}>
            <button className="chip ellipsis" type="button" title={label} onClick={() => open(item, { position: ref })}>
              {label}
            </button>
            <WorkMenu item={item} selection={{ ref, label }} />
          </span>
        );
      })}
    </div>
  );
}
