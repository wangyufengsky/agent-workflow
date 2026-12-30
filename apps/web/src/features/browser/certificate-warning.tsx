import type { PersonalTab } from '@aw/shared';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { CA_SETTING_ID, ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { Icon } from '../../components/icon.tsx';
import { PERSONAL_BROWSER_COPY as C, WEBSITE_PROMPT_COPY as W } from '../../copy/browser.ts';
import styles from './browser.module.css';

/** 保持完整指纹可复制，窄对话框中优先在两组字节之间换行。 */
function Fingerprint({ value }: { value: string }) {
  const middle = Math.ceil(value.length / 2);
  return (
    <code>
      {value.slice(0, middle)}
      <wbr />
      {value.slice(middle)}
    </code>
  );
}

/** 证书信息来自主进程。用户核对后只回传这一次失败的标识，网页没有确认入口。 */
export function CertificateWarning({ tab }: { tab: PersonalTab }) {
  const browser = window.aw?.browser;
  const certificate = tab.siteCertificate;
  const site = new URL(tab.url);
  const [open, setOpen] = useState(false);
  const [checked, setChecked] = useState(false);
  return (
    <div role="alert" className={styles.blank}>
      <h2>{C.certificateTitle}</h2>
      <p>{C.certificateIssuer(site.host)}</p>
      <p className="hint">{browser && certificate ? C.certificateChoice : C.certificateHelp}</p>
      <div className="row">
        <Link
          className="btn primary"
          to={ROUTES.settings}
          hash={CA_SETTING_ID}
          hashScrollIntoView={{ block: 'center' }}
        >
          {C.certificateSettings}
        </Link>
        {browser && certificate && (
          <Button
            onClick={() => {
              setChecked(false);
              setOpen(true);
            }}
          >
            {C.advanced}
          </Button>
        )}
      </div>
      <code className="hint">{tab.error}</code>
      {browser && certificate && open && (
        <Dialog
          open
          onOpenChange={setOpen}
          title={C.reviewCertificate}
          description={C.certificateRisk}
          footer={
            <>
              <Button onClick={() => setOpen(false)}>{W.cancel}</Button>
              <Button
                variant="danger"
                disabled={!checked}
                onClick={() =>
                  browser.personal({ kind: 'trustCertificate', tabId: tab.tabId, certificateId: certificate.id })
                }
              >
                {C.trustCertificate}
              </Button>
            </>
          }
        >
          <div className={styles.certificate}>
            <div className="col">
              <strong>{site.host}</strong>
              <span className="hint">
                {W.issuer(certificate.issuer)} ·{' '}
                {W.expires(new Date(certificate.expiresAt).toLocaleDateString('zh-CN'))}
              </span>
              <span className="label">{C.certificateFingerprint}</span>
              <Fingerprint value={certificate.fingerprint256} />
            </div>
            <div className="banner warn">
              <Icon name="alert" />
              <span>{C.certificateScope(site.hostname)}</span>
            </div>
            <label className="row">
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              {C.fingerprintChecked}
            </label>
          </div>
        </Dialog>
      )}
    </div>
  );
}
