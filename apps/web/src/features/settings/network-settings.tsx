/// <reference lib="esnext.typedarrays" />
import { RuntimeStatus, type Settings } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { useState } from 'react';
import { CA_SETTING_ID } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { CONNECTION_COPY, RUNTIME_COPY } from '../../copy/runtime.ts';
import { SETTINGS_COPY as C } from '../../copy/settings.ts';
import { runtimeQuery, useRestartRuntime } from '../runtime/runtime.queries.ts';
import { TextSetting } from './setting-inputs.tsx';
import { SettingsGroup } from './settings-group.tsx';

/** .cer 和 .crt 也可能是以 ASN.1 SEQUENCE 开头的单张 DER 证书。转为 PEM 后仍由后端逐张解析。 */
async function readCertificates(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] !== 0x30) return new TextDecoder().decode(bytes);
  const body = bytes.toBase64().replace(/.{64}(?=.)/g, '$&\n');
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`;
}

/** 手工编辑在失焦时保存，文件追加到现有证书，清空表示不额外信任任何 CA。 */
function CertificatesSetting({ value, onCommit }: { value: string | null; onCommit: (pem: string | null) => void }) {
  const [text, setText] = useState(value ?? '');
  const commit = (next: string) => {
    const pem = next.trim() === '' ? null : `${next.trim()}\n`;
    if (pem !== value) onCommit(pem);
  };
  return (
    <>
      <textarea
        id={CA_SETTING_ID}
        className="textarea mono"
        rows={6}
        placeholder="-----BEGIN CERTIFICATE-----"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => commit(text)}
      />
      <div className="row">
        <label className="btn ghost sm">
          <Icon name="file" size="sm" />
          {C.extraCaFile}
          <input
            className="sr"
            type="file"
            accept=".pem,.crt,.cer,.der"
            onChange={async (e) => {
              const [file] = e.target.files ?? [];
              if (!file) return;
              const added = (await readCertificates(file)).trim();
              if (!added || text.includes(added)) return;
              const next = [text.trim(), added].filter(Boolean).join('\n');
              setText(next);
              commit(next);
            }}
          />
        </label>
      </div>
    </>
  );
}

export function NetworkSettings({ settings, set }: { settings: Settings; set: (patch: Partial<Settings>) => void }) {
  const showCertificates = useRouterState({ select: (s) => s.location.hash === CA_SETTING_ID });
  const runtime = useQuery(runtimeQuery).data;
  const restart = useRestartRuntime();
  const offline = settings['network.offline'];
  const external = runtime?.status === RuntimeStatus.Ready && runtime.external;
  const stale = runtime?.status === RuntimeStatus.Ready && runtime.offline !== offline;
  const noProxy = settings['network.noProxy'].join(',');
  return (
    <SettingsGroup title={C.network} open={showCertificates}>
      <div className="row">
        <div className="grow col">
          <span className="label" id="offline-label">
            {C.offline}
          </span>
          <span className="hint">{external ? C.offlineExternalHint : C.offlineHint}</span>
        </div>
        <button
          type="button"
          role="switch"
          className="switch"
          aria-checked={offline}
          aria-labelledby="offline-label"
          onClick={() => set({ 'network.offline': !offline })}
        />
      </div>
      {external && <p className="hint">{CONNECTION_COPY.host}</p>}
      {stale && (
        <div className="row">
          <p className="hint grow">{external ? RUNTIME_COPY.reconnectHint : C.offlineRestartHint}</p>
          <Button icon="refresh" pending={restart.isPending} onClick={() => restart.mutate()}>
            {external ? RUNTIME_COPY.reconnect : C.restartNow}
          </Button>
        </div>
      )}
      {restart.isError && <ErrorState error={restart.error} />}
      <div className="field">
        <label className="label" htmlFor={CA_SETTING_ID}>
          {C.extraCa}
        </label>
        <CertificatesSetting
          key={settings['network.extraCaCerts'] ?? ''}
          value={settings['network.extraCaCerts']}
          onCommit={(pem) => set({ 'network.extraCaCerts': pem })}
        />
        <p className="hint">{C.extraCaHint}</p>
      </div>
      <div className="field">
        <label className="label" htmlFor="setting-proxy">
          {C.proxy}
        </label>
        <TextSetting
          key={settings['network.proxy'] ?? ''}
          id="setting-proxy"
          value={settings['network.proxy']}
          onCommit={(v) => set({ 'network.proxy': v })}
        />
        <p className="hint">{C.proxyHint}</p>
      </div>
      <div className="field">
        <label className="label" htmlFor="setting-no-proxy">
          {C.noProxy}
        </label>
        <TextSetting
          key={noProxy}
          id="setting-no-proxy"
          value={noProxy === '' ? null : noProxy}
          onCommit={(v) => set({ 'network.noProxy': (v ?? '').split(/[,\s]+/).filter((host) => host !== '') })}
        />
        <p className="hint">{C.noProxyHint}</p>
      </div>
    </SettingsGroup>
  );
}
