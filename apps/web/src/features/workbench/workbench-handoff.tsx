import {
  type AssistantConversationDTO,
  DevelopmentRole,
  DevelopmentWorkspaceStatus,
  type WorkbenchNoteDTO,
  type WorkbenchTodoDTO,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { prefillTextDraft } from '../../state/use-text-draft.ts';
import { conversationsQuery } from '../assistant/assistant.queries.ts';
import { assistantDraftId } from '../assistant/use-ask.ts';
import { addWorkReference, selectedWork, type WorkSelection } from '../assistant/workspace-state.ts';

// 定向面板使用原会话或项目草稿自己的输入区，不替换主页和通用助手选中的对话。
function prepare(
  projectId: string | null,
  text: string,
  selection?: WorkSelection,
  conversation?: AssistantConversationDTO,
) {
  const id = assistantDraftId(conversation, projectId);
  // 待办用现有指令即可。提炼记忆和定制模板需要在原有输入后补上具体请求。
  const append =
    !selection || (selection.ref.kind === 'note' && !selectedWork(id).some(({ ref }) => ref.kind === 'note'));
  if (selection) addWorkReference(id, selection);
  const continuation = conversation?.continuation;
  prefillTextDraft(
    `assistant:${id}`,
    text,
    append,
    continuation?.consumedAt === null ? (continuation.draftText ?? '') : '',
  );
  useUiStore.setState({
    assistantOpen: true,
    assistantRecipient: conversation ? { id } : { id, draftProjectId: projectId },
  });
}

export function prepareTemplate(prompt: string) {
  prepare(null, C.templateRequest(prompt));
}

export function prepareMemory(note: WorkbenchNoteDTO) {
  prepare(note.projectId, C.memoryRequest, {
    ref: { kind: 'note', id: note.id },
    label: `${C.noteReference} · ${C.noteName(note.title, note.content)}`,
  });
}

function prepareTodo(todo: WorkbenchTodoDTO, conversation?: AssistantConversationDTO) {
  prepare(
    todo.projectId,
    C.todoRequest,
    {
      ref: { kind: 'todo', id: todo.id },
      label: `${C.todoReference} · ${todo.title}`,
    },
    conversation,
  );
}

export function useTodoHandoff() {
  const conversations = useQuery(conversationsQuery);
  const [problem, setProblem] = useState<{ todo: WorkbenchTodoDTO; reason: string } | null>(null);
  function open(todo: WorkbenchTodoDTO) {
    if (!todo.linkedConversationId) return prepareTodo(todo);
    const linked = conversations.data?.find((c) => c.id === todo.linkedConversationId);
    if (!linked) setProblem({ todo, reason: C.targetMissing });
    else if (linked.archived) setProblem({ todo, reason: C.targetArchived });
    else if (linked.delegationParentId) setProblem({ todo, reason: C.targetRestricted });
    else if (linked.projectId !== todo.projectId) setProblem({ todo, reason: C.targetMismatch });
    else if (linked.workspace && linked.workspace.status !== DevelopmentWorkspaceStatus.Ready)
      setProblem({ todo, reason: C.targetWorkspaceUnavailable });
    else if (linked.workspace && !linked.workspace.trusted && linked.workspace.configSources.length > 0)
      setProblem({ todo, reason: C.targetWorkspaceUntrusted });
    else if (linked.workspace && linked.agent?.role !== DevelopmentRole.Build)
      setProblem({ todo, reason: C.targetRoleUnavailable });
    else prepareTodo(todo, linked);
  }
  return {
    open,
    ready: conversations.isSuccess,
    notice: conversations.error ? (
      <ErrorState error={conversations.error} onRetry={() => void conversations.refetch()} />
    ) : (
      problem && (
        <Dialog
          open
          title={C.targetUnavailable}
          description={problem.reason}
          onOpenChange={(value) => {
            if (!value) setProblem(null);
          }}
          footer={
            <>
              <Button onClick={() => setProblem(null)}>{C.cancel}</Button>
              <Button
                variant="primary"
                onClick={() => {
                  setProblem(null);
                  prepareTodo(problem.todo);
                }}
              >
                {C.newTarget}
              </Button>
            </>
          }
        />
      )
    ),
  };
}
