import type { DeliveryEntity } from '../database/entities';
import { terminalCode } from '../ifood/ifood-terminal-policy';
import { StatusDelivery } from '../shared/constants/enums.constants';

// A terminal status alone is not proof. Only the trusted conclusion handler
// can mark an assigned trip as interrupted before the local arrival.
export function localNextAfterConclusion(row: DeliveryEntity): StatusDelivery | null {
  if (
    !row.ifoodEarlyConclusionAt || terminalCode(row.ifoodStatus) !== 'CONCLUDED' ||
    row.isActive !== true || row.source === 'MENU_FLOW' || row.menuFlowOrderId ||
    !row.ifoodOrderId || !row.ifoodMerchantId || !row.establishment?.id ||
    !row.establishment.cityId || !row.motoboy?.id || !row.onCoursedAt ||
    row.ifoodLogisticsDetached || row.ifoodClosedWithoutDelivery ||
    row.ifoodCancellationPending || row.ifoodCancellationRefundPending ||
    row.ifoodOperationallyReleased || row.ifoodFinalizationPending ||
    row.ifoodCodeVerifiedAt || row.finishedAt || row.ifoodLocalConfirmedAt
  ) return null;

  const store = Boolean(row.arrivedAtStoreAt);
  const collected = Boolean(row.collectedAt);
  const destination = Boolean(row.arrivedAtDestinationAt);
  switch (row.status) {
    case StatusDelivery.ONCOURSE:
      return !store && !collected && !destination ? StatusDelivery.ARRIVED_AT_STORE : null;
    case StatusDelivery.ARRIVED_AT_STORE:
      return store && !collected && !destination ? StatusDelivery.COLLECTED : null;
    case StatusDelivery.COLLECTED:
      return store && collected && !destination ? StatusDelivery.ARRIVED_AT_DESTINATION : null;
    case StatusDelivery.ARRIVED_AT_DESTINATION:
      return store && collected && destination ? StatusDelivery.FINISHED : null;
    default:
      return null;
  }
}
