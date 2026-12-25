import { createDeliveriesService, type DeliveriesServiceDeps } from './delivery.service.ts';

export {
  checkDeliverable,
  checkDeliverySource,
  type DeliverySource,
  type LocalMergeInput,
  type MergeOutcome,
  mergeAsUser,
  mergeLocally,
} from './delivery.merge.ts';
export { pushBranch, syncBranchFromOrigin } from './delivery.push.ts';
export type { DeliveriesService } from './delivery.service.ts';
export { deliveriesTable } from './delivery.table.ts';
export { targetHolder } from './delivery.target.ts';

export function createDeliveryModule(deps: DeliveriesServiceDeps) {
  return { service: createDeliveriesService(deps) };
}
