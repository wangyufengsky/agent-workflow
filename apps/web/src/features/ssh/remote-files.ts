import { browseSshOp, type SshFilePage, type SshServerDTO } from '@aw/shared';
import { callOperation } from '../../api/client.ts';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { createDraftList } from '../../state/use-text-draft.ts';

export type TextPage = Extract<SshFilePage, { kind: 'text' }> & { version: string };
export type Document = {
  base: TextPage;
  value: string;
  conflict?: string | undefined;
  view: 'text' | 'diff';
  saved?: boolean;
};
export type Location = {
  path: string;
  directory: boolean;
  cursor?: number;
  previous?: number[];
  operation?: string | undefined;
};
const useDocuments = createDraftList<Document>();
export const useLocations = createDraftList<Location>();
export const fileScope = (server: SshServerDTO, id?: string) =>
  JSON.stringify([id, server.id, server.username, server.host, server.port]);
export function fullPage(page?: SshFilePage): page is TextPage {
  return (
    page?.kind === 'text' &&
    !!page.version &&
    page.next === null &&
    new TextEncoder().encode(page.text).length === page.size
  );
}
export function remoteFile(server: SshServerDTO, conversationId: string | undefined, path: string) {
  return callOperation(browseSshOp, {
    id: server.id,
    connectionId: server.connectionId ?? '',
    conversationId,
    path,
    fullText: true,
    directory: false,
  });
}
/** 每个对话、账号和目标一组未保存草稿。列表首项是本台机器正在编辑的路径。 */
export function useRemoteFiles(server: SshServerDTO, conversationId?: string) {
  const scope = fileScope(server, conversationId);
  const [docs, set] = useDocuments(scope);
  function open(base: TextPage) {
    set((list) => {
      let doc = list.find((d) => d.base.path === base.path);
      if (!doc || doc.base.version !== base.version) {
        doc =
          doc && doc.value !== doc.base.text
            ? { base, value: doc.value, view: 'diff', conflict: C.conflict }
            : { base, value: base.text, view: 'text' };
      }
      return [doc, ...list.filter((d) => d.base.path !== base.path)];
    });
  }
  function update(doc: Document, patch: Partial<Document>) {
    set((list) =>
      list.map((d) =>
        d.base.path === doc.base.path && d.base.version === doc.base.version && d.value === doc.value
          ? { ...d, ...patch }
          : d,
      ),
    );
  }
  function close(path: string) {
    set((list) => list.filter((d) => d.base.path !== path));
  }
  return { scope, docs, open, update, close };
}
export type RemoteFiles = ReturnType<typeof useRemoteFiles>;
export function remoteCitation(
  server: SshServerDTO,
  path: string,
  content: string,
  lines?: { from: number; to: number },
  draft = false,
) {
  const selection = lines
    ? content
        .split(/\r?\n/)
        .slice(lines.from - 1, lines.to)
        .join('\n')
    : content;
  const header = [C.fileCitation(C.location(server), path), draft && C.draft, lines && C.lines(lines.from, lines.to)]
    .filter(Boolean)
    .join(' · ');
  const name = [server.environment || server.name, path.split('/').at(-1)].join(' · ');
  return new File([header, '\n', selection], C.previewName(name), { type: 'text/plain' });
}
