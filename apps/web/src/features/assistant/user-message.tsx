import { memo, useLayoutEffect, useRef } from 'react';
import { Icon } from '../../components/icon.tsx';
import { ASSISTANT_COPY as C } from '../../copy/assistant.ts';
import { SESSION_COPY } from '../../copy/sessions.ts';
import { useTextClamp } from '../stream/clamped-text.tsx';
import styles from './assistant.module.css';
import { useMessageText } from './reply-markdown.tsx';

const USER_MESSAGE_LINES = 20;

type Props = { text: string; onPreview: () => void; onToggle: () => void };

export const UserMessage = memo(function UserMessage({ text, onPreview, onToggle }: Props) {
  const content = useMessageText(text);
  const { open, paragraph, control } = useTextClamp(content, USER_MESSAGE_LINES);
  const foldable = control !== null;
  useLayoutEffect(() => {
    if (foldable) onPreview();
  }, [foldable, onPreview]);

  const previous = useRef(open);
  useLayoutEffect(() => {
    if (previous.current === open) return;
    previous.current = open;
    // 展开时保持阅读位置，收起时避免长文后面的回复把这条消息挤出视口。
    if (!open) paragraph.ref.current?.parentElement?.scrollIntoView({ block: 'nearest' });
    onToggle();
  }, [open, onToggle, paragraph.ref]);

  return (
    <div className={styles.user} data-testid="assistant-user-message">
      <p {...paragraph}>{content}</p>
      {control && (
        <button type="button" className={styles.userMore} {...control}>
          {open ? SESSION_COPY.less : C.showMore}
          <Icon name="chevDown" />
        </button>
      )}
    </div>
  );
});
