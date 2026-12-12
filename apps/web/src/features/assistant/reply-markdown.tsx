import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, useId } from 'react';
import type { Components } from 'react-markdown';
import { ROUTES } from '../../app/routes.ts';
import { ExternalLink } from '../../components/external-link.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { KNOWLEDGE_COPY } from '../../copy/knowledge.ts';
import { WORKBENCH_COPY as C } from '../../copy/workbench.ts';
import { openBrowserUrl } from '../browser/browser.page.tsx';
import styles from './assistant.module.css';
import { followAssistant } from './handoff.ts';

/** A knowledge answer cites as `[[n]](link)` (18 §4a): the mark reads as a small numbered chip. */
const CITATION = /^\[(\d+)\]$/;

/** A link to a page of the app (a knowledge answer's citations and conversation, 18 §4a): opens beside the panel. */
function InAppLink({ href, children }: { href: string; children: ReactNode }) {
  const navigate = useNavigate();
  const citation = typeof children === 'string' ? CITATION.exec(children)?.[1] : undefined;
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
  if (!/^https?:\/\//i.test(href) || window.location.pathname === '/companion')
    return <ExternalLink href={href}>{children}</ExternalLink>;
  return (
    <>
      <button
        type="button"
        className={styles.browserLink}
        popoverTarget={menu}
        title={href}
        aria-description={C.browserMenu}
      >
        {children}
      </button>
      <span id={menu} popover="auto" className={styles.linkMenu}>
        <button
          type="button"
          className={styles.menuItem}
          onClick={() => {
            document.getElementById(menu)?.hidePopover();
            openBrowserUrl(href);
            followAssistant(() => navigate({ to: ROUTES.browser }));
          }}
        >
          {C.openBrowser}
        </button>
        <ExternalLink href={href}>{C.systemBrowser}</ExternalLink>
      </span>
    </>
  );
}

const components: Components = {
  a: ({ href, children }) => {
    if (href === undefined) return children;
    return href.startsWith('/') ? (
      <InAppLink href={href}>{children}</InAppLink>
    ) : (
      <BrowserLink href={href}>{children}</BrowserLink>
    );
  },
};

/** The assistant's Markdown: app paths navigate in the app (the panel stays open), other links open the browser. */
export function ReplyMarkdown({ source }: { source: string }) {
  return <Markdown source={source} components={components} />;
}
