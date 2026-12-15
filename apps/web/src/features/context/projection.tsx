import type { ContextDetailDTO } from '@aw/shared';
import { WINDOW_COPY as W } from '../../copy/context-window.ts';
import s from './context.module.css';
import { SourceToggle } from './summary-source.tsx';

// 投影列表只遍历回执。即使原生会话后来追加、删改或归档，也不能把变化后的正文当作已发送内容。
export function Projection({ id, data }: { id: string | undefined; data: ContextDetailDTO }) {
  const request = data.lastSent?.window?.requestId;
  if (!request) return <p>{W.none}</p>;
  const rows = new Map(data.messages.map((m) => [m.id, m]));
  return (
    <>
      <h4>
        {W.projection} · {request}
      </h4>
      <small>{W.tool}</small>
      <ol className={s.references}>
        {data.projection?.map((p) => {
          const raw = p.kind === 'original' || p.kind === 'protected';
          const message = raw ? rows.get(p.messageId) : undefined;
          return (
            <li className={s.citation} key={[request, p.messageId, p.partId, p.start, p.kind].join('/')}>
              <b>{W.pieces[p.kind]}</b> {p.tool} {p.result && W.result[p.result]}{' '}
              <small>
                {p.messageId} {p.partId}
              </small>
              {p.start !== undefined && p.length !== undefined && <div>{W.range(p.start, p.start + p.length)}</div>}
              {(message?.redacted || (raw && !message) || p.source === false) && <p>{W.hidden}</p>}
              {id && p.source && p.partId && (
                <SourceToggle id={id} citation={{ messageId: p.messageId, partId: p.partId, offset: p.start }} />
              )}
            </li>
          );
        })}
      </ol>
    </>
  );
}
