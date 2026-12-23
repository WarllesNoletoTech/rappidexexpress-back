import { localNextAfterConclusion } from '../ifood-local-trip';
import { Expose, plainToClass } from 'class-transformer';
import {
  PaymentType,
  StatusDelivery,
} from '../../shared/constants/enums.constants';
import { DeliveryEntity } from '../../database/entities';

export class DeliveryResult {
  @Expose()
  id: string;

  @Expose()
  clientName: string;

  @Expose()
  clientPhone: string;

  @Expose()
  clientLocation?: string;

  @Expose()
  clientAddress?: string;

  @Expose()
  addressComplement?: string;

  @Expose()
  addressReference?: string;

  @Expose()
  addressNeighborhood?: string;

  @Expose()
  neighborhoodDeliveryFee?: number;

  @Expose()
  motoboyDeliveryFee?: number;

  @Expose()
  platformServiceFee?: number;

  @Expose()
  establishmentDeliveryCharge?: number;

  @Expose()
  feeResolutionStatus?: string;

  @Expose()
  addressCity?: string;

  @Expose()
  addressState?: string;

  @Expose()
  addressZipCode?: string;

  @Expose()
  addressLatitude?: number;

  @Expose()
  addressLongitude?: number;

  @Expose()
  addressMapsUrl?: string;

  @Expose()
  status: StatusDelivery;

  @Expose()
  establishmentId: string;

  @Expose()
  establishmentName: string;

  @Expose()
  establishmentPhone: string;

  @Expose()
  establishmentImage: string;

  @Expose()
  establishmentLocation: string;

  @Expose()
  establishmentPix: string;

  @Expose()
  establishmentCityId?: string;

  @Expose()
  motoboyId?: string;

  @Expose()
  motoboyName?: string;

  @Expose()
  motoboyPhone?: string;

  @Expose()
  value: string;

  @Expose()
  soda: string;

  @Expose()
  observation: string;

  @Expose()
  destinationObservation?: string;

  @Expose()
  destinationObservationConfirmed?: boolean;

  @Expose()
  payment: PaymentType;

  @Expose()
  onCoursedAt: Date;

  @Expose()
  releasedAt?: Date;

  @Expose()
  assignedAt?: Date;

  @Expose()
  collectedAt: Date;

  @Expose()
  arrivedAtStoreAt?: Date;

  @Expose()
  ifoodStatus?: string;

  @Expose()
  ifoodLocalNextStatus?: StatusDelivery | null;

  @Expose()
  ifoodLogisticsDetached?: boolean;

  @Expose()
  ifoodLogisticsDetachedAt?: Date;

  @Expose()
  ifoodLogisticsDetachedReason?: string;

  @Expose()
  ifoodClosedWithoutDelivery?: boolean;

  @Expose()
  ifoodClosedWithoutDeliveryAt?: Date;

  @Expose()
  ifoodClosedWithoutDeliveryReason?: string;

  @Expose()
  ifoodCancellationPending?: boolean;

  @Expose()
  ifoodFinalizationPending?: boolean;

  @Expose()
  ifoodOperationallyReleased?: boolean;

  @Expose()
  ifoodWorkflowAction?: string;

  @Expose()
  ifoodWorkflowActionState?: string;

  @Expose()
  ifoodDriverHandoffReview?: boolean;

  @Expose()
  externalStatus?: string;

  @Expose()
  logisticsStatus?: string;

  @Expose()
  arrivedAtDestinationAt?: Date;

  @Expose()
  awaitingCodeAt?: Date;

  @Expose()
  finishedAt: Date;

  @Expose()
  canceledAt?: Date;

  @Expose()
  createdAt: Date;

  @Expose()
  createdBy: string;

  @Expose()
  isActive: boolean;

  @Expose()
  isIfoodOrder?: boolean;

  @Expose()
  ifoodOrderId?: string;

  @Expose()
  ifoodDisplayId?: string;

  @Expose()
  orderLocator?: string;

  @Expose()
  ifoodMerchantId?: string;
  @Expose()
  ifoodMerchantName?: string;

  @Expose()
  ifoodMerchantLocation?: string;

  @Expose()
  source?: string;

  @Expose()
  menuFlowOrderId?: string;

  @Expose()
  menuFlowOrderNumber?: string;

  @Expose()
  menuFlowCompanyId?: string;

  @Expose()
  menuFlowRestaurantName?: string;

  @Expose()
  menuFlowSubtotalCents?: number;

  @Expose()
  menuFlowDeliveryFeeCents?: number;

  @Expose()
  menuFlowServiceFeeCents?: number;

  @Expose()
  menuFlowDiscountCents?: number;

  @Expose()
  menuFlowTotalCents?: number;

  @Expose()
  menuFlowPaymentMethod?: string;

  @Expose()
  menuFlowNeedsChange?: boolean;

  @Expose()
  menuFlowChangeForCents?: number;

  @Expose()
  menuFlowExpectedChangeCents?: number;

  @Expose()
  menuFlowItems?: any[];

  private static getIfoodMerchantCardData(delivery: DeliveryEntity) {
    const establishment = delivery.establishment;
    const merchantId = String((delivery as any).ifoodMerchantId || '').trim();
    const ifoodMerchants = Array.isArray(establishment?.ifoodMerchants)
      ? establishment.ifoodMerchants
      : [];

    const matchedMerchant = merchantId
      ? ifoodMerchants.find(
          (merchant) =>
            String(merchant?.merchantId || '').trim() === merchantId,
        )
      : null;

    return {
      ifoodMerchantName: matchedMerchant?.name || establishment?.name || null,
      ifoodMerchantLocation:
        matchedMerchant?.pickupAddress || establishment?.location || null,
    };
  }

  public static fromEntity(delivery: DeliveryEntity) {
    const ifoodMerchantCardData = this.getIfoodMerchantCardData(delivery);

    return plainToClass<DeliveryResult, DeliveryResult>(
      DeliveryResult,
      {
        ...delivery,
        isIfoodOrder: Boolean(delivery.ifoodOrderId || (delivery as any).isIfoodOrder),
        ifoodLocalNextStatus: localNextAfterConclusion(delivery),
        ifoodOrderId: (delivery as any).ifoodOrderId ?? null,
        ifoodDisplayId: (delivery as any).ifoodDisplayId ?? null,
        orderLocator: (delivery as any).orderLocator ?? null,
        ifoodMerchantId: (delivery as any).ifoodMerchantId ?? null,
        ifoodMerchantName: ifoodMerchantCardData.ifoodMerchantName,
        ifoodMerchantLocation: ifoodMerchantCardData.ifoodMerchantLocation,
        establishmentId: delivery.establishment
          ? delivery.establishment.id
          : null,
        establishmentName: delivery.establishment
          ? delivery.establishment.name
          : null,
        establishmentPhone: delivery.establishment
          ? delivery.establishment.phone
          : null,
        establishmentImage: delivery.establishment
          ? delivery.establishment.profileImage
          : null,
        establishmentLocation: delivery.establishment
          ? delivery.establishment.location
          : null,
        establishmentPix: delivery.establishment
          ? delivery.establishment.pix
          : null,
        establishmentCityId: delivery.establishment
          ? delivery.establishment.cityId
          : null,
        onCoursedAt: delivery.onCoursedAt,
        collectedAt: delivery.collectedAt,
        arrivedAtStoreAt: (delivery as any).arrivedAtStoreAt,
        arrivedAtDestinationAt: (delivery as any).arrivedAtDestinationAt,
        ifoodStatus: (delivery as any).ifoodStatus,
        ifoodCancellationPending: delivery.ifoodCancellationPending,
        ifoodFinalizationPending: delivery.ifoodFinalizationPending && ![StatusDelivery.FINISHED,StatusDelivery.CANCELED].includes(delivery.status),
        ifoodOperationallyReleased: delivery.ifoodOperationallyReleased === true && ![StatusDelivery.FINISHED,StatusDelivery.CANCELED].includes(delivery.status),
        ifoodWorkflowAction: delivery.ifoodWorkflowAction,
        ifoodWorkflowActionState: delivery.ifoodWorkflowActionState,
        ifoodDriverHandoffReview: delivery.ifoodDriverHandoffReview,
        externalStatus: (delivery as any).externalStatus,
        logisticsStatus: (delivery as any).logisticsStatus,
        finishedAt: delivery.finishedAt,
        // O Menu Flow registrava o cancelamento nos dois campos antes de canceledAt.
        canceledAt: delivery.canceledAt ?? (
          delivery.status === StatusDelivery.CANCELED &&
          delivery.source === 'MENU_FLOW' &&
          delivery.finishedAt &&
          new Date(delivery.finishedAt).getTime() === new Date(delivery.updatedAt).getTime()
            ? delivery.finishedAt
            : undefined
        ),
        motoboyId: delivery.motoboy ? delivery.motoboy.id : null,
        motoboyName: delivery.motoboy ? delivery.motoboy.name : null,
        motoboyPhone: delivery.motoboy ? delivery.motoboy.phone : null,
      },
      {
        excludeExtraneousValues: true,
      },
    );
  }
}
