import { type AttachmentFormat, AttachmentSource } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Icon } from '../../components/icon.tsx';
import { ATTACHMENTS_COPY as C } from '../../copy/attachments.ts';
import { AttachmentPreview } from './attachment-preview.tsx';
import { attachmentContentQuery, attachmentQuery } from './attachments.api.ts';
import styles from './attachments.module.css';
import { FileName } from './file-name.tsx';
import { isImageAttachment } from './use-attachment-draft.ts';

type Sent = {
  id: string;
  name: string;
  format?: AttachmentFormat | undefined;
  source?: AttachmentSource | undefined;
  sizeBytes?: number | undefined;
};

/** Attachments already sent with a task or a message; each opens to show what the AI read. */
export function SentAttachments({
  attachments,
  onReselect,
}: {
  attachments: readonly Sent[];
  onReselect?: ((file: File, source: HTMLElement) => void) | undefined;
}) {
  const [open, setOpen] = useState<Sent>();
  return (
    <>
      <ul className={styles.list} aria-label={C.listLabel}>
        {attachments.map((a) => (
          <li key={a.id}>
            {isImageAttachment(a) ? (
              <SentImageAttachment attachment={a} onOpen={setOpen} />
            ) : (
              <SentFileAttachment attachment={a} onOpen={setOpen} />
            )}
          </li>
        ))}
      </ul>
      {open !== undefined && (
        <AttachmentPreview onReselect={onReselect} id={open.id} name={open.name} onClose={() => setOpen(undefined)} />
      )}
    </>
  );
}

function SentFileAttachment({ attachment, onOpen }: { attachment: Sent; onOpen: (target: Sent) => void }) {
  const local = attachment.source === AttachmentSource.LocalFile;
  const [requested, request] = useState(false);
  const detail = useQuery({ ...attachmentQuery(attachment.id), enabled: local && requested });
  const path = detail.data?.localPath;
  return (
    <button
      type="button"
      className={styles.card}
      onFocus={local ? () => request(true) : undefined}
      onPointerEnter={local ? () => request(true) : undefined}
      title={path}
      aria-description={path}
      aria-label={C.open(attachment.name)}
      onClick={() => onOpen(attachment)}
    >
      <Icon name="file" size="sm" />
      <FileName name={attachment.name} path={path} />
      {local && attachment.sizeBytes !== undefined && (
        <span className={styles.meta}>
          {C.size(attachment.sizeBytes)} · {C.localFile}
        </span>
      )}
    </button>
  );
}

function SentImageAttachment({ attachment, onOpen }: { attachment: Sent; onOpen: (target: Sent) => void }) {
  const [imgFailed, setImgFailed] = useState(false);
  const content = useQuery(attachmentContentQuery(attachment.id, true));

  if (content.isError || imgFailed) {
    return <SentFileAttachment attachment={attachment} onOpen={onOpen} />;
  }

  return (
    <button
      type="button"
      className={styles.sentThumb}
      aria-label={C.open(attachment.name)}
      title={attachment.name}
      onClick={() => onOpen(attachment)}
    >
      {content.data !== undefined ? (
        <img className={styles.sentThumbImg} src={content.data} alt="" onError={() => setImgFailed(true)} />
      ) : (
        <span className={styles.sentThumbPlaceholder} aria-hidden="true">
          <span className="spin" />
        </span>
      )}
      <span className={styles.sentThumbName} aria-hidden="true">
        <FileName name={attachment.name} />
      </span>
    </button>
  );
}
