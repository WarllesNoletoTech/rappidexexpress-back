import type { MongoRepository } from 'typeorm';
import type { DeliveryEntity } from '../database/entities';

// Derive options from the repository's driver typings (which can differ from
// the separately installed mongodb package).
export type DeliveryIndex = {
  keys: Record<string, 1 | -1>;
  options: NonNullable<Parameters<MongoRepository<DeliveryEntity>['createCollectionIndex']>[1]>;
};

// Atlas Performance Advisor / query logs, 2026-12-26 (delivery_entity).
// Keep these non-unique: historical duplicates must not prevent the lookup
// indexes from being created. The existing unique/partial index is unchanged.
export const IFOOD_PERFORMANCE_INDEXES: readonly DeliveryIndex[] = [
  {
    // Exact merchant/order lookup, including variants filtering isActive.
    keys: { ifoodMerchantId: 1, ifoodOrderId: 1, isActive: 1 },
    options: { name: 'IDX_DELIVERIES_IFOOD_MERCHANT_ORDER_ACTIVE' },
  },
  {
    // Order lookup without merchant; isActive alone selects most deliveries.
    keys: { ifoodOrderId: 1, isActive: 1 },
    options: { name: 'IDX_DELIVERIES_IFOOD_ORDER_ACTIVE' },
  },
  {
    // Both terminal recovery queries require string iFood identifiers.
    // The partial predicate excludes non-iFood deliveries without changing
    // the queries (including legacy fields with missing/null values).
    keys: {
      menuFlowOrderId: 1,
      status: 1,
      ifoodTerminalRetryAt: 1,
      ifoodClosedWithoutDelivery: 1,
      ifoodLogisticsDetached: 1,
      ifoodMerchantId: 1,
      ifoodOrderId: 1,
    },
    options: {
      name: 'IDX_DELIVERIES_IFOOD_TERMINAL_RECOVERY',
      partialFilterExpression: {
        ifoodOrderId: { $type: 'string' },
        ifoodMerchantId: { $type: 'string' },
      },
    },
  },
  {
    // Only pending refunds are queried; avoid indexing all historical rows.
    keys: { ifoodCancellationRefundPending: 1, status: 1 },
    options: {
      name: 'IDX_DELIVERIES_IFOOD_REFUND_PENDING',
      partialFilterExpression: { ifoodCancellationRefundPending: true },
    },
  },
];
