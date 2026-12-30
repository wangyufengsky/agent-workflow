import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import type { BrowserNetwork } from '@aw/shared';
import type { Certificate, Request, Session } from 'electron';

/** Chromium's net error for a certificate no trusted root vouches for; any other failure stands. */
const ERR_CERT_AUTHORITY_INVALID = -202;
/** Answers of a certificate verify proc: trusted, or whatever Chromium itself decided. */
const TRUSTED = 0;
const CHROMIUM_DECIDES = -3;
const SERVER_AUTH = '1.3.6.1.5.5.7.3.1';
const ANY_EXTENDED_KEY_USAGE = '2.5.29.37.0';
/** Longer chains than this are not followed (intermediates of a real enterprise CA are one or two). */
const MAX_CHAIN = 8;

const isCurrent = (certificate: X509Certificate, now: Date) =>
  certificate.validFromDate <= now && now <= certificate.validToDate;

/** Whether `issuer`, a CA valid now, signed `subject`. */
const signedBy = (subject: X509Certificate, issuer: X509Certificate, now: Date) =>
  issuer.ca && isCurrent(issuer, now) && subject.checkIssued(issuer) && subject.verify(issuer.publicKey);

/** The certificate and the chain it came with, leaf first. */
function chainOf(certificate: Certificate): X509Certificate[] {
  const chain: X509Certificate[] = [];
  let current: Certificate | undefined = certificate;
  while (current !== undefined && chain.length < MAX_CHAIN) {
    chain.push(new X509Certificate(current.data));
    current = current.issuerCert?.fingerprint === current.fingerprint ? undefined : current.issuerCert;
  }
  return chain;
}

/** 企业 CA 和用户核对的站点证书都要检查有效期、主机名和服务器用途。 */
function validServer(leaf: X509Certificate, hostname: string, now: Date): boolean {
  if (!isCurrent(leaf, now)) return false;
  const host = hostname.replace(/^\[(.*)\]$/, '$1');
  if ((isIP(host) === 0 ? leaf.checkHost(host) : leaf.checkIP(host)) === undefined) return false;
  const usages = leaf.keyUsage;
  return usages === undefined || usages.includes(SERVER_AUTH) || usages.includes(ANY_EXTENDED_KEY_USAGE);
}

/** 供用户核对的叶证书。服务器提供的链中如有过期或签名不符的证书，也不能选择。 */
export function reviewableCertificate(certificate: Certificate, hostname: string, now: Date): X509Certificate | null {
  const chain = chainOf(certificate);
  const [leaf] = chain;
  if (!leaf || !validServer(leaf, hostname, now)) return null;
  for (const [i, current] of chain.entries()) {
    const issuer = chain[i + 1];
    if (issuer && !signedBy(current, issuer, now)) return null;
  }
  return leaf;
}

/** 企业 CA 的信任路径按 D176 逐级验签，到达设置中的信任锚即止，不查吊销。 */
export function vouchedFor(certificate: Certificate, hostname: string, anchors: X509Certificate[], now: Date): boolean {
  const chain = chainOf(certificate);
  const [leaf] = chain;
  if (!leaf || !validServer(leaf, hostname, now)) return false;
  for (const [i, current] of chain.entries()) {
    if (anchors.some((a) => a.fingerprint256 === current.fingerprint256 || signedBy(current, a, now))) return true;
    const next = chain[i + 1];
    if (next === undefined || !signedBy(current, next, now)) return false;
  }
  return false;
}

/** The verify proc of a partition: Chromium's answer, unless only the issuer was unknown and a settings CA vouches. */
function verifyProc(anchors: X509Certificate[]) {
  return (request: Request, callback: (result: number) => void) => {
    const trusted =
      request.errorCode === ERR_CERT_AUTHORITY_INVALID &&
      vouchedFor(request.certificate, request.hostname, anchors, new Date());
    callback(trusted ? TRUSTED : CHROMIUM_DECIDES);
  };
}

/**
 * The network settings of the tabs' partitions (D176): the settings' proxy, or the system's; trust in the settings'
 * CAs besides the system store. Both hold for a whole partition and are applied again only when they changed.
 */
export function createPartitionNetwork() {
  const proxies = new WeakMap<Session, string>();
  const trust = new WeakMap<Session, { key: string; anchors: X509Certificate[] }>();

  // 证书变更时只更新信任链，避免重设代理、断开其他标签页正在使用的连接。
  function setCertificates(session: Session, certificates: string[]) {
    const key = JSON.stringify(certificates);
    if (trust.get(session)?.key === key) return;
    const anchors = certificates.map((pem) => new X509Certificate(pem));
    session.setCertificateVerifyProc(anchors.length === 0 ? null : verifyProc(anchors));
    trust.set(session, { key, anchors });
  }

  return {
    setCertificates,
    async apply(session: Session, network: BrowserNetwork): Promise<void> {
      setCertificates(session, network.certificates);
      const key = JSON.stringify(network.proxy);
      if (proxies.get(session) === key) return;
      proxies.set(session, key);
      await session.setProxy(
        network.proxy === null
          ? { mode: 'system' }
          : { mode: 'fixed_servers', proxyRules: network.proxy.rules, proxyBypassRules: network.proxy.bypassRules },
      );
      await session.closeAllConnections();
    },

    /**
     * Whether a certificate Chromium refused for its issuer is vouched for by the partition's CAs after all. Chromium
     * keeps a partition's verifications for the whole run, so a site visited before its CA was added would still fail
     * the verify proc: its `certificate-error` asks this. Chromium then remembers the exception for the partition.
     */
    vouches(session: Session, certificate: Certificate, hostname: string): boolean {
      const anchors = trust.get(session)?.anchors ?? [];
      return anchors.length > 0 && vouchedFor(certificate, hostname, anchors, new Date());
    },
  };
}
