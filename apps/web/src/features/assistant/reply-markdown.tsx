import { EntityKind } from '@aw/shared';
import { useNavigate } from '@tanstack/react-router';
import { memo, type ReactNode, useId, useMemo } from 'react';
import type { Components } from 'react-markdown';
import { ROUTES } from '../../app/routes.ts';
import { ExternalLink } from '../../components/external-link.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { KNOWLEDGE_COPY } from '../../copy/knowledge.ts';
import { WORKBENCH_COPY as C } from '../../copy/workbench.ts';
import { openBrowserUrl } from '../browser/browser.page.tsx';
import styles from './assistant.module.css';
import { FileLink, useMessageLinks } from './conversation-links.tsx';
import { ConversationLinkCard, DeckLinkCard, EntityLinkCard, KnowledgeLinkCard } from './entity-link-card.tsx';
import { followAssistant } from './handoff.ts';
import { AppLink, type InlineLink } from './link-card.tsx';
import { isWebUrl, linkParts, messageLinks, replyTarget } from './message-links.ts';
import { TaskLinkCard } from './task-link-card.tsx';
import { openPanel } from './workspace-state.ts';

function InAppLink(link: InlineLink) {
  const { href, children } = link;
  const target = replyTarget(href, typeof children === 'string' ? children : undefined);
  if (!target) return <AppLink {...link} />;
  switch (target.kind) {
    case 'citation':
      return (
        <AppLink href={href} className={styles.cite} aria-label={KNOWLEDGE_COPY.citationMark(Number(target.number))}>
          {target.number}
        </AppLink>
      );
    case EntityKind.Task:
      return <TaskLinkCard link={link} id={target.id} nodeId={target.nodeId} />;
    case EntityKind.KnowledgeConversation:
      return <KnowledgeLinkCard link={link} target={target} />;
    case EntityKind.Deck:
      return <DeckLinkCard link={link} target={target} />;
    case 'conversation':
      return <ConversationLinkCard link={link} id={target.id} />;
    default:
      return <EntityLinkCard link={link} target={target} />;
  }
}

function BrowserLink({ href, children }: { href: string; children: ReactNode }) {
  const navigate = useNavigate();
  const menu = useId();
  const { id } = useMessageLinks();
  if (!isWebUrl(href))
    return href.startsWith('mailto:') ? <ExternalLink href={href}>{children}</ExternalLink> : children;
  if (!window.aw?.browser || window.location.pathname === '/companion')
    return <ExternalLink href={href}>{children}</ExternalLink>;
  return (
    <>
      <a
        className={styles.browserLink}
        title={href}
        aria-description={C.openBrowser}
        href={href}
        onClick={(e) => {
          e.preventDefault();
          openBrowserUrl(href);
          if (id && window.location.pathname === ROUTES.home) openPanel(id, 'browser');
          else followAssistant(() => navigate({ to: ROUTES.browser }));
        }}
      >
        {children}
      </a>
      <button type="button" className={styles.browserOptions} aria-label={C.browserMenu} popoverTarget={menu}>
        ▾
      </button>
      <span id={menu} popover="auto" className={styles.linkMenu}>
        <ExternalLink href={href}>{C.systemBrowser}</ExternalLink>
      </span>
    </>
  );
}

const components: Components = {
  a: ({ node, href, children }) => {
    const file = node?.properties.dataFile;
    if (typeof file === 'string') return <FileLink name={file}>{children}</FileLink>;
    if (!href) return children;
    return href.startsWith('/') && !href.startsWith('//') ? (
      <InAppLink href={href}>{children}</InAppLink>
    ) : (
      <BrowserLink href={href}>{children}</BrowserLink>
    );
  },
};

/** 会话文件可能晚于消息到达。文件名变成链接时，折叠预览也要更新可聚焦范围。 */
export function useMessageText(text: string) {
  const { index } = useMessageLinks();
  return useMemo(() => {
    let offset = 0;
    return linkParts(text, index).map(({ kind, value }) => {
      offset += value.length;
      if (kind === 'web')
        return (
          <BrowserLink key={offset} href={value}>
            {value}
          </BrowserLink>
        );
      if (kind === 'file')
        return (
          <FileLink key={offset} name={value}>
            {value}
          </FileLink>
        );
      return value;
    });
  }, [text, index]);
}

export const ReplyMarkdown = memo(function ReplyMarkdown({ source }: { source: string }) {
  const { index } = useMessageLinks();
  return <Markdown source={source} components={components} rehypePlugins={[messageLinks(index)]} />;
});
