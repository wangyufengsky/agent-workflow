import type { AttachmentFormat } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Icon } from '../../components/icon.tsx';
import { ATTACHMENTS_COPY as C } from '../../copy/attachments.ts';
import { AttachmentPreview } from './attachment-preview.tsx';
import { attachmentContentQuery } from './attachments.api.ts';
import styles from './attachments.module.css';
import { FileName } from './file-name.tsx';
import { isImageAttachment } from './use-attachment-draft.ts';

type Sent = { id: string; name: string; format?: AttachmentFormat | undefined };

/** Attachments already sent with a task or a message; each opens to show what the AI read. */
export function SentAttachments({ attachments }: { attachments: readonly Sent[] }) {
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
      {open !== undefined && <AttachmentPreview id={open.id} name={open.name} onClose={() => setOpen(undefined)} />}
    </>
  );
}

function SentFileAttachment({ attachment, onOpen }: { attachment: Sent; onOpen: (target: Sent) => void }) {
  return (
    <button
      type="button"
      className={styles.card}
      aria-label={C.open(attachment.name)}
      onClick={() => onOpen(attachment)}
    >
      <Icon name="file" size="sm" />
      <FileName name={attachment.name} />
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
