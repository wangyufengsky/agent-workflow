import { randomUUID } from 'node:crypto';
import {
  AppError,
  type AssistantConversationDTO,
  type BrowserPolicy,
  type BrowserPortEvent,
  BrowserTabKind,
  ErrorCode,
  type PersonalAccess,
  SiteAccess,
  type setPersonalAccessOp,
} from '@aw/shared';
import type { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import type { SettingsService } from '../settings/index.ts';
import type { createBrowserControl } from './browser.control.ts';
import { redact } from './browser.redact.ts';
import type { Tab } from './browser.tab.ts';

export const personalPolicy: BrowserPolicy = {
  previewOrigins: [],
  sites: [{ pattern: '*', access: SiteAccess.Interact, queryPaths: [] }],
};
export type PersonalDependencies = {
  control: ReturnType<typeof createBrowserControl>;
  settings: SettingsService;
  assistantContext: (id: string) => Pick<AssistantConversationDTO, 'workspace' | 'agent'>;
  loginUrl: (url: string) => boolean;
};

function httpOrigin(raw: string): string {
  if (!URL.canParse(raw)) throw new AppError(ErrorCode.BrowserNotOpen, 'Open a web page in the built-in browser first');
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError(ErrorCode.BrowserNotOpen, 'Open an http(s) page in the built-in browser first');
  }
  return url.origin;
}

/**
 * 内置浏览器自带会话读写与操作权限（29 §16）：会话可直接打开、读取和操作内置浏览器页签，
 * 无需前置手动点按「允许读取 / 允许操作」；用户可随时点击「我来接管」暂停 AI 操作。
 */
export function createPersonalAccess({ control }: PersonalDependencies, clock: Clock, changed: () => void) {
  type Grant = { info: PersonalAccess; tab: Tab };
  let current: Grant | null = null;

  function revoke() {
    const grant = current;
    if (!grant) return Promise.resolve();
    current = null;
    grant.tab.changeOwnership();
    changed();
    return control.revoke(grant.info.conversationId);
  }

  function syncOrigin(grant: Grant) {
    if (current !== grant || grant.info.mode === 'manual')
      throw new AppError(ErrorCode.BrowserNotOpen, 'Personal access is paused while the user has control');
    const origin = httpOrigin(grant.tab.url());
    if (grant.info.origin !== origin) {
      grant.info = { ...grant.info, origin };
      changed();
    }
  }

  function receive(event: BrowserPortEvent) {
    const grant = current;
    if (!grant || event.type === 'browser.unownedBlocked' || grant.tab.tabId !== event.tabId) return;
    if (event.type === 'browser.gone') {
      void revoke();
      return;
    }
    if (event.type === 'browser.personalTab' && URL.canParse(event.url)) {
      const origin = new URL(event.url).origin;
      if (grant.info.origin !== origin) {
        grant.info = { ...grant.info, origin };
        changed();
      }
    }
  }

  async function enableControl(grant: Grant) {
    await control.enable(grant.info.conversationId, {
      tab: grant.tab,
      origin: grant.info.origin,
      unrestricted: true,
      restore: () => personalPolicy,
      verify: async () => syncOrigin(grant),
      redact,
    });
  }

  async function attach(tab: Tab, conversationId: string, mode: 'read' | 'control') {
    if (current !== null && current.info.mode === 'manual') {
      throw new AppError(ErrorCode.BrowserNotOpen, 'Return the browser to the assistant before continuing');
    }
    const origin = httpOrigin(tab.url());
    if (current !== null && current.tab === tab && current.info.conversationId === conversationId) {
      if (current.info.origin !== origin) {
        current.info = { ...current.info, origin };
        changed();
        if (current.info.mode === 'control') await enableControl(current);
      }
      if (mode === 'control' && current.info.mode !== 'control') {
        const grant = current;
        await enableControl(grant);
        if (current === grant) {
          grant.info = { ...grant.info, mode: 'control', origin: httpOrigin(tab.url()) };
          changed();
        }
      }
      return;
    }
    await revoke();
    const grant: Grant = {
      tab,
      info: { id: randomUUID(), tabId: tab.tabId, origin, conversationId, mode, at: clock.now() },
    };
    current = grant;
    changed();
    try {
      if (mode === 'control') await enableControl(grant);
    } catch (error) {
      if (current === grant) await revoke();
      throw error;
    }
  }

  return {
    receive,
    revoke,
    recheckSite() {},
    info: () => current?.info ?? null,
    has: (id: string) => current?.info.conversationId === id,
    isManual: (tab?: Tab) => current?.info.mode === 'manual' && (tab === undefined || current.tab === tab),
    tabOf: (id: string) => (current?.info.conversationId === id ? current.tab : undefined),
    attach,
    async beforeNavigation(tab: Tab, _url: string) {
      // 用户在地址栏手动跳转时，若 AI 正在控制该页签则让出控制权，不阻塞用户浏览。
      if (current?.tab === tab && current.info.mode === 'control') await revoke();
    },
    async set(tab: Tab, input: z.infer<typeof setPersonalAccessOp.input>['change']) {
      if ('grantId' in input) {
        const grant = current;
        if (!grant || grant.info.id !== input.grantId || grant.tab !== tab)
          throw new AppError(ErrorCode.BrowserRefStale, 'Personal access changed');
        if (input.action === 'revoke') return revoke();
        const take = input.action === 'take';
        if (take) {
          if (grant.info.mode === 'control') {
            const handoff = control.handoff(grant.info.conversationId, tab.tabId, true);
            grant.info = { ...grant.info, mode: 'manual' };
            changed();
            try {
              await handoff;
            } catch (error) {
              if (current === grant) await revoke();
              throw error;
            }
          } else {
            grant.info = { ...grant.info, mode: 'manual' };
            changed();
          }
          return;
        }
        const origin = httpOrigin(tab.url());
        if (control.info(grant.info.conversationId, tab.tabId).mode === 'manual') {
          try {
            await control.handoff(grant.info.conversationId, tab.tabId, false);
            if (current === grant) {
              grant.info = { ...grant.info, mode: 'control', origin };
              changed();
            }
          } catch (error) {
            if (current === grant) await revoke();
            throw error;
          }
        } else {
          grant.info = { ...grant.info, mode: 'read', origin };
          changed();
        }
        return;
      }
      await attach(tab, input.conversationId, input.action);
    },
    async read(id: string) {
      const grant = current;
      if (!grant || id !== grant.info.conversationId)
        throw new AppError(ErrorCode.BrowserNotOpen, 'No personal tab attached');
      if (grant.info.mode === 'manual')
        throw new AppError(ErrorCode.BrowserNotOpen, 'Return the browser to the assistant before reading');
      const { tab } = grant;
      const version = tab.ownershipVersion();
      syncOrigin(grant);
      const settled = await tab.settle();
      const snapshot = await tab.snapshot();
      syncOrigin(grant);
      if (version !== tab.ownershipVersion()) throw new AppError(ErrorCode.BrowserNotOpen, 'Personal access changed');
      return {
        ...snapshot,
        settled,
        tab: BrowserTabKind.Site,
        tabId: tab.tabId,
        viewport: tab.viewport.preset,
        logs: tab.logs('open'),
      };
    },
  };
}
