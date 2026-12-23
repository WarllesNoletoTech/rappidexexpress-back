import { ObjectId } from 'mongodb';
import { Column, Entity, Index, ObjectIdColumn } from 'typeorm';
import {
  PaymentType,
  StatusDelivery,
} from '../../shared/constants/enums.constants';
import { UserEntity } from './user.entity';

@Entity()
@Index(['ifoodOrderId', 'ifoodMerchantId'], {
  unique: true,
  sparse: true,
})
export class DeliveryEntity {
  @ObjectIdColumn()
  internalId: ObjectId;

  @Column('uuid')
  @Index({ unique: true })
  id: string;

  @Column()
  clientName: string;

  @Column()
  clientPhone: string;

  @Column({ nullable: true })
  clientLocation?: string;

  @Column({ nullable: true })
  clientAddress?: string;

  @Column({ nullable: true })
  addressComplement?: string;

  @Column({ nullable: true })
  addressReference?: string;

  @Column({ nullable: true })
  addressNeighborhood?: string;

  // Snapshot financeiro: nunca recalcular com uma tabela de preços alterada depois do pedido.
  @Column({ nullable: true })
  neighborhoodId?: string;

  @Column({ nullable: true })
  neighborhoodDeliveryFee?: number;

  // Repasse ao entregador congelado por bairro no instante em que a tarifa foi definida.
  @Column({ nullable: true })
  motoboyDeliveryFee?: number;

  @Column({ nullable: true })
  platformServiceFee?: number;

  @Column({ nullable: true })
  establishmentDeliveryCharge?: number;

  @Column({ nullable: true })
  feeResolutionStatus?: 'FIXED' | 'RESOLVED' | 'PENDING';


  @Column({ nullable: true })
  addressCity?: string;

  @Column({ nullable: true })
  addressState?: string;

  @Column({ nullable: true })
  addressZipCode?: string;

  @Column({ nullable: true })
  addressLatitude?: number;

  @Column({ nullable: true })
  addressLongitude?: number;

  @Column({ nullable: true })
  addressMapsUrl?: string;

  @Column({ type: 'enum', enum: StatusDelivery })
  status: StatusDelivery;

  @Column({ unique: false })
  establishment: UserEntity;

  @Column({ unique: false, nullable: true })
  motoboy: UserEntity;

  @Column()
  value: string;

  @Column()
  observation: string;

  @Column({ nullable: true })
  destinationObservation?: string;

  @Column({ default: false })
  destinationObservationConfirmed?: boolean;

  @Column()
  soda: string;

  @Column({ type: 'enum', enum: PaymentType })
  payment: PaymentType;

  @Column()
  isActive: boolean;

  @Column()
  createdAt: Date;

  @Column({ nullable: true })
  createdBy: string;

  @Column()
  updatedAt: Date;

  @Column()
  onCoursedAt: Date;

  @Column({ nullable: true })
  assignedAt?: Date;

  @Column()
  collectedAt: Date;

  @Column({ nullable: true })
  arrivedAtStoreAt?: Date;

  @Column({ nullable: true })
  ifoodStatus?: string;

  @Column({ nullable: true })
  ifoodEarlyConclusionAt?: Date;

  @Column({ nullable: true })
  ifoodLocalConfirmedAt?: Date;

  @Column({ nullable: true })
  ifoodLocalConfirmedBy?: string;

  @Column({ nullable: true })
  externalStatus?: string;

  @Column({ nullable: true })
  logisticsStatus?: string;

  @Column({ nullable: true })
  ifoodLastEventAt?: Date;

  @Column({ nullable: true })
  ifoodWorkflowV2?: boolean;

  @Column({ nullable: true })
  ifoodDriverHandoffReview?: boolean;

  @Column({ nullable: true })
  ifoodDriverHandoffs?: Array<{fromDriverId:string;toDriverId:string;actorId:string;at:Date;externalReview:boolean;physicalHandoffConfirmed?:boolean;localStatus?:StatusDelivery;externalStatus?:string|null}>;

  @Column({ nullable: true })
  ifoodWorkflowAction?: string;

  @Column({ nullable: true })
  ifoodWorkflowActionAt?: Date;

  @Column({ nullable: true })
  ifoodWorkflowActionState?: string;

  @Column({ nullable: true })
  ifoodWorkflowLeaseUntil?: Date;

  @Column({ nullable: true })
  ifoodWorkflowRetryAt?: Date;

  @Column({ nullable: true })
  ifoodCancellationRefundPending?: boolean;

  @Column({ nullable: true })
  ifoodCancellationRequestedAt?: Date;

  @Column({ nullable: true })
  ifoodTerminalRetryAt?: Date;

  @Column({ nullable: true })
  ifoodCancellationPending?: boolean;

  @Column({ nullable: true })
  ifoodFinalizationPending?: boolean;

  // Legacy 2.3 operational release marker. 2.4 uses verified code for local
  // FINISHED and reconciles external terminal status independently.
  @Column({ nullable: true })
  ifoodOperationallyReleased?: boolean;

  @Column({ nullable: true })
  ifoodCodeVerifiedAt?: Date;

  @Column({ nullable: true })
  ifoodCodeVerificationState?: string;

  @Column({ nullable: true })
  ifoodWorkflowLastHttpStatus?: number;

  @Column({ nullable: true })
  ifoodWorkflowLastOutcome?: string;

  @Column({ nullable: true })
  ifoodOrderId?: string;

  @Column({ nullable: true })
  ifoodDisplayId?: string;

  @Column({ nullable: true })
  orderLocator?: string;

  @Column({ nullable: true })
  ifoodMerchantId?: string;

  @Column({ nullable: true })
  ifoodMerchantName?: string;

  @Column({ nullable: true })
  ifoodImportedAt?: Date;
  @Column({ nullable: true })
  ifoodLastEventCode?: string;
  @Column({ nullable: true })
  ifoodLastEventFullCode?: string;
  @Column({ nullable: true })
  ifoodConfirmedAt?: Date;
  @Column({ nullable: true })
  releasedAt?: Date;
  @Column({ nullable: true })
  releasedBy?: string;

  @Column({ nullable: true })
  arrivedAtDestinationAt?: Date;

  @Column({ nullable: true })
  awaitingCodeAt?: Date;

  @Column()
  finishedAt: Date;

  @Column({ nullable: true })
  canceledAt?: Date;

  @Column({ nullable: true })
  ifoodLogisticsDetached?: boolean;
  @Column({ nullable: true })
  ifoodLogisticsDetachedAt?: Date;
  @Column({ nullable: true })
  ifoodLogisticsDetachedReason?: string;
  @Column({ nullable: true })
  ifoodMenuFlowAccepted?: boolean;

  @Column({ nullable: true })
  ifoodClosedWithoutDelivery?: boolean;

  @Column({ nullable: true })
  ifoodClosedWithoutDeliveryAt?: Date;

  @Column({ nullable: true })
  ifoodClosedWithoutDeliveryBy?: string;

  @Column({ nullable: true })
  ifoodClosedWithoutDeliveryReason?: string;

  @Column({ nullable: true })
  manualFinishedById?: string;

  @Column({ nullable: true })
  manualFinishedAt?: Date;

  @Column({ nullable: true })
  manualFinishedReason?: string;

  @Column({ nullable: true })
  manualFinishedIfoodStatus?: string;

  @Column({ default: false })
  ifoodAssignDriverSynced?: boolean;

  @Column({ default: false })
  ifoodGoingToOriginSynced?: boolean;

  @Column({ default: false })
  ifoodArrivedAtOriginSynced?: boolean;

  @Column({ default: false })
  ifoodDispatchSynced?: boolean;

  @Column({ default: false })
  ifoodArrivedAtDestinationSynced?: boolean;

  @Column({ nullable: true })
  source?: string;

  @Column({ nullable: true })
  menuFlowOrderId?: string;

  @Column({ nullable: true })
  menuFlowOrderNumber?: string;

  @Column({ nullable: true })
  menuFlowCompanyId?: string;

  @Column({ nullable: true })
  menuFlowRestaurantName?: string;

  @Column({ nullable: true })
  menuFlowSubtotalCents?: number;

  @Column({ nullable: true })
  menuFlowDeliveryFeeCents?: number;

  @Column({ nullable: true })
  menuFlowServiceFeeCents?: number;

  @Column({ nullable: true })
  menuFlowDiscountCents?: number;

  @Column({ nullable: true })
  menuFlowTotalCents?: number;

  @Column({ nullable: true })
  menuFlowPaymentMethod?: string;

  @Column({ nullable: true })
  menuFlowNeedsChange?: boolean;

  @Column({ nullable: true })
  menuFlowChangeForCents?: number;

  @Column({ nullable: true })
  menuFlowExpectedChangeCents?: number;

  @Column({ nullable: true })
  menuFlowItems?: any[];

  @Column({ default: false })
  menuFlowSyncPending?: boolean;

  @Column({ nullable: true })
  menuFlowLastSyncAt?: Date;

  @Column({ nullable: true })
  menuFlowLastSyncedStatus?: string;

  @Column({ nullable: true })
  menuFlowSyncError?: string;
}
