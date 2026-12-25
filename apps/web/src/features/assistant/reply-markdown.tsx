import { useNavigate } from '@tanstack/react-router';
import { memo, type ReactNode, useId } from 'react';
import type { Components } from 'react-markdown';
import { ROUTES } from '../../app/routes.ts';
import { ExternalLink } from '../../components/external-link.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { KNOWLEDGE_COPY } from '../../copy/knowledge.ts';
import { WORKBENCH_COPY as C } from '../../copy/workbench.ts';
import { openBrowserUrl } from '../browser/browser.page.tsx';
import styles from './assistant.module.css';
import { FileLink, useMessageLinks } from './conversation-links.tsx';
import { followAssistant } from './handoff.ts';
import { isWebUrl, linkParts, messageLinks } from './message-links.ts';
import { TaskLinkCard } from './task-link-card.tsx';
import { openPanel } from './workspace-state.ts';

/** A knowledge answer cites as `[[n]](link)` (18 §4a): the mark reads as a small numbered chip. */
const CITATION = /^\[(\d+)\]$/;
const TASK_LINK = /^\/tasks\/([0-9a-fA-F-]+)$/;

/** A link to a page of the app (a knowledge answer's citations and conversation, 18 §4a): opens beside the panel. */
function InAppLink({ href, children }: { href: string; children: ReactNode }) {
  const navigate = useNavigate();
  const citation = typeof children === 'string' ? CITATION.exec(children)?.[1] : undefined;
  const taskId = citation === undefined ? TASK_LINK.exec(href)?.[1] : undefined;
  if (taskId !== undefined) {
    return (
      <TaskLinkCard href={href} taskId={taskId}>
        {children}
      </TaskLinkCard>
    );
  }
  return (
    <a
      href={href}
      className={citation === undefined ? undefined : styles.cite}
      aria-label={citation === undefined ? undefined : KNOWLEDGE_COPY.citationMark(Number(citation))}
      onClick={(e) => {
        e.preventDefault();
        followAssistant(() => navigate({ href }));
      }}
    >
      {citation ?? children}
    </a>
  );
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

export function MessageText({ text }: { text: string }) {
  const { index } = useMessageLinks();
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
}

export const ReplyMarkdown = memo(function ReplyMarkdown({ source }: { source: string }) {
  const { index } = useMessageLinks();
  return <Markdown source={source} components={components} rehypePlugins={[messageLinks(index)]} />;
});
