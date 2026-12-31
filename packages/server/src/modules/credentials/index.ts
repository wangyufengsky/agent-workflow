import { credentialsOperations } from './credentials.operations.ts';
import { type CredentialsServiceDeps, createCredentialsService } from './credentials.service.ts';

export {
  type CipherTransport,
  type CredentialCipher,
  createPortCipher,
  parentPortTransport,
  unavailableCipher,
} from './cipher.ts';
export type { CredentialsService } from './credentials.service.ts';
/** 客户端公开预设。仅响应默认本机 OpenCode 的 Basic 认证，不用于启动或配置任何服务。 */
export const DEFAULT_OPENCODE_SERVER_PASSWORD = '123456';
/** Exported for foreign keys only; reads and writes go through the service. */
export { credentialsTable } from './credentials.table.ts';

export function createCredentialsModule(deps: CredentialsServiceDeps) {
  const service = createCredentialsService(deps);
  return { service, operations: credentialsOperations(service) };
}
