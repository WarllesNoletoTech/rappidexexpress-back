import {
  BadRequestException,
  ConflictException,
  forwardRef,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  OnModuleInit,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import {
  CityEntity,
  DeliveryEntity,
  LogEntity,
  UserEntity,
} from '../database/entities';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { ObjectId } from 'mongodb';
import { v4 as uuid } from 'uuid';
import { RegionsService } from '../regions/regions.service';
import { addHours } from 'date-fns';

import {
  ConfigsDto,
  CreateDeliveryDto,
  DeliveryResult,
  ListDeliveriesQueryDTO,
  ListDeliverysResult,
  UpdateDeliveryDto,
  ReleaseDeliveryDto,
} from './dto';
import { UserRequest } from '../shared/interfaces';
import {
  StatusDelivery,
  UserType,
} from '../shared/constants/enums.constants';
import { IfoodOrderLinkService } from '../ifood/ifood-order-link.service';
import { isHomologationMerchant, isOfficialTestOrder } from '../ifood/ifood-homologation-policy';
import { localNextAfterConclusion } from './ifood-local-trip';
import { canArchiveExternallyConcluded,hasVerifiedCourierMovement,verifiedTerminalEvidence } from '../ifood/ifood-terminal-policy';
import { IfoodOrdersService } from '../ifood/ifood-orders.service';
import { IfoodCreditsService } from '../ifood/ifood-credits.service';
import { IfoodEventService } from '../ifood/ifood-event.service';
import { sendNotificationsFor } from 'src/shared/utils/notification.functions';
import { OrdersGateway } from '../gateway/orders.gateway';
import { MenuFlowStatusSyncService } from '../menuflow-integration/menuflow-status-sync.service';
import { MenuFlowRouteService,routingKey } from '../menuflow-integration/menuflow-route.service';
import { canonicalCompanyId,sameCompanyId } from '../menuflow-integration/company-id';
import { IFOOD_PERFORMANCE_INDEXES, type DeliveryIndex } from './ifood-performance-indexes';

type DashboardDateRange = {
  createdIn: string;
  createdUntil: string;
  start: Date;
  end: Date;
};

type MenuFlowDeliveryMetadata = {
  orderId: string;
  orderNumber: string;
  companyId: string;
  restaurantName?: string;
  subtotalCents: number;
  deliveryFeeCents: number;
  serviceFeeCents: number;
  discountCents: number;
  totalCents: number;
  paymentMethod: string;
  needsChange?: boolean;
  changeForCents?: number;
  expectedChangeCents?: number;
  items: any[];
};

type CreateDeliveryOptions = {
  skipCreditConsumption?: boolean;
  creditOrderId?: string;
  menuFlow?: MenuFlowDeliveryMetadata;
};

@Injectable()
export class DeliveryService implements OnModuleInit {
  private readonly logger = new Logger(DeliveryService.name);
  private readonly defaultMaxConcurrentDeliveries = 2;
  private ifoodWorkflowRunning = false;
  private ifoodHistoryRunning = false;
  private ifoodTerminalRunning = false;
  private ifoodDetachRunning = false;
  private ifoodDetachAfter = 0;
  private ifoodDetachCursor = '';
  constructor(
    @InjectRepository(UserEntity)
    private readonly userRepository: MongoRepository<UserEntity>,
    @InjectRepository(DeliveryEntity)
    private readonly deliveryRepository: MongoRepository<DeliveryEntity>,
    @InjectRepository(LogEntity)
    private readonly logRepository: MongoRepository<LogEntity>,
    @InjectRepository(CityEntity)
    private readonly cityRepository: MongoRepository<CityEntity>,
    private readonly ordersGateway: OrdersGateway,
    private readonly regionsService: RegionsService,
    @Inject(forwardRef(() => IfoodOrdersService))
    private readonly ifoodOrdersService: IfoodOrdersService,
    @Inject(forwardRef(() => IfoodOrderLinkService))
    private readonly ifoodOrderLinkService: IfoodOrderLinkService,
    @Inject(forwardRef(() => IfoodCreditsService))
    private readonly ifoodCreditsService: IfoodCreditsService,
    @Inject(forwardRef(() => IfoodEventService))
    private readonly ifoodEventService: IfoodEventService,
    @Optional() private readonly menuFlowStatusSync?: MenuFlowStatusSyncService,
    private readonly menuFlowRoutes?: MenuFlowRouteService,
  ) {}

  private queueMenuFlowStatus(delivery: DeliveryEntity) {
    if (delivery.source === 'MENU_FLOW' && delivery.menuFlowSyncPending) {
      this.menuFlowStatusSync?.queueDelivery(delivery.id);
    }
  }

  // Keep integrated orders consistent with Menu Flow's monotonic delivery workflow.
  private validateMenuFlowStatusChange(delivery: DeliveryEntity, next?: StatusDelivery) {
    if (delivery.source !== 'MENU_FLOW' || !next || next === delivery.status) return;
    if ([StatusDelivery.FINISHED, StatusDelivery.CANCELED].includes(delivery.status)) {
      throw new ConflictException('Entrega Menu Flow encerrada não pode ser reaberta.');
    }
    const steps = [StatusDelivery.AWAITING_RELEASE, StatusDelivery.PENDING, StatusDelivery.ONCOURSE,
      StatusDelivery.ARRIVED_AT_STORE, StatusDelivery.COLLECTED, StatusDelivery.ARRIVED_AT_DESTINATION,
      StatusDelivery.AWAITING_CODE, StatusDelivery.FINISHED];
    if (next !== StatusDelivery.CANCELED && steps.indexOf(next) < steps.indexOf(delivery.status)) {
      throw new ConflictException('Não é possível retroceder uma etapa de entrega Menu Flow.');
    }
  }

  private isAdminOrSuperAdmin(user: UserEntity | UserRequest) {
    // Permissões especiais não transformam um lojista em administrador.
    // Somente os perfis efetivos ADMIN e SUPERADMIN podem alterar entregas atribuídas.
    return user?.type === UserType.ADMIN || user?.type === UserType.SUPERADMIN;
  }

  private isShopkeeperUser(user: UserEntity | UserRequest) {
    const shopkeeperTypes = [
      UserType.SHOPKEEPER,
      UserType.SHOPKEEPERADMIN,
      'establishment',
      'store',
      'company',
      'lojista',
    ];
    const type = String(user?.type || '').toLowerCase();

    return shopkeeperTypes.includes(type as UserType);
  }

  private isDeliveryAssigned(delivery: DeliveryEntity) {
    const assignedStatuses: StatusDelivery[] = [
      StatusDelivery.ONCOURSE,
      StatusDelivery.ARRIVED_AT_STORE,
      StatusDelivery.COLLECTED,
      StatusDelivery.ARRIVED_AT_DESTINATION,
      StatusDelivery.AWAITING_CODE,
    ];

    const deliveryData = delivery as any;

    return Boolean(
      deliveryData?.motoboy?.id ||
      deliveryData?.motoboyId ||
      deliveryData?.deliveryManId ||
      deliveryData?.assignedTo ||
      deliveryData?.courierId ||
      (deliveryData?.motoboy && Object.keys(deliveryData.motoboy).length > 0) ||
      assignedStatuses.includes(delivery?.status),
    );
  }

  private validateStoreCanUpdateDeliveryStatus(
    user: UserEntity | UserRequest,
    delivery: DeliveryEntity,
    requestedStatus?: StatusDelivery,
  ) {
    if (this.isAdminOrSuperAdmin(user) || !this.isDeliveryAssigned(delivery)) {
      return;
    }

    // O motoboy continua podendo avançar o fluxo normal da própria entrega,
    // mas somente ADMIN/SUPERADMIN podem cancelá-la após a atribuição.
    if (requestedStatus === StatusDelivery.CANCELED) {
      throw new ForbiddenException(
        'Entrega já atribuída: somente administradores podem cancelar.',
      );
    }

    if (this.isShopkeeperUser(user)) {
      throw new ForbiddenException(
        'Este pedido já foi atribuído a um motoboy. Apenas administradores podem alterar o status.',
      );
    }
  }

  private ensureShopkeeperCanCancelDelivery(
    user: UserEntity | UserRequest,
    delivery: DeliveryEntity,
  ) {
    this.validateStoreCanUpdateDeliveryStatus(
      user,
      delivery,
      StatusDelivery.CANCELED,
    );
  }

  // Condição aplicada no próprio MongoDB para impedir cancelamento/troca
  // por lojista se um motoboy assumir a entrega durante a requisição.
  private getUnassignedDeliveryCondition() {
    return {
      motoboy: null,
      motoboyId: null,
      deliveryManId: null,
      assignedTo: null,
      courierId: null,
      status: {
        $nin: [
          StatusDelivery.ONCOURSE,
          StatusDelivery.ARRIVED_AT_STORE,
          StatusDelivery.COLLECTED,
          StatusDelivery.ARRIVED_AT_DESTINATION,
          StatusDelivery.AWAITING_CODE,
        ],
      },
    };
  }

  private async sendIfoodStatusUpdate<T>(params: {
    deliveryId: string;
    ifoodOrderId: string;
    merchantId: string;
    oldStatus?: StatusDelivery;
    newStatus: StatusDelivery;
    action: string;
    request: () => Promise<T>;
  }): Promise<T> {
    const {
      deliveryId,
      ifoodOrderId,
      merchantId,
      oldStatus,
      newStatus,
      action,
      request,
    } = params;

    this.logger.log(
      `ifood_status_sync tentativa deliveryId=${deliveryId} ifoodOrderId=${ifoodOrderId} merchantId=${merchantId} statusAntigo=${oldStatus || 'N/A'} statusNovo=${newStatus} acao=${action}`,
    );

    try {
      const response = await request();

      this.logger.log(
        `ifood_status_sync sucesso deliveryId=${deliveryId} ifoodOrderId=${ifoodOrderId} merchantId=${merchantId} statusAntigo=${oldStatus || 'N/A'} statusNovo=${newStatus} acao=${action} resposta=${JSON.stringify(response)}`,
      );

      return response;
    } catch (error: any) {
      this.logger.error(
        `ifood_status_sync falha deliveryId=${deliveryId} ifoodOrderId=${ifoodOrderId} merchantId=${merchantId} statusAntigo=${oldStatus || 'N/A'} statusNovo=${newStatus} acao=${action} httpStatus=${error?.response?.status || error?.status || 'N/A'} resposta=${JSON.stringify(error?.response?.data || null)} erro=${error?.response?.data?.message || error?.message || error}`,
        error?.stack || error,
      );

      throw error;
    }
  }

  private async syncIfoodOnCourseIfNeeded(
    previousDelivery: DeliveryEntity,
    nextDelivery: DeliveryEntity,
    orderId?: string,
    merchantId?: string,
  ) {
    void orderId;
    void merchantId;

    return this.syncIfoodIfNeeded(previousDelivery, nextDelivery, {
      status: StatusDelivery.ONCOURSE,
    } as UpdateDeliveryDto);
  }

  private async ensureIfoodOnCourseSynced(
    previousDelivery: DeliveryEntity,
    nextDelivery: DeliveryEntity,
    orderId: string,
    merchantId: string,
  ): Promise<
    Partial<
      Record<
        | 'ifoodAssignDriverSynced'
        | 'ifoodGoingToOriginSynced'
        | 'ifoodArrivedAtOriginSynced'
        | 'ifoodDispatchSynced',
        boolean
      >
    >
  > {
    const flags: Partial<
      Record<
        | 'ifoodAssignDriverSynced'
        | 'ifoodGoingToOriginSynced'
        | 'ifoodArrivedAtOriginSynced'
        | 'ifoodDispatchSynced',
        boolean
      >
    > = {};

    const motoboy = nextDelivery?.motoboy || previousDelivery?.motoboy;

    if (!motoboy) {
      this.logger.warn(
        `Não foi possível sincronizar ACAMINHO sem motoboy. DeliveryId: ${previousDelivery?.id}.`,
      );
      return flags;
    }

    if (!previousDelivery.ifoodAssignDriverSynced) {
      await this.sendIfoodStatusUpdate({
        deliveryId: previousDelivery.id,
        ifoodOrderId: orderId,
        merchantId,
        oldStatus: previousDelivery.status,
        newStatus: StatusDelivery.ONCOURSE,
        action: 'assignDriver',
        request: () =>
          this.ifoodOrdersService.assignDriver(orderId, motoboy, merchantId),
      });
      flags.ifoodAssignDriverSynced = true;

      this.logger.log(
        `assignDriver enviado ao iFood quando motoboy aceitou entrega. OrderId: ${orderId}. MerchantId: ${merchantId}.`,
      );
    }

    if (!previousDelivery.ifoodGoingToOriginSynced) {
      await this.sendIfoodStatusUpdate({
        deliveryId: previousDelivery.id,
        ifoodOrderId: orderId,
        merchantId,
        oldStatus: previousDelivery.status,
        newStatus: StatusDelivery.ONCOURSE,
        action: 'goingToOrigin',
        request: () =>
          this.ifoodOrdersService.notifyGoingToOrigin(orderId, merchantId),
      });
      flags.ifoodGoingToOriginSynced = true;

      this.logger.log(
        `goingToOrigin enviado ao iFood quando pedido ficou ACAMINHO. OrderId: ${orderId}. MerchantId: ${merchantId}.`,
      );
    }

    return flags;
  }

  private simpleIfoodWorkflow(): boolean {
    return process.env.IFOOD_SIMPLE_WORKFLOW !== 'false';
  }

  private async syncIfoodIfNeeded(
    previousDelivery: DeliveryEntity,
    nextDelivery: DeliveryEntity,
    deliveryData: UpdateDeliveryDto,
  ): Promise<
    Partial<
      Record<
        | 'ifoodAssignDriverSynced'
        | 'ifoodGoingToOriginSynced'
        | 'ifoodArrivedAtOriginSynced'
        | 'ifoodDispatchSynced'
        | 'ifoodArrivedAtDestinationSynced'
        | 'ifoodOperationallyReleased',
        boolean
      >
    >
  > {
    const nextStatus = deliveryData.status || nextDelivery?.status;

    if (!nextStatus) {
      return {};
    }

    if (
      previousDelivery.status === nextStatus &&
      ![
        StatusDelivery.ONCOURSE,
        StatusDelivery.ARRIVED_AT_STORE,
        StatusDelivery.COLLECTED,
        StatusDelivery.ARRIVED_AT_DESTINATION,
        StatusDelivery.AWAITING_CODE,
      ].includes(nextStatus)
    ) {
      return {};
    }

    const ifoodLink = await this.ifoodOrderLinkService.findByDeliveryId(
      previousDelivery.id,
    );

    if (!ifoodLink) {
      if (previousDelivery.ifoodOrderId) throw new BadRequestException('Vínculo iFood ainda não confirmado. Atualize e tente novamente.');
      return {};
    }

    this.logger.log(
      `Pedido iFood identificado para sincronização. DeliveryId: ${previousDelivery.id}.`,
    );

    const orderId = String(ifoodLink.ifoodOrderId || '').trim();
    const merchantId = String(ifoodLink.merchantId || '').trim();

    if (!orderId || !merchantId) {
      this.logger.warn(
        `Delivery ${previousDelivery.id} é iFood, mas sem orderId/merchantId válidos. Sincronização ignorada.`,
      );
      return {};
    }

    try {
      // For new orders, physical progress is persisted first. The worker below
      // sends each external action in sequence and waits for its confirmation.
      if (previousDelivery.ifoodWorkflowV2 && [StatusDelivery.ONCOURSE, StatusDelivery.ARRIVED_AT_STORE,
        StatusDelivery.COLLECTED, StatusDelivery.ARRIVED_AT_DESTINATION, StatusDelivery.AWAITING_CODE].includes(nextStatus)) return {};
      if (nextStatus === StatusDelivery.ONCOURSE) {
        return await this.ensureIfoodOnCourseSynced(
          previousDelivery,
          nextDelivery,
          orderId,
          merchantId,
        );
      }

      if (nextStatus === StatusDelivery.ARRIVED_AT_STORE) {
        const flags = await this.ensureIfoodOnCourseSynced(
          previousDelivery,
          nextDelivery,
          orderId,
          merchantId,
        );

        if (!previousDelivery.ifoodArrivedAtOriginSynced) {
          await this.sendIfoodStatusUpdate({
            deliveryId: previousDelivery.id,
            ifoodOrderId: orderId,
            merchantId,
            oldStatus: previousDelivery.status,
            newStatus: StatusDelivery.ARRIVED_AT_STORE,
            action: 'arrivedAtOrigin',
            request: () =>
              this.ifoodOrdersService.notifyArrivedAtOrigin(
                orderId,
                merchantId,
              ),
          });
          flags.ifoodArrivedAtOriginSynced = true;
          this.logger.log(
            `arrivedAtOrigin enviado para iFood. OrderId: ${orderId}. MerchantId: ${merchantId}.`,
          );
        }

        return flags;
      }

      if (nextStatus === StatusDelivery.COLLECTED) {
        const flags = await this.ensureIfoodOnCourseSynced(
          previousDelivery,
          nextDelivery,
          orderId,
          merchantId,
        );

        if (!previousDelivery.ifoodDispatchSynced) {
          await this.sendIfoodStatusUpdate({
            deliveryId: previousDelivery.id,
            ifoodOrderId: orderId,
            merchantId,
            oldStatus: previousDelivery.status,
            newStatus: StatusDelivery.COLLECTED,
            action: 'dispatch',
            request: () =>
              this.ifoodOrdersService.dispatchLogisticsOrder(
                orderId,
                merchantId,
              ),
          });
          flags.ifoodDispatchSynced = true;
          this.logger.log(
            `dispatch enviado para iFood. OrderId: ${orderId}. MerchantId: ${merchantId}.`,
          );
        }

        return flags;
      }

      if (
        nextStatus === StatusDelivery.ARRIVED_AT_DESTINATION ||
        nextStatus === StatusDelivery.AWAITING_CODE
      ) {
        if (!previousDelivery.ifoodArrivedAtDestinationSynced) {
          await this.sendIfoodStatusUpdate({
            deliveryId: previousDelivery.id,
            ifoodOrderId: orderId,
            merchantId,
            oldStatus: previousDelivery.status,
            newStatus: nextStatus,
            action: 'arrivedAtDestination',
            request: () =>
              this.ifoodOrdersService.notifyArrivedAtDestination(
                orderId,
                merchantId,
              ),
          });
          this.logger.log(
            `arrivedAtDestination enviado para iFood. OrderId: ${orderId}. MerchantId: ${merchantId}.`,
          );
        }
        return { ifoodArrivedAtDestinationSynced: true };
      }

      if (nextStatus === StatusDelivery.CANCELED) {
        throw new BadRequestException('Solicite o cancelamento iFood pelo fluxo de cancelamento.');
      }

      if (nextStatus === StatusDelivery.FINISHED) {
        if (previousDelivery.status === StatusDelivery.FINISHED) {
          this.logger.log(
            `Finalização idempotente no Rappidex. DeliveryId: ${previousDelivery.id}. IfoodOrderId: ${orderId}.`,
          );
          return {};
        }

        if (
          !previousDelivery.ifoodArrivedAtDestinationSynced &&
          previousDelivery.status !== StatusDelivery.ARRIVED_AT_DESTINATION &&
          previousDelivery.status !== StatusDelivery.AWAITING_CODE
        ) {
          throw new BadRequestException(
            'Antes de finalizar, informe a chegada no destino para sincronizar o iFood.',
          );
        }

        const simple = this.simpleIfoodWorkflow();
        // A supplied code is validated by iFood directly, not by local movement flags.
        // Avoid two blocking GETs before the normal code POST.
        const external = simple && deliveryData.deliveryCode && !previousDelivery.ifoodFinalizationPending && !this.ifoodTerminalCode(previousDelivery.ifoodStatus)
          ? {status:'UNKNOWN',isConcluded:false}
          : await this.getIfoodConclusionStatus(orderId, merchantId);
        if (['CAN', 'CANCELED', 'CANCELLED'].includes(external.status)) {
          throw new BadRequestException('Pedido cancelado no iFood. Aguarde a sincronização do cancelamento.');
        }
        if (external.isConcluded) { await this.recordIfoodConclusionForLocalFinish(previousDelivery); return {}; }
        if (external.status === 'UNKNOWN' && ['CON','CONCLUDED'].includes(previousDelivery.ifoodStatus)) return {};
        if (simple && previousDelivery.ifoodCodeVerifiedAt && previousDelivery.ifoodCodeVerificationState === 'VERIFIED') {
          const done = await this.finishVerifiedIfoodLocally(previousDelivery);
          if (done) return {ifoodOperationallyReleased:true};
        }
        if (previousDelivery.ifoodFinalizationPending) {
          throw new BadRequestException('Finalização solicitada. Aguarde a confirmação do iFood.');
        }
        const hasCode = simple && deliveryData.deliveryCode ? true : await this.ifoodEventService.hasDeliveryDropCodeRequested(orderId, merchantId, previousDelivery.ifoodWorkflowV2 === true);
        if (!simple && previousDelivery.ifoodWorkflowV2 && !previousDelivery.ifoodArrivedAtDestinationSynced) {
          const events = this.verifiedIfoodEvents(await this.ifoodEventService.findByOrderId(orderId),merchantId);
          const requested = previousDelivery.ifoodWorkflowActionAt ? new Date(previousDelivery.ifoodWorkflowActionAt).getTime() : 0;
          const proof = events.some(e=>[e.code,e.fullCode].some(c=>this.ifoodProgressRank(c)===5) && Number.isFinite(Date.parse(e.createdAt||'')) && Date.parse(e.createdAt||'')>=requested-1000);
          if ((!proof && this.ifoodProgressRank(external.status)!==5) || !previousDelivery.arrivedAtDestinationAt) {
            void this.retryIfoodWorkflow();
            throw new BadRequestException('Sincronizando a chegada ao destino com o iFood. Tente novamente em instantes.');
          }
          // A verified arrival event supersedes stale queue flags.
          // The atomic finalization reservation below prevents duplicate codes.
        }
        if (!hasCode) throw new BadRequestException('Aguardando confirmação de conclusão ou solicitação do código pelo iFood.');
        if (!deliveryData.deliveryCode) throw new BadRequestException('Informe o código de entrega do iFood.');
        if (simple && (!previousDelivery.motoboy?.id || !previousDelivery.onCoursedAt || !previousDelivery.arrivedAtStoreAt || !previousDelivery.collectedAt || !previousDelivery.arrivedAtDestinationAt || !this.hasValidIfoodPayout(previousDelivery) || ![StatusDelivery.ARRIVED_AT_DESTINATION,StatusDelivery.AWAITING_CODE].includes(previousDelivery.status))) throw new BadRequestException('Registre a chegada ao destino e regularize a entrega antes de finalizar.');
        // Reserve one verification attempt atomically; do not resend accepted or uncertain requests.
        const reserve = await this.deliveryRepository.updateOne({id: previousDelivery.id, isActive: true, status: previousDelivery.status,
          'motoboy.id':previousDelivery.motoboy?.id ?? null, updatedAt:previousDelivery.updatedAt,
          ifoodStatus:{$nin:['CON','CONCLUDED','CAN','CANCELLED','CANCELED']},
          ifoodFinalizationPending: {$ne: true}, ifoodCancellationPending: {$ne: true}} as any,
          {$set: {ifoodFinalizationPending: true,ifoodCodeVerificationState:'REQUESTING',ifoodTerminalRetryAt:new Date()}} as any);
        if (!reserve.matchedCount) throw new BadRequestException('Entrega alterada ou finalização/cancelamento já solicitado. Atualize o painel.');
        let verifyResult: any;
        try {
          verifyResult = await this.ifoodOrdersService.verifyDeliveryCode(orderId, deliveryData.deliveryCode, merchantId);
          if (verifyResult?.success === false || verifyResult?.accepted === false || verifyResult?.valid === false || verifyResult?.verified === false || ['INVALID','REJECTED','INCORRECT'].includes(String(verifyResult?.status || '').trim().toUpperCase())) throw new BadRequestException('Código de entrega inválido.');
        } catch (error: any) {
          // Rejected requests can be corrected. A timeout/5xx is ambiguous and remains pending for reconciliation.
          if (error instanceof BadRequestException || (!error?.ifoodAlreadyVerified && [400, 401, 403, 412, 422, 429].includes(error?.ifoodHttpStatus))) {
            await this.deliveryRepository.updateOne({id: previousDelivery.id, isActive:true,status:previousDelivery.status,'motoboy.id':previousDelivery.motoboy?.id ?? null,ifoodFinalizationPending:true} as any, {$set:{ifoodFinalizationPending:false,ifoodCodeVerificationState:'REJECTED'}} as any);
          }
          if (simple && error?.ifoodHttpStatus === 412 && !error?.ifoodAlreadyVerified) {
            void this.retryIfoodWorkflow();
            throw new BadRequestException('O iFood ainda não liberou a validação do código. Tente novamente em instantes.');
          }
          if (error?.ifoodAlreadyVerified) {
            await this.deliveryRepository.updateOne({id:previousDelivery.id,isActive:true,ifoodFinalizationPending:true} as any,{$set:{ifoodCodeVerificationState:'ALREADY_VERIFIED_REVIEW'}} as any);
            const state=await this.getIfoodConclusionStatus(orderId,merchantId);
            if (state.isConcluded) { await this.recordIfoodConclusionForLocalFinish(previousDelivery); return {}; }
            void this.retryIfoodWorkflow();
            throw new BadRequestException('O iFood informou que o código já foi verificado. Aguardando confirmação da conclusão; não reenvie.');
          }
          if (!(error instanceof BadRequestException) && ![400,401,403,412,422,429].includes(error?.ifoodHttpStatus)) {
            await this.deliveryRepository.updateOne({id:previousDelivery.id,isActive:true,ifoodFinalizationPending:true} as any,{$set:{ifoodCodeVerificationState:'UNCERTAIN'}} as any);
            void this.retryIfoodWorkflow();
            throw new BadRequestException('Não foi possível confirmar a resposta do iFood. A entrega está em conciliação automática; não reenvie o código.');
          }
          throw error;
        }
        // A 202, an empty body, or an ambiguous error is NOT positive proof.
        // No financial state is changed here. This is a local, durable release
        // of the rider after the documented VERIFIED response to this POST.
        if (this.isIfoodCodeVerificationConfirmed(verifyResult, orderId) && previousDelivery.motoboy?.id && previousDelivery.onCoursedAt && previousDelivery.arrivedAtStoreAt && previousDelivery.collectedAt && previousDelivery.arrivedAtDestinationAt && this.hasValidIfoodPayout(previousDelivery)) {
          if (simple) {
            const done = await this.finishVerifiedIfoodLocally(previousDelivery, true);
            if (done) return {ifoodOperationallyReleased:true};
            throw new ConflictException('A entrega mudou durante a validação. Atualize o painel.');
          }
          const release = process.env.IFOOD_OPERATIONAL_RELEASE !== 'false';
          const recorded = await this.deliveryRepository.updateOne({id:previousDelivery.id,isActive:true,status:previousDelivery.status,
            'motoboy.id':previousDelivery.motoboy?.id ?? null,ifoodFinalizationPending:true,ifoodCancellationPending:{$ne:true},
            ifoodStatus:{$nin:['CON','CONCLUDED','CAN','CANCELLED','CANCELED']}} as any,
            {$set:{ifoodCodeVerifiedAt:new Date(),ifoodCodeVerificationState:'VERIFIED',ifoodOperationallyReleased:release,
              ifoodWorkflowAction:null,ifoodWorkflowActionAt:null,ifoodWorkflowActionState:null,ifoodWorkflowRetryAt:null,
              ifoodTerminalRetryAt:new Date()}} as any);
          const latest = await this.deliveryRepository.findOneByOrFail({id:previousDelivery.id});
          this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(latest),latest.establishment?.cityId);
          this.logger.log(`IFOOD_CODE_VERIFIED deliveryId=${previousDelivery.id} orderId=${orderId} operationalRelease=${release && !!recorded.matchedCount}`);
          void this.retryIfoodWorkflow();
          if (release && (recorded.matchedCount || [StatusDelivery.FINISHED,StatusDelivery.CANCELED].includes(latest.status))) return {ifoodOperationallyReleased:true};
          throw new BadRequestException('Código validado. Aguardando confirmação final do iFood.');
        }
        await this.deliveryRepository.updateOne({id:previousDelivery.id,isActive:true,ifoodFinalizationPending:true} as any,
          {$set:{ifoodCodeVerificationState:verifyResult?.httpStatus===202?'ACCEPTED':'UNCERTAIN'}} as any);
        const pendingDelivery = await this.deliveryRepository.findOneByOrFail({id:previousDelivery.id});
        this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(pendingDelivery),pendingDelivery.establishment?.cityId);
        const confirmed = await this.getIfoodConclusionStatus(orderId, merchantId);
        if (confirmed.isConcluded) { await this.recordIfoodConclusionForLocalFinish(previousDelivery); return {}; }
        void this.retryIfoodWorkflow();
        throw new BadRequestException('Código enviado. Aguardando confirmação do iFood. Não é necessário reenviar.');
      }

      return {};
    } catch (error: any) {
      this.logger.error(
        `Falha ao sincronizar delivery ${previousDelivery.id} com o iFood. status=${error?.response?.status || error?.status || 'N/A'} message=${error?.response?.data?.message || error?.message || error}`,
        error?.stack || error,
      );

      if (
        error instanceof BadRequestException ||
        error instanceof InternalServerErrorException
      ) {
        throw error;
      }

      throw new InternalServerErrorException(
        'Não foi possível sincronizar o status da entrega com o iFood.',
      );
    }
  }

  // A successful code verification is sufficient for local completion. The
  // external CON event remains independent; never synthesize it or pay twice.
  private async finishVerifiedIfoodLocally(delivery: DeliveryEntity, freshProof = false): Promise<boolean> {
    if (!delivery.ifoodOrderId || !delivery.ifoodMerchantId || delivery.menuFlowOrderId || delivery.source==='MENU_FLOW' || !delivery.isActive || !delivery.motoboy?.id || !delivery.onCoursedAt || !delivery.arrivedAtStoreAt || !delivery.collectedAt || !delivery.arrivedAtDestinationAt || !this.hasValidIfoodPayout(delivery) || ![StatusDelivery.ARRIVED_AT_DESTINATION,StatusDelivery.AWAITING_CODE].includes(delivery.status)) return false;
    if (!freshProof && (!delivery.ifoodCodeVerifiedAt || delivery.ifoodCodeVerificationState!=='VERIFIED')) return false;
    const finishedAt=addHours(new Date(),-3);
    const result=await this.deliveryRepository.updateOne({id:delivery.id,isActive:true,status:delivery.status,
      'motoboy.id':delivery.motoboy.id,ifoodOrderId:delivery.ifoodOrderId,ifoodMerchantId:delivery.ifoodMerchantId,
      ifoodFinalizationPending:true,ifoodCancellationPending:{$ne:true},ifoodStatus:{$nin:['CAN','CANCELLED','CANCELED']},
      ifoodCodeVerificationState:freshProof?'REQUESTING':'VERIFIED'} as any,
      {$set:{...this.clearIfoodWorkflow(),status:StatusDelivery.FINISHED,finishedAt,updatedAt:finishedAt,
        ifoodCodeVerifiedAt:freshProof?new Date():delivery.ifoodCodeVerifiedAt,ifoodCodeVerificationState:'VERIFIED',
        ifoodOperationallyReleased:false,ifoodFinalizationPending:true,ifoodTerminalRetryAt:new Date()}} as any);
    const latest=await this.deliveryRepository.findOneByOrFail({id:delivery.id});
    if (!result.matchedCount) return latest.status===StatusDelivery.FINISHED;
    this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(latest),latest.establishment?.cityId);
    this.logger.log(`IFOOD_LOCAL_FINISHED_VERIFIED deliveryId=${delivery.id} orderId=${delivery.ifoodOrderId}`);
    return true;
  }

  private isIfoodCodeVerificationConfirmed(result: any, orderId: string): boolean {
    if (!result || result.httpStatus !== 200 || result.success === false || result.accepted === false || result.valid === false || result.verified === false) return false;
    if (result.orderId && String(result.orderId)!==orderId) return false;
    const status = String(result.status || '').trim().toUpperCase();
    if (status && status !== 'VERIFIED') return false;
    return status === 'VERIFIED' || result.valid === true || result.verified === true;
  }

  private async isIfoodOrderCanceled(
    orderId: string,
    merchantId?: string | null,
  ) {
    try {
      const orderDetails = await this.ifoodOrdersService.getOrderDetails(
        orderId,
        merchantId,
      );

      const orderStatus = String(
        orderDetails?.orderStatus ||
          orderDetails?.status ||
          orderDetails?.metadata?.status ||
          '',
      ).toUpperCase();

      return orderStatus.includes('CANCEL');
    } catch (error: any) {
      this.logger.warn(
        `Não foi possível verificar o status do pedido iFood ${orderId} antes da finalização local. ${error?.message || error}`,
      );
      return false;
    }
  }

  private async getIfoodConclusionStatus(orderId: string, merchantId?: string | null) {
    const terminal = ['CON','CONCLUDED','CAN','CANCELLED','CANCELED'];
    const normalize = (order: any) => {
      if (!order || typeof order!=='object') return '';
      const responseOrderId=order.orderId || order.id;
      const responseMerchantId=order.merchantId || order.merchant?.id;
      if ((responseOrderId && String(responseOrderId)!==orderId) || (merchantId && responseMerchantId && String(responseMerchantId)!==merchantId)) return '';
      const norm=(v:unknown)=>typeof v==='string'?v.trim().toUpperCase():'';
      const general=[order.orderStatus,order.status,order.metadata?.status].map(norm).filter(Boolean);
      const terminalStates=general.filter(c=>terminal.includes(c));
      // A contradictory terminal response is not authoritative.
      if (new Set(terminalStates.map(c=>this.ifoodTerminalCode(c))).size>1) return '';
      if (terminalStates.length) return terminalStates[0];
      // Some responses carry movement separately from the general order state.
      // Only recognize explicit documented logistics milestones from these fields.
      const progress=[...general,...[order.logisticsStatus,order.delivery?.logisticsStatus,order.delivery?.status].map(norm)].filter(c=>this.ifoodProgressRank(c)>0).sort((a,b)=>this.ifoodProgressRank(b)-this.ifoodProgressRank(a));
      return progress[0] || general.find(c=>['DSP','DISPATCHED'].includes(c)) || general[0] || '';
    };
    let orderStatus = '';
    try { orderStatus = normalize(await this.ifoodOrdersService.getOrderDetails(orderId, merchantId)); } catch (_) {}
    if (!terminal.includes(orderStatus)) {
      try { const status = normalize(await this.ifoodOrdersService.getOrderState(orderId, merchantId)); if (terminal.includes(status) || !orderStatus || (!this.ifoodProgressRank(orderStatus) && ['DSP','DISPATCHED'].includes(status)) || this.ifoodProgressRank(status) > this.ifoodProgressRank(orderStatus)) orderStatus = status; } catch (_) {}
    }
    return {status: orderStatus || 'UNKNOWN', isConcluded: ['CON','CONCLUDED'].includes(orderStatus)};
  }

  private async recordIfoodConclusionForLocalFinish(delivery: DeliveryEntity) {
    // Persist the actual read result before the normal local CAS finalization.
    // Do not clear the code reservation until local finalization is committed.
    const result=await this.deliveryRepository.updateOne({id:delivery.id,isActive:true,status:delivery.status,
      'motoboy.id':delivery.motoboy?.id ?? null,ifoodCancellationPending:{$ne:true},
      ifoodStatus:{$nin:['CAN','CANCELLED','CANCELED']}} as any,
      {$set:{ifoodStatus:'CONCLUDED',externalStatus:'CONCLUDED',logisticsStatus:'CONCLUDED'}} as any);
    if (!result.matchedCount) throw new ConflictException('A entrega mudou durante a confirmação do iFood. Atualize o painel.');
  }

  private async requestIfoodCancellation(delivery: DeliveryEntity) {
    await this.rejectDetachedIfoodOperation(delivery);
    const link = await this.ifoodOrderLinkService.findByDeliveryId(delivery.id);
    if (!link?.ifoodOrderId || !link.merchantId) throw new BadRequestException('Vínculo iFood não confirmado.');
    if (delivery.status === StatusDelivery.FINISHED || this.ifoodTerminalCode(delivery.ifoodStatus) || delivery.ifoodFinalizationPending || delivery.ifoodOperationallyReleased) throw new BadRequestException('Entrega concluída ou com finalização solicitada.');
    if (delivery.ifoodCancellationPending) return;
    if (delivery.ifoodWorkflowLeaseUntil && new Date(delivery.ifoodWorkflowLeaseUntil).getTime()>Date.now()) throw new BadRequestException('Sincronização iFood em curso. Tente cancelar novamente após a confirmação.');
    const reserve = await this.deliveryRepository.updateOne({id:delivery.id,isActive:true,status:delivery.status,
      ifoodCancellationPending:{$ne:true},ifoodFinalizationPending:{$ne:true},ifoodStatus:{$nin:['CON','CONCLUDED','CAN','CANCELLED','CANCELED']},
      $or:[{ifoodWorkflowLeaseUntil:null},{ifoodWorkflowLeaseUntil:{$lte:new Date()}}]} as any, {$set:{ifoodCancellationPending:true,ifoodCancellationRequestedAt:new Date()}} as any);
    if (!reserve.matchedCount) throw new ConflictException('A entrega mudou ou já existe solicitação pendente.');
    try {
      const result = await this.ifoodOrdersService.requestCancellation(link.ifoodOrderId, 'Cancelamento solicitado no Rappidex.', link.merchantId);
      if (result?.accepted !== true) {
        await this.deliveryRepository.updateOne({id:delivery.id,isActive:true} as any,{$set:{ifoodCancellationPending:false}} as any);
        throw new BadRequestException(result?.message || 'Cancelamento não aceito pelo iFood.');
      }
    } catch (error: any) {
      if ([400,401,403,412,422,429].includes(error?.ifoodHttpStatus)) await this.deliveryRepository.updateOne({id:delivery.id,isActive:true} as any,{$set:{ifoodCancellationPending:false}} as any);
      // Keep uncertain requests visible; never cancel or refund without CAN.
      this.logger.warn(`Cancelamento iFood pendente ou recusado: deliveryId=${delivery.id} ${error?.message || error}`);
      throw error;
    }
    const updated = await this.deliveryRepository.findOneByOrFail({id:delivery.id});
    this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(updated), updated.establishment?.cityId);
  }

  // A later logistics milestone can prove an earlier movement succeeded even if
  // its individual event was lost. Generic order DISPATCHED is not proof of
  // driver assignment, and no progress evidence creates a physical local step.
  private ifoodProgressRank(code: unknown): number {
    const c = String(code || '').trim().toUpperCase();
    if (['ADR','ASSIGN_DRIVER'].includes(c)) return 1;
    if (['GTO','GOING_TO_ORIGIN'].includes(c)) return 2;
    if (['AAO','ARRIVED_AT_ORIGIN'].includes(c)) return 3;
    if (['CLT','COLLECTED'].includes(c)) return 4;
    if (['AAD','ARRIVED_AT_DESTINATION'].includes(c)) return 5;
    return 0;
  }

  private ifoodTerminalCode(code: unknown): string | null {
    const c = String(code || '').trim().toUpperCase();
    if (['CON','CONCLUDED'].includes(c)) return 'CONCLUDED';
    if (['CAN','CANCELLED','CANCELED'].includes(c)) return 'CANCELLED';
    return null;
  }

  private clearIfoodWorkflow() {
    return {ifoodWorkflowAction:null,ifoodWorkflowActionAt:null,ifoodWorkflowActionState:null,
      ifoodWorkflowRetryAt:null,ifoodWorkflowLeaseUntil:null,ifoodFinalizationPending:false,ifoodCancellationPending:false};
  }

  private verifiedIfoodEvents(events: any[], merchantId: string) {
    return events.filter(e=>e.merchantId===merchantId && ['POLLING','WEBHOOK_VERIFIED'].includes(e.verifiedSource));
  }

  // Historical reconciliation is read-only with respect to finances and local
  // terminal status. Never reopen, finish, refund or pay a historical delivery.
  private async reconcileClosedIfoodDelivery(row: DeliveryEntity, event?: any) {
    if (row.ifoodLogisticsDetached || !row.ifoodOrderId || !row.ifoodMerchantId || row.menuFlowOrderId ||
        ![StatusDelivery.FINISHED,StatusDelivery.CANCELED].includes(row.status)) return;
    if (event?.merchantId && event.merchantId !== row.ifoodMerchantId) return;
    const code = this.ifoodTerminalCode(event?.fullCode || event?.code);
    if (!code) return;
    const ts = Date.parse(String(event?.createdAt || ''));
    const previous = this.ifoodTerminalCode(row.ifoodStatus);
    if (previous && previous !== code && event?.fromRead !== true &&
        (!Number.isFinite(ts) || !row.ifoodLastEventAt || ts <= new Date(row.ifoodLastEventAt).getTime())) return;
    const result = await this.deliveryRepository.updateOne({id:row.id,status:row.status,ifoodOrderId:row.ifoodOrderId,
      ifoodMerchantId:row.ifoodMerchantId,ifoodStatus:row.ifoodStatus ?? null,ifoodLastEventAt:row.ifoodLastEventAt ?? null} as any,
      {$set:{...this.clearIfoodWorkflow(),ifoodStatus:code,externalStatus:code,logisticsStatus:code,
        ifoodLastEventCode:code==='CONCLUDED'?'CON':'CAN',ifoodLastEventFullCode:code,
        ...(Number.isFinite(ts)&&(!row.ifoodLastEventAt||ts>=new Date(row.ifoodLastEventAt).getTime())?{ifoodLastEventAt:new Date(ts)}:{})}} as any);
    if (!result.matchedCount) throw new ConflictException('Conciliação iFood concorrente; será reprocessada.');
  }

  private async recoverClosedIfoodDeliveries() {
    // Bounded rolling sweep: old records remain visible for manual review.
    // Include terminal rows with stale workflow flags irrespective of age.
    const now = new Date();
    const rows = await this.deliveryRepository.find({where:{ifoodOrderId:{$type:'string'},ifoodMerchantId:{$type:'string'},
      status:{$in:[StatusDelivery.FINISHED,StatusDelivery.CANCELED]},menuFlowOrderId:null,ifoodClosedWithoutDelivery:{$ne:true},ifoodLogisticsDetached:{$ne:true},
      $and:[{$or:[{ifoodTerminalRetryAt:null},{ifoodTerminalRetryAt:{$lte:now}}]},{$or:[
        {ifoodWorkflowAction:{$exists:true,$nin:[null,'']}},{ifoodWorkflowActionState:{$exists:true,$nin:[null,'']}},
        {ifoodFinalizationPending:true},{ifoodCancellationPending:true},
        {status:StatusDelivery.FINISHED,updatedAt:{$gte:new Date(Date.now()-7*86400000)},ifoodStatus:{$nin:['CON','CONCLUDED']}},
        {status:StatusDelivery.CANCELED,updatedAt:{$gte:new Date(Date.now()-7*86400000)},ifoodStatus:{$nin:['CAN','CANCELLED','CANCELED']}}]}]} as any,
      order:{ifoodTerminalRetryAt:'ASC'},take:10});
    for (const row of rows) {
      try {
        const claim = await this.deliveryRepository.updateOne({id:row.id,status:row.status,$or:[{ifoodTerminalRetryAt:null},{ifoodTerminalRetryAt:{$lte:now}}]} as any,
          {$set:{ifoodTerminalRetryAt:new Date(Date.now()+(row.ifoodCodeVerificationState==='VERIFIED' && row.ifoodFinalizationPending?30000:15*60000))}} as any);
        if (!claim.matchedCount || !row.ifoodMerchantId || !row.ifoodOrderId) continue;
        const recorded = this.ifoodTerminalCode(row.ifoodStatus);
        const matchesLocal = recorded === (row.status===StatusDelivery.FINISHED?'CONCLUDED':'CANCELLED');
        if (matchesLocal && (row.ifoodWorkflowAction || row.ifoodWorkflowActionState || row.ifoodFinalizationPending || row.ifoodCancellationPending)) {
          // Remove a stale operation against an already recorded terminal order (e.g. 5194).
          // This does not assert a new external status or change the financial record.
          await this.reconcileClosedIfoodDelivery(row,{merchantId:row.ifoodMerchantId,fullCode:recorded}); continue;
        }
        const events = this.verifiedIfoodEvents(await this.ifoodEventService.findByOrderId(row.ifoodOrderId),row.ifoodMerchantId)
          .filter(e=>this.ifoodTerminalCode(e.fullCode||e.code)&&Number.isFinite(Date.parse(e.createdAt||'')))
          .sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt));
        if (events.length && new Set(events.map(e=>this.ifoodTerminalCode(e.fullCode||e.code))).size===1 &&
            (!this.ifoodTerminalCode(row.ifoodStatus)||this.ifoodTerminalCode(row.ifoodStatus)===this.ifoodTerminalCode(events[0].fullCode||events[0].code))) {
          await this.reconcileClosedIfoodDelivery(row,events[0]); continue;
        }
        const age=Date.now()-new Date(row.createdAt || 0).getTime();
        if (!Number.isFinite(age) || age<0 || age>8*3600000) {
          await this.deliveryRepository.updateOne({id:row.id,status:row.status} as any,{$set:{ifoodTerminalRetryAt:new Date(Date.now()+86400000)}} as any);
          continue;
        }
        const external=await this.getIfoodConclusionStatus(row.ifoodOrderId,row.ifoodMerchantId);
        if (this.ifoodTerminalCode(external.status)) await this.reconcileClosedIfoodDelivery(row,{merchantId:row.ifoodMerchantId,fullCode:external.status,fromRead:true});
      } catch (error:any) { this.logger.warn(`Conciliação histórica iFood ${row.id}: ${error?.message || error}`); }
    }
  }

  // Persisted lease + per-action state. An accepted 202 is not a confirmation.
  // A lost HTTP response is deliberately NOT blindly retried; matching events
  // reconcile it. A definite 429/401 can be safely retried after a delay.
  async retryIfoodWorkflow() {
    if (!this.ifoodHistoryRunning) {
      this.ifoodHistoryRunning = true;
      void this.recoverClosedIfoodDeliveries().catch(error=>this.logger.warn(`Conciliação histórica: ${error?.message || error}`)).finally(()=>{this.ifoodHistoryRunning=false;});
    }
    // Terminal recovery must not wait behind a large batch of movement POSTs.
    if (!this.ifoodTerminalRunning) {
      this.ifoodTerminalRunning = true;
      void this.recoverActiveIfoodTerminal().catch(error=>this.logger.warn(`Conciliação terminal iFood: ${error?.message || error}`)).finally(()=>{this.ifoodTerminalRunning=false;});
    }
    if (this.ifoodWorkflowRunning) return;
    this.ifoodWorkflowRunning = true;
    try {
      const rows = await this.deliveryRepository.find({where:{ifoodWorkflowV2:true,isActive:true,
        status:{$in:[StatusDelivery.ONCOURSE,StatusDelivery.ARRIVED_AT_STORE,StatusDelivery.COLLECTED,StatusDelivery.ARRIVED_AT_DESTINATION,StatusDelivery.AWAITING_CODE]},
        ifoodCancellationPending:{$ne:true},ifoodFinalizationPending:{$ne:true},
        ifoodStatus:{$nin:['CON','CONCLUDED','CAN','CANCELLED','CANCELED']},
        $and:[{$or:[{ifoodArrivedAtDestinationSynced:{$ne:true}},{ifoodWorkflowAction:{$exists:true,$nin:[null,'']}}]},{$or:[{ifoodWorkflowRetryAt:null},{ifoodWorkflowRetryAt:{$lte:new Date()}}]},{$or:[{ifoodWorkflowLeaseUntil:null},{ifoodWorkflowLeaseUntil:{$lte:new Date()}}]}]} as any,
        order:{ifoodWorkflowRetryAt:'ASC'},take:50});
      for (let i=0;i<rows.length;i+=4) {
        await Promise.all(rows.slice(i,i+4).map(async row=>{
          try {
            let current=row;
            for(let n=0;n<(this.simpleIfoodWorkflow()?5:1);n++) {
              const flags=['ifoodAssignDriverSynced','ifoodGoingToOriginSynced','ifoodArrivedAtOriginSynced','ifoodDispatchSynced','ifoodArrivedAtDestinationSynced'] as const;
              const before=flags.filter(flag=>current[flag]).length;
              await this.advanceIfoodWorkflow(current);
              if(!this.simpleIfoodWorkflow()) break;
              current=await this.deliveryRepository.findOneByOrFail({id:row.id});
              if(!current.isActive || current.status===StatusDelivery.FINISHED || current.status===StatusDelivery.CANCELED || current.ifoodFinalizationPending || current.ifoodCancellationPending || flags.filter(flag=>current[flag]).length<=before || (current.ifoodWorkflowRetryAt && new Date(current.ifoodWorkflowRetryAt).getTime()>Date.now())) break;
            }
          } catch (error:any) { this.logger.warn(`Fila de ações iFood ${row.id}: ${error?.message || error}`); }
        }));
      }
      const refunds = await this.deliveryRepository.find({where:{status:StatusDelivery.CANCELED,ifoodCancellationRefundPending:true} as any,take:25});
      for (const row of refunds) {
        try {
          if (!row.ifoodOrderId || row.menuFlowOrderId) continue;
          await this.refundCreditForCanceledDelivery(row,'Crédito estornado por cancelamento confirmado pelo iFood.',row.ifoodOrderId);
          await this.deliveryRepository.updateOne({id:row.id,status:StatusDelivery.CANCELED} as any,{$set:{ifoodCancellationRefundPending:false}} as any);
        } catch (error:any) { this.logger.warn(`Estorno iFood pendente ${row.id}: ${error?.message || error}`); }
      }
    } catch (error:any) { this.logger.error(`Fila de ações iFood: ${error?.message || error}`); }
    finally { this.ifoodWorkflowRunning = false; }
  }

  private async recoverActiveIfoodTerminal() {
    const now = new Date();
    // Include waiting/free orders: a store can conclude directly in Gestor
    // without any local finalization flag. Retry timestamps distribute load.
    const pending = await this.deliveryRepository.find({where:{isActive:true,ifoodOrderId:{$type:'string'},ifoodMerchantId:{$type:'string'},
      menuFlowOrderId:null,source:{$ne:'MENU_FLOW'},ifoodLogisticsDetached:{$ne:true},ifoodClosedWithoutDelivery:{$ne:true},
      status:{$nin:[StatusDelivery.CANCELED,StatusDelivery.FINISHED]},
      $and:[{$or:[
        {status:{$in:[StatusDelivery.AWAITING_RELEASE,StatusDelivery.PENDING]}},
        {ifoodStatus:{$in:['CON','CONCLUDED','CAN','CANCELLED','CANCELED']}},
        {ifoodCancellationPending:true},{ifoodFinalizationPending:true},
        {ifoodWorkflowV2:true,status:{$in:[StatusDelivery.ARRIVED_AT_DESTINATION,StatusDelivery.AWAITING_CODE]}},
      ]},{$or:[{ifoodTerminalRetryAt:null},{ifoodTerminalRetryAt:{$lte:now}}]}]} as any,
      order:{ifoodTerminalRetryAt:'ASC'},take:25});
    for(let i=0;i<pending.length;i+=4)await Promise.all(pending.slice(i,i+4).map(async row=>{
      try {
        if(!row.ifoodMerchantId||!row.ifoodOrderId||row.menuFlowOrderId||row.source==='MENU_FLOW')return;
        const waiting=[StatusDelivery.AWAITING_RELEASE,StatusDelivery.PENDING].includes(row.status);
        const recorded=this.ifoodTerminalCode(row.ifoodStatus);
        const age=Date.now()-new Date(row.createdAt||0).getTime();
        const delay=waiting||recorded ? (age>86400000?300000:120000):30000;
        const claim=await this.deliveryRepository.updateOne({id:row.id,isActive:true,status:row.status,
          ifoodOrderId:row.ifoodOrderId,ifoodMerchantId:row.ifoodMerchantId,
          $or:[{ifoodTerminalRetryAt:null},{ifoodTerminalRetryAt:{$lte:now}}]} as any,
          {$set:{ifoodTerminalRetryAt:new Date(Date.now()+delay)}} as any);
        if(!claim.matchedCount)return;
        // Prefer persisted official events, even if already ACKed/processed.
        const evidence=verifiedTerminalEvidence(await this.ifoodEventService.findByOrderId(row.ifoodOrderId),row.ifoodMerchantId,row.ifoodOrderId);
        if(evidence.conflict){
          this.logger.warn('Eventos terminais conflitantes iFood: '+row.id);
          return;
        }
        if(evidence.event){
          const code=this.ifoodTerminalCode(evidence.event.fullCode||evidence.event.code);
          if(recorded&&recorded!==code){this.logger.warn('Conclusão/cancelamento divergente: '+row.id);return;}
          if(code==='CONCLUDED')await this.finishDeliveryFromIfood(row.ifoodOrderId,evidence.event);
          else await this.cancelDeliveryFromIfood(row.ifoodOrderId,evidence.event);
          return;
        }
        if(!recorded&&this.simpleIfoodWorkflow()&&row.ifoodCodeVerificationState==='VERIFIED'&&row.ifoodCodeVerifiedAt&&await this.finishVerifiedIfoodLocally(row))return;
        const external=await this.getIfoodConclusionStatus(row.ifoodOrderId,row.ifoodMerchantId);
        if(external.isConcluded)await this.finishDeliveryFromIfood(row.ifoodOrderId,{orderId:row.ifoodOrderId,merchantId:row.ifoodMerchantId,fullCode:'CONCLUDED',fromRead:true});
        else if(['CAN','CANCELLED','CANCELED'].includes(external.status))await this.cancelDeliveryFromIfood(row.ifoodOrderId,{orderId:row.ifoodOrderId,merchantId:row.ifoodMerchantId,fullCode:'CANCELLED',fromRead:true});
      }catch(error:any){this.logger.warn('Conciliação iFood '+row.id+': '+(error?.message||error));}
    }));
  }

  private async advanceIfoodWorkflow(row: DeliveryEntity) {
    if (!row.motoboy?.id || !row.ifoodOrderId || !row.ifoodMerchantId || row.menuFlowOrderId || row.source==='MENU_FLOW' || this.ifoodTerminalCode(row.ifoodStatus)) return;
    const lease = new Date(Date.now() + 300000);
    const claim = await this.deliveryRepository.updateOne({id:row.id,isActive:true,status:row.status,'motoboy.id':row.motoboy.id,
      ifoodCancellationPending:{$ne:true},ifoodFinalizationPending:{$ne:true},
      $or:[{ifoodWorkflowLeaseUntil:null},{ifoodWorkflowLeaseUntil:{$lte:new Date()}}]} as any,{$set:{ifoodWorkflowLeaseUntil:lease}} as any);
    if (!claim.matchedCount) return;
    const filter = {id:row.id,ifoodWorkflowLeaseUntil:lease,isActive:true,'motoboy.id':row.motoboy.id,status:{$nin:[StatusDelivery.FINISHED,StatusDelivery.CANCELED]},ifoodFinalizationPending:{$ne:true},ifoodCancellationPending:{$ne:true},ifoodStatus:{$nin:['CON','CONCLUDED','CAN','CANCELLED','CANCELED']}} as any;
    const save = async (fields:Record<string,any>) => {
      const result=await this.deliveryRepository.updateOne(filter,{$set:fields} as any);
      if (result.matchedCount && Object.prototype.hasOwnProperty.call(fields,'ifoodWorkflowActionState')) {
        try {
          const updated=await this.deliveryRepository.findOneByOrFail({id:row.id});
          this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(updated),updated.establishment?.cityId);
        } catch (error:any) { this.logger.warn(`Aviso de sincronização iFood ${row.id}: ${error?.message || error}`); }
      }
      return result;
    };
    try {
      const current = await this.deliveryRepository.findOneByOrFail({id:row.id});
      if (!current.isActive || current.menuFlowOrderId || current.source==='MENU_FLOW' || current.ifoodCancellationPending || current.ifoodFinalizationPending || this.ifoodTerminalCode(current.ifoodStatus) || current.motoboy?.id !== row.motoboy.id || current.ifoodOrderId !== row.ifoodOrderId || current.ifoodMerchantId !== row.ifoodMerchantId) return;
      const o = row.ifoodOrderId, m = row.ifoodMerchantId;
      const steps = [
        {action:'assignDriver',flag:'ifoodAssignDriverSynced',codes:['ADR','ASSIGN_DRIVER'],allowed:Boolean(current.onCoursedAt),run:()=>this.ifoodOrdersService.assignDriver(o,current.motoboy,m)},
        {action:'goingToOrigin',flag:'ifoodGoingToOriginSynced',codes:['GTO','GOING_TO_ORIGIN'],allowed:Boolean(current.onCoursedAt),run:()=>this.ifoodOrdersService.notifyGoingToOrigin(o,m)},
        {action:'arrivedAtOrigin',flag:'ifoodArrivedAtOriginSynced',codes:['AAO','ARRIVED_AT_ORIGIN'],allowed:Boolean(current.arrivedAtStoreAt),run:()=>this.ifoodOrdersService.notifyArrivedAtOrigin(o,m)},
        {action:'dispatch',flag:'ifoodDispatchSynced',codes:['CLT','COLLECTED','DSP','DISPATCHED'],allowed:Boolean(current.collectedAt),run:()=>this.ifoodOrdersService.dispatchLogisticsOrder(o,m)},
        {action:'arrivedAtDestination',flag:'ifoodArrivedAtDestinationSynced',codes:['AAD','ARRIVED_AT_DESTINATION'],allowed:Boolean(current.arrivedAtDestinationAt),run:()=>this.ifoodOrdersService.notifyArrivedAtDestination(o,m)},
      ];
      const step = steps.find(s=>!(current as any)[s.flag]);
      if (!step || !step.allowed) {
        const old = steps.find(s=>s.action===current.ifoodWorkflowAction);
        if (old && (current as any)[old.flag]) await save({ifoodWorkflowAction:null,ifoodWorkflowActionAt:null,ifoodWorkflowActionState:null,ifoodWorkflowRetryAt:new Date(Date.now()+15000)});
        else await save({ifoodWorkflowRetryAt:new Date(Date.now()+15000)});
        return;
      }
      // Recover confirmed, order-scoped milestones even if the event was
      // persisted before this worker reserved its next action. Never use a
      // generic DSP from before the dispatch request as proof of that POST.
      const allEvents = this.verifiedIfoodEvents(await this.ifoodEventService.findByOrderId(o),m);
      const created = new Date(current.createdAt || current.ifoodWorkflowActionAt || current.onCoursedAt || Date.now()).getTime();
      const known = allEvents.filter(e=>Number.isFinite(Date.parse(e.createdAt || '')) && Date.parse(e.createdAt || '')>=created-1000);
      const knownTerminal=known.filter(e=>this.ifoodTerminalCode(e.fullCode||e.code));
      if (knownTerminal.length) {
        const codes=new Set(knownTerminal.map(e=>this.ifoodTerminalCode(e.fullCode||e.code)));
        if (codes.size===1) {
          const event=knownTerminal.sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt))[0];
          if (this.ifoodTerminalCode(event.fullCode||event.code)==='CONCLUDED') await this.finishDeliveryFromIfood(o,event);
          else await this.cancelDeliveryFromIfood(o,event);
        } else {
          // Conflicting terminal events must not be resolved by the movement worker.
          await save({ifoodWorkflowActionState:'UNCERTAIN',ifoodWorkflowLastOutcome:'CONFLICTING_TERMINAL_EVENTS',ifoodWorkflowRetryAt:new Date(Date.now()+30000)});
        }
        return;
      }
      const knownRank = Math.max(0,...known.flatMap(e=>[e.code,e.fullCode].map(c=>this.ifoodProgressRank(c))));
      const nextRank=steps.indexOf(step)+1;
      if (knownRank>=nextRank && !known.some(e=>this.ifoodTerminalCode(e.fullCode||e.code))) {
        const flags:Record<string,boolean>={};
        steps.forEach((s,i)=>{if(i<knownRank && s.allowed) flags[s.flag]=true;});
        const old = steps.find(s=>s.action===current.ifoodWorkflowAction);
        if (!current.ifoodWorkflowAction || (old && (flags[old.flag] || (current as any)[old.flag]))) {
          await save({...flags,ifoodWorkflowAction:null,ifoodWorkflowActionAt:null,ifoodWorkflowActionState:null,ifoodWorkflowLastOutcome:'VERIFIED_EVENT',ifoodWorkflowRetryAt:new Date()});
          return;
        }
      }
      if (this.simpleIfoodWorkflow() && current.ifoodWorkflowAction===step.action && current.ifoodWorkflowActionAt &&
          (current.ifoodWorkflowActionState==='ACCEPTED' || (current.ifoodWorkflowActionState==='UNCERTAIN' && current.ifoodWorkflowLastHttpStatus===202 && current.ifoodWorkflowLastOutcome==='ASYNC_ACCEPTED'))) {
        await save({[step.flag]:true,ifoodWorkflowAction:null,ifoodWorkflowActionAt:null,ifoodWorkflowActionState:null,ifoodWorkflowLastOutcome:'ASYNC_SUBMITTED',ifoodWorkflowRetryAt:new Date()});
        return;
      }
      if (current.ifoodWorkflowAction && current.ifoodWorkflowAction !== step.action) {
        const old=steps.find(s=>s.action===current.ifoodWorkflowAction);
        if (old && (current as any)[old.flag]) await save({ifoodWorkflowAction:null,ifoodWorkflowActionAt:null,ifoodWorkflowActionState:null,ifoodWorkflowRetryAt:new Date()});
        else await save({ifoodWorkflowActionState:'UNCERTAIN',ifoodWorkflowLastOutcome:'ACTION_MISMATCH',ifoodWorkflowRetryAt:new Date(Date.now()+30000)});
        return;
      }
      if (current.ifoodWorkflowAction === step.action && current.ifoodWorkflowActionAt) {
        const requested = new Date(current.ifoodWorkflowActionAt).getTime();
        const scoped = allEvents.filter(e=>Number.isFinite(Date.parse(e.createdAt || '')) && Date.parse(e.createdAt || '') >= requested - 1000);
        const rank = steps.indexOf(step)+1;
        // DDCR only establishes code eligibility, not physical arrival.
        // Mark only milestones already performed locally, never fabricate timestamps.
        const terminalEvents = scoped.filter(e=>this.ifoodTerminalCode(e.fullCode||e.code));
        const terminalCodes = new Set(terminalEvents.map(e=>this.ifoodTerminalCode(e.fullCode||e.code)));
        if (terminalCodes.size===1) {
          const event=terminalEvents[0];
          if (this.ifoodTerminalCode(event.fullCode||event.code)==='CONCLUDED') await this.finishDeliveryFromIfood(o,event);
          else await this.cancelDeliveryFromIfood(o,event);
          return;
        }
        let confirmedRank = Math.max(0,...scoped.flatMap(e=>[e.code,e.fullCode].map(c=>Math.max(this.ifoodProgressRank(c),step.codes.includes(String(c||'').toUpperCase())?rank:0))));
        if (confirmedRank<rank && Date.now()-requested>=30000) {
          // Read only. Generic order state is useful for terminal reconciliation;
          // only explicit logistics milestones may acknowledge movement.
          const external = await this.getIfoodConclusionStatus(o,m);
          if (this.ifoodTerminalCode(external.status)) {
            if (external.isConcluded) await this.finishDeliveryFromIfood(o,{orderId:o,merchantId:m,fullCode:'CONCLUDED',fromRead:true});
            else await this.cancelDeliveryFromIfood(o,{orderId:o,merchantId:m,fullCode:'CANCELLED',fromRead:true});
            return;
          }
          confirmedRank = Math.max(this.ifoodProgressRank(external.status),step.action==='dispatch' && ['DSP','DISPATCHED'].includes(external.status)?4:0);
        }
        if (confirmedRank>=rank) {
          const flags:Record<string,boolean> = {};
          steps.forEach((s,i)=>{if (i<confirmedRank && s.allowed) flags[s.flag]=true;});
          await save({...flags,ifoodWorkflowAction:null,ifoodWorkflowActionAt:null,ifoodWorkflowActionState:null,ifoodWorkflowRetryAt:new Date()});
          return;
        }
        if (current.ifoodWorkflowActionState !== 'RETRY') {
          await save({ifoodWorkflowRetryAt:new Date(Date.now()+(Date.now()-requested>=30000?30000:15000)),...(Date.now()-requested>180000?{ifoodWorkflowActionState:'UNCERTAIN'}:{})});
          return;
        }
      }
      if (current.ifoodWorkflowAction && !current.ifoodWorkflowActionAt) {
        await save({ifoodWorkflowActionState:'UNCERTAIN',ifoodWorkflowLastOutcome:'MISSING_REQUEST_TIMESTAMP',ifoodWorkflowRetryAt:new Date(Date.now()+30000)});
        return;
      }
      // Persist the request before the external side effect. If the dyno dies,
      // the next worker reconciles events rather than sending a duplicate.
      const reserved = await save({ifoodWorkflowAction:step.action,ifoodWorkflowActionAt:new Date(),ifoodWorkflowActionState:'REQUESTING',ifoodWorkflowLastHttpStatus:null,ifoodWorkflowLastOutcome:null,ifoodWorkflowRetryAt:new Date(Date.now()+15000)});
      if (!reserved.matchedCount) return;
      try {
        const response = await step.run();
        if ([200,204].includes(response?.httpStatus) && response?.success === true) await save({[step.flag]:true,ifoodWorkflowAction:null,ifoodWorkflowActionAt:null,ifoodWorkflowActionState:null,ifoodWorkflowLastHttpStatus:response.httpStatus,ifoodWorkflowLastOutcome:'SYNC_CONFIRMED',ifoodWorkflowRetryAt:new Date()});
        else if (this.simpleIfoodWorkflow() && response?.httpStatus===202 && response?.success===true) await save({[step.flag]:true,ifoodWorkflowAction:null,ifoodWorkflowActionAt:null,ifoodWorkflowActionState:null,ifoodWorkflowLastHttpStatus:202,ifoodWorkflowLastOutcome:'ASYNC_SUBMITTED',ifoodWorkflowRetryAt:new Date()});
        else await save({ifoodWorkflowActionState:response?.httpStatus === 202 && response?.success === true ? 'ACCEPTED' : 'UNCERTAIN',ifoodWorkflowLastHttpStatus:response?.httpStatus ?? null,ifoodWorkflowLastOutcome:response?.httpStatus===202?'ASYNC_ACCEPTED':'UNCONFIRMED_RESPONSE',ifoodWorkflowRetryAt:new Date(Date.now()+15000)});
      } catch (error:any) {
        const retryable=[401,429].includes(error?.ifoodHttpStatus) || (this.simpleIfoodWorkflow() && step.action!=='assignDriver' && [409,412].includes(error?.ifoodHttpStatus));
        await save({ifoodWorkflowActionState:retryable?'RETRY':'UNCERTAIN',ifoodWorkflowLastHttpStatus:error?.ifoodHttpStatus ?? null,ifoodWorkflowLastOutcome:retryable?'RETRYABLE_REJECTION':'UNCONFIRMED_ERROR',ifoodWorkflowRetryAt:new Date(Date.now()+30000)});
        throw error;
      }
    } finally { await this.deliveryRepository.updateOne({id:row.id,ifoodWorkflowLeaseUntil:lease} as any,{$set:{ifoodWorkflowLeaseUntil:null}} as any); }
  }


  async onModuleInit() {
    await this.ensureDeliveryIndexes();
    // New indexes can take time on a large delivery collection. Do not block
    // application startup (Heroku boot timeout); existing indexes stay intact.
    void this.ensureDeliveryIndexList(IFOOD_PERFORMANCE_INDEXES).catch(error => {
      this.logger.error('Falha ao preparar índices de desempenho iFood.', error?.stack || error);
    });
  }

  private async ensureDeliveryIndexes() {
    const indexes: DeliveryIndex[] = [
      { keys: { status: 1 }, options: { name: 'IDX_DELIVERIES_STATUS' } },
      {
        keys: { 'establishment.cityId': 1 },
        options: { name: 'IDX_DELIVERIES_CITY_ID' },
      },
      {
        keys: { 'motoboy.id': 1 },
        options: { name: 'IDX_DELIVERIES_MOTOBOY_ID' },
      },
      {
        keys: { 'establishment.id': 1 },
        options: { name: 'IDX_DELIVERIES_ESTABLISHMENT_ID' },
      },
      {
        keys: { createdAt: -1 },
        options: { name: 'IDX_DELIVERIES_CREATED_AT' },
      },
      {
        keys: { updatedAt: -1 },
        options: { name: 'IDX_DELIVERIES_UPDATED_AT' },
      },
      {
        keys: { finishedAt: -1 },
        options: { name: 'IDX_DELIVERIES_FINISHED_AT' },
      },
      { keys: { isActive: 1 }, options: { name: 'IDX_DELIVERIES_IS_ACTIVE' } },
      {
        keys: { isActive: 1, 'establishment.cityId': 1, createdAt: -1 },
        options: { name: 'IDX_DELIVERIES_ACTIVE_CITY_CREATED_AT' },
      },
      {
        keys: {
          isActive: 1,
          status: 1,
          'establishment.cityId': 1,
          finishedAt: -1,
        },
        options: { name: 'IDX_DELIVERIES_ACTIVE_STATUS_CITY_FINISHED_AT' },
      },
      {
        keys: {
          isActive: 1,
          status: 1,
          'establishment.cityId': 1,
          createdAt: -1,
        },
        options: { name: 'IDX_DELIVERIES_ACTIVE_STATUS_CITY_CREATED_AT' },
      },
      {
        keys: { isActive: 1, 'motoboy.id': 1, finishedAt: -1 },
        options: { name: 'IDX_DELIVERIES_ACTIVE_MOTOBOY_FINISHED_AT' },
      },
      {
        keys: { isActive: 1, 'establishment.id': 1, finishedAt: -1 },
        options: { name: 'IDX_DELIVERIES_ACTIVE_ESTABLISHMENT_FINISHED_AT' },
      },
      {
        keys: { isActive: 1, 'motoboy.id': 1, status: 1, createdAt: -1 },
        options: { name: 'IDX_DELIVERIES_ACTIVE_MOTOBOY_STATUS_CREATED_AT' },
      },
      {
        keys: { menuFlowSyncPending: 1, source: 1 },
        options: {},
      },
      {
        keys: {
          'establishment.cityId': 1,
          'motoboy.id': 1,
          status: 1,
          finishedAt: 1,
        },
        options: {},
      },
      {
        keys: { menuFlowOrderId: 1 },
        options: {},
      },
      {
        keys: {
          'establishment.cityId': 1,
          'establishment.id': 1,
          isActive: 1,
          createdAt: 1,
          status: 1,
        },
        options: {},
      },
      {
        keys: { status: 1, ifoodTerminalRetryAt: 1, updatedAt: -1 },
        options: { name: 'IDX_DELIVERIES_IFOOD_TERMINAL_RETRY', partialFilterExpression: {ifoodOrderId:{$type:'string'}} },
      },
      {
        keys: { ifoodWorkflowV2: 1, isActive: 1, ifoodWorkflowRetryAt: 1 },
        options: { name: 'IDX_DELIVERIES_IFOOD_WORKFLOW_RETRY', partialFilterExpression: {ifoodWorkflowV2:true} },
      },
      {
        keys: { ifoodOrderId: 1, ifoodMerchantId: 1 },
        options: {
          name: 'IDX_DELIVERIES_IFOOD_ORDER_MERCHANT_UNIQUE',
          unique: true,
          partialFilterExpression: {
            ifoodOrderId: { $type: 'string' },
            ifoodMerchantId: { $type: 'string' },
          },
        },
      },
    ];

    await this.ensureDeliveryIndexList(indexes);
  }

  private async ensureDeliveryIndexList(indexes: readonly DeliveryIndex[]) {
    for (const index of indexes) {
      try {
        await this.deliveryRepository.createCollectionIndex(
          index.keys,
          index.options,
        );
        const indexLabel =
          (index.options as any)?.name || JSON.stringify(index.keys);
        this.logger.log(`Índice MongoDB garantido em delivery: ${indexLabel}`);
      } catch (error: any) {
        const indexLabel =
          (index.options as any)?.name || JSON.stringify(index.keys);
        this.logger.error(
          `Falha ao garantir índice MongoDB em delivery: ${indexLabel}. keys=${JSON.stringify(index.keys)} unique=${Boolean((index.options as any).unique)} code=${error?.code || 'N/A'} codeName=${error?.codeName || 'N/A'} message=${error?.message || error}. Rode npm run diagnose:mongo no Heroku para localizar documentos duplicados/incompatíveis.`,
          error?.stack,
        );
      }
    }
  }

  private shouldSyncIfoodInBackground(status?: StatusDelivery) {
    void status;
    return false;
  }

  private syncIfoodInBackground(
    previousDelivery: DeliveryEntity,
    nextDelivery: DeliveryEntity,
    deliveryData: UpdateDeliveryDto,
  ) {
    void this.syncIfoodIfNeeded(
      previousDelivery,
      nextDelivery,
      deliveryData,
    ).catch((error: any) => {
      this.logger.error(
        `Falha assíncrona ao sincronizar delivery ${previousDelivery.id} com iFood.`,
        error?.stack || error,
      );
    });
  }

  private async refundCreditForCanceledDelivery(
    delivery: DeliveryEntity,
    reason: string,
    ifoodOrderId?: string,
  ) {
    // Menu Flow imports never consume iFood credits, so they must not refund them.
    if (delivery?.source === 'MENU_FLOW') return;
    const establishmentId = delivery?.establishment?.id;
    if (!establishmentId) {
      return;
    }

    await this.ifoodCreditsService.refundCreditForOrder(
      establishmentId,
      ifoodOrderId || delivery.id,
      reason,
    );
  }

  private sendStatusNotificationInBackground(
    subscriptionId: string,
    message: string,
  ) {
    void sendNotificationsFor([subscriptionId], message).catch((error: any) => {
      this.logger.warn(
        `Falha assíncrona ao enviar notificação de status da entrega. ${error?.message || error}`,
      );
    });
  }

  private notifyNewDeliveryInBackground(
    newDelivery: DeliveryEntity,
    deliveryStatus: StatusDelivery,
    establishment: UserEntity,
    motoboy: UserEntity | null,
    userFinded: UserEntity,
  ) {
    const newLog = {
      id: uuid(),
      where: 'Criação de um delivery',
      type: 'Log para notificações',
      error: 'Sem error',
      user: userFinded,
      status: 'Notificação enviada.',
    };

    const notifyPromise =
      deliveryStatus !== StatusDelivery.ONCOURSE
        ? this.sendNotificationsToRelevantUsers(
            newDelivery.establishment.name,
            newDelivery.establishment.cityId,
          )
        : this.sendAssignedMotoboyNotification(establishment, motoboy);

    void notifyPromise.catch(async (error) => {
      newLog.error = `${error}`;
      newLog.status = 'Notificação não enviada devido ao error';

      try {
        await this.logRepository.save(newLog);
      } catch (logError: any) {
        this.logger.warn(
          `Falha ao salvar log de erro de notificação: ${logError?.message || logError}`,
        );
      }
    });
  }

  private async sendAssignedMotoboyNotification(
    establishment: UserEntity,
    motoboy: UserEntity | null,
  ) {
    const subscriptionId = motoboy?.notification?.subscriptionId;

    if (!subscriptionId) {
      return;
    }

    await sendNotificationsFor(
      [subscriptionId],
      `Você foi atribuido a uma entrega no estabelecimento: ${establishment.name}`,
    );
  }

  async listDeliveries(
    user: UserRequest,
    queryParams: ListDeliveriesQueryDTO,
  ): Promise<ListDeliverysResult> {
    const requestStartedAt = Date.now();
    const userForRequest = await this.findOneUserById(user.id);

    const page = Number(queryParams.page || 1);
    const itemsPerPageParam = Number(queryParams.itemsPerPage || 100);
    const skip = (page - 1) * itemsPerPageParam;
    const take = itemsPerPageParam;
    const where = this.buildDeliveriesWhere(userForRequest, queryParams);

    const shouldIncludeDashboardCounts = this.parseBooleanQuery(
      queryParams.includeDashboardCounts,
    );
    const dashboardCountsPromise = shouldIncludeDashboardCounts
      ? this.getDashboardCountsByUser(userForRequest, queryParams)
      : Promise.resolve(undefined);

    const queryStartedAt = Date.now();
    const [deliveries, count, dashboardCounts] = await Promise.all([
      this.deliveryRepository.find({
        relations: { motoboy: true, establishment: true },
        where,
        skip,
        take,
        order: { createdAt: 'ASC' } as any,
      }),
      this.deliveryRepository.count(where),
      dashboardCountsPromise,
    ]);
    const queryDurationMs = Date.now() - queryStartedAt;

    const ifoodLinks = await this.ifoodOrderLinkService.findByDeliveryIds(
      deliveries.map((delivery) => delivery.id),
    );
    const ifoodLinkByDeliveryId = new Map(
      ifoodLinks.map((link) => [link.deliveryId, link]),
    );
    const deliveriesWithSource = deliveries.map((delivery) => {
      const ifoodLink = ifoodLinkByDeliveryId.get(delivery.id);

      return {
        ...delivery,
        isIfoodOrder: Boolean(ifoodLink || delivery.ifoodOrderId),
        ifoodOrderId: ifoodLink?.ifoodOrderId ?? delivery.ifoodOrderId ?? null,
        ifoodDisplayId: ifoodLink?.ifoodDisplayId ?? delivery.ifoodDisplayId ?? null,
        ifoodMerchantId: ifoodLink?.merchantId ?? delivery.ifoodMerchantId ?? null,
        ifoodMerchantName: ifoodLink?.merchantName ?? delivery.ifoodMerchantName ?? null,
      };
    });

    const totalDurationMs = Date.now() - requestStartedAt;
    this.logger.log(
      `GET /api/delivery performance userId=${userForRequest.id} userType=${userForRequest.type} filters=${JSON.stringify(
        queryParams,
      )} returned=${deliveries.length} total=${count} dbQueryMs=${queryDurationMs} totalMs=${totalDurationMs}`,
    );

    return ListDeliverysResult.fromEntities(
      deliveriesWithSource as any,
      deliveries.length,
      page,
      count,
      dashboardCounts,
    );
  }

  async getDashboardCounts(
    user: UserRequest,
    queryParams: ListDeliveriesQueryDTO = {} as ListDeliveriesQueryDTO,
  ) {
    const userForRequest = await this.findOneUserById(user.id);

    return this.getDashboardCountsByUser(userForRequest, queryParams);
  }

  private async getDashboardCountsByUser(
    userForRequest: UserEntity,
    queryParams: ListDeliveriesQueryDTO = {} as ListDeliveriesQueryDTO,
  ) {
    const countQueryParams = this.applyDashboardCityFilter(
      userForRequest,
      queryParams,
    );
    const dateRange = this.resolveDashboardDateRange(countQueryParams);

    this.logger.log(
      `delivery_counts userId=${userForRequest.id} userType=${userForRequest.type} cityId=${
        countQueryParams.cityId || 'N/A'
      } createdIn=${dateRange.createdIn} createdUntil=${dateRange.createdUntil}`,
    );

    if (
      userForRequest.type === UserType.SUPERADMIN &&
      !countQueryParams.cityId
    ) {
      return {
        pending: 0,
        assigned: 0,
        waitingRelease: 0,
        totalEntregas: 0,
        valorAdminPorEntrega: 0,
        totalValorAdmin: 0,
        totalReceitaPlataforma: 0,
        totalRepasseMotoboys: 0,
        pendingFeeCount: 0,
        pendingPayoutCount: 0,
        cityId: null,
        cityName: null,
        createdIn: dateRange.createdIn,
        createdUntil: dateRange.createdUntil,
        weekStartsOn: 'TUESDAY',
        weekEndsOn: 'MONDAY',
      };
    }

    const pendingWhere = this.buildDeliveriesWhere(userForRequest, {
      ...countQueryParams,
      status: StatusDelivery.PENDING,
    } as ListDeliveriesQueryDTO);
    Object.assign(
      pendingWhere,
      this.buildDashboardDateWhere(StatusDelivery.PENDING, dateRange),
    );

    const assignedWhere = this.buildAssignedDeliveriesWhere(
      userForRequest,
      countQueryParams,
    );
    Object.assign(
      assignedWhere,
      this.buildDashboardDateWhere(StatusDelivery.ONCOURSE, dateRange),
    );

    const waitingReleaseWhere = this.buildDeliveriesWhere(userForRequest, {
      ...countQueryParams,
      status: StatusDelivery.AWAITING_RELEASE,
    } as ListDeliveriesQueryDTO);
    Object.assign(
      waitingReleaseWhere,
      this.buildDashboardDateWhere(StatusDelivery.AWAITING_RELEASE, dateRange),
    );

    const adminFinancialWhere = this.buildDeliveriesWhere(userForRequest, {
      ...countQueryParams,
      status: StatusDelivery.FINISHED,
    } as ListDeliveriesQueryDTO);
    Object.assign(
      adminFinancialWhere,
      this.buildDashboardDateWhere(StatusDelivery.FINISHED, dateRange),
    );

    try {
      const [pending, assigned, waitingRelease, totalEntregas, city] =
        await Promise.all([
          this.deliveryRepository.count(pendingWhere),
          this.deliveryRepository.count(assignedWhere),
          this.deliveryRepository.count(waitingReleaseWhere),
          this.deliveryRepository.count(adminFinancialWhere),
          countQueryParams.cityId
            ? this.findCityEntityById(countQueryParams.cityId)
            : Promise.resolve(null),
        ]);

      const bairroMode = city?.feeMode === 'neighborhood';
      const valorAdminPorEntrega = bairroMode ? 0 : this.getAdminDeliveryFeeValue(city);
      // Repasse legado para entregas de taxa fixa sem snapshot de pagamento.
      // Entregas por bairro sempre usam o valor registrado no próprio pedido.
      const legacyMotoboyFee = this.getFixedMotoboyFeeValue(city);
      // Soma real por entrega, sem multiplicar tarifa fixa em cidades com bairros.
      const isLegacy = city?.feeModeActivatedAt ? {
        $and:[
          {$eq:[{$ifNull:['$feeResolutionStatus',null]},null]},
          {$lt:['$createdAt',city.feeModeActivatedAt]},
        ],
      } : {$literal:false};
      const pricedSnapshot = {$in:['$feeResolutionStatus',['FIXED','RESOLVED']]};
      const pendingSnapshot = {$eq:['$feeResolutionStatus','PENDING']};
      const legacyFixed = bairroMode ? isLegacy : {$literal:true};
      const chargeExpression = {$cond:[
        pricedSnapshot,
        {$ifNull:['$establishmentDeliveryCharge',0]},
        {$cond:[pendingSnapshot,0,{$cond:[legacyFixed,Number(city?.deliveryFeeValue || 0),0]}]},
      ]};
      const pendingExpression = {$cond:[
        pendingSnapshot,1,{$cond:[{$or:[pricedSnapshot,legacyFixed]},0,1]},
      ]};
      // Um pedido FIXED sem repasse salvo pode usar o repasse fixo da cidade.
      // Em pedidos RESOLVED (bairro), nunca usar valores atuais como substitutos.
      const hasSnapshotPayout = {$ne:[{$ifNull:['$motoboyDeliveryFee',null]},null]};
      const eligibleForLegacyPayout = {$or:[
        {$and:[{$eq:['$feeResolutionStatus','FIXED']},{$eq:[{$ifNull:['$ifoodOrderId',null]},null]}]},
        {$and:[{$eq:[{$ifNull:['$feeResolutionStatus',null]},null]},legacyFixed]},
      ]};
      const payoutKnownExpression = {$cond:[
        pendingSnapshot,false,
        {$cond:[hasSnapshotPayout,true,{$and:[
          eligibleForLegacyPayout,{$literal:legacyMotoboyFee !== null},
        ]}]},
      ]};
      const payoutExpression = {$cond:[
        pendingSnapshot,0,
        {$cond:[hasSnapshotPayout,{$ifNull:['$motoboyDeliveryFee',0]},
          {$cond:[eligibleForLegacyPayout,legacyMotoboyFee ?? 0,0]},
        ]},
      ]};
      const missingPayoutExpression = {$cond:[
        {$and:[{$eq:[pendingExpression,0]},{$eq:[payoutKnownExpression,false]}]},1,0,
      ]};
      const financialTotals = city
        ? await this.deliveryRepository.aggregate([
          {$match:adminFinancialWhere},
          {$group:{
            _id:null,
            total:{$sum:chargeExpression},
            pending:{$sum:pendingExpression},
            motoboyPayout:{$sum:payoutExpression},
            pendingPayout:{$sum:missingPayoutExpression},
          }},
        ]).toArray()
        : [];
      const totalAReceber = Number(financialTotals[0]?.total || 0);
      const totalRepasseMotoboys = Number(financialTotals[0]?.motoboyPayout || 0);
      const currencyRound = (value: number) => Math.round(value * 100) / 100;

      return {
        pending,
        assigned,
        waitingRelease,
        totalEntregas,
        valorAdminPorEntrega,
        totalValorAdmin: currencyRound(totalAReceber),
        // Saldo operacional previsto, não valor já liquidado ou lucro contábil.
        totalReceitaPlataforma: currencyRound(totalAReceber - totalRepasseMotoboys),
        totalRepasseMotoboys: currencyRound(totalRepasseMotoboys),
        feeMode: bairroMode ? 'neighborhood' : 'fixed',
        pendingFeeCount: Number(financialTotals[0]?.pending || 0),
        pendingPayoutCount: Number(financialTotals[0]?.pendingPayout || 0),
        cityId: city?.id?.toHexString?.() ?? countQueryParams.cityId ?? null,
        cityName: city?.name ?? null,
        createdIn: dateRange.createdIn,
        createdUntil: dateRange.createdUntil,
        weekStartsOn: 'TUESDAY',
        weekEndsOn: 'MONDAY',
      };
    } catch (error: any) {
      this.logger.error(
        `delivery_counts_error userId=${userForRequest.id} userType=${userForRequest.type} cityId=${
          countQueryParams.cityId || 'N/A'
        } createdIn=${dateRange.createdIn} createdUntil=${dateRange.createdUntil} message=${
          error?.message || error
        }`,
        error?.stack,
      );
      throw new BadRequestException(
        'Não foi possível carregar o contador de entregas.',
      );
    }
  }

  private resolveDashboardDateRange(
    queryParams: ListDeliveriesQueryDTO = {} as ListDeliveriesQueryDTO,
  ): DashboardDateRange {
    const startYmd =
      this.normalizeReportDateToYmd(queryParams.createdIn || null) ||
      this.getCurrentRappidexWeekYmdRange().start;
    const endYmd =
      this.normalizeReportDateToYmd(
        queryParams.createdUntil || queryParams.createdIn || null,
      ) || this.getCurrentRappidexWeekYmdRange().end;

    return {
      createdIn: startYmd,
      createdUntil: endYmd,
      start: this.createDashboardDate(startYmd),
      end: this.createDashboardDate(endYmd, true),
    };
  }

  private buildDashboardDateWhere(
    _status: StatusDelivery,
    dateRange: DashboardDateRange,
  ) {
    return { createdAt: { $gte: dateRange.start, $lte: dateRange.end } };
  }

  private getCurrentRappidexWeekYmdRange(referenceDate = new Date()) {
    const date = new Date(referenceDate);
    const weekStartDay = 2;
    const diffToTuesday = (date.getDay() - weekStartDay + 7) % 7;
    const start = new Date(date);
    start.setDate(date.getDate() - diffToTuesday);
    const end = new Date(start);
    end.setDate(start.getDate() + 6);

    return {
      start: this.formatDashboardDateToYmd(start),
      end: this.formatDashboardDateToYmd(end),
    };
  }

  private formatDashboardDateToYmd(date: Date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');

    return `${year}-${month}-${day}`;
  }

  private createDashboardDate(dateString: string, endOfDay = false) {
    const [year, month, day] = dateString.split('-').map(Number);

    return new Date(
      year,
      month - 1,
      day,
      endOfDay ? 23 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 999 : 0,
    );
  }

  private buildAssignedDeliveriesWhere(
    userForRequest: UserEntity,
    queryParams: ListDeliveriesQueryDTO = {} as ListDeliveriesQueryDTO,
  ) {
    const where: Record<string, any> = {
      isActive: true,
      motoboy: { $ne: null },
      status: {
        $nin: [StatusDelivery.FINISHED, StatusDelivery.CANCELED],
      },
    };

    this.applyCityWhere(userForRequest, where, queryParams.cityId);

    if (userForRequest.type === UserType.MOTOBOY) {
      where['motoboy.id'] = userForRequest.id;
      where['ifoodOperationallyReleased'] = { $ne: true };
    }

    if (
      userForRequest.type === UserType.SHOPKEEPER ||
      userForRequest.type === UserType.SHOPKEEPERADMIN
    ) {
      where['establishment.id'] = userForRequest.id;
    }

    return where;
  }

  private applyDashboardCityFilter(
    userForRequest: UserEntity,
    queryParams: ListDeliveriesQueryDTO,
  ): ListDeliveriesQueryDTO {
    const cityId =
      userForRequest.type === UserType.SUPERADMIN
        ? queryParams.cityId || userForRequest.cityId || undefined
        : userForRequest.cityId || undefined;

    return { ...queryParams, cityId };
  }

  private applyCityWhere(
    userForRequest: UserEntity,
    where: Record<string, any>,
    selectedCityId?: string,
  ) {
    if (userForRequest.type !== UserType.SUPERADMIN) {
      where['establishment.cityId'] = userForRequest.cityId;
      return;
    }

    const cityId = selectedCityId || userForRequest.cityId;
    if (cityId) {
      where['establishment.cityId'] = cityId;
    }
  }

  private async findCityEntityById(cityId: string) {
    if (!cityId || !ObjectId.isValid(cityId)) {
      return null;
    }

    return this.cityRepository.findOne({
      where: { _id: new ObjectId(cityId) },
    });
  }

  private getAdminDeliveryFeeValue(city: CityEntity | null) {
    const value = Number(city?.deliveryFeeValue);
    return Number.isFinite(value) ? value : 0;
  }

  private getFixedMotoboyFeeValue(city: CityEntity | null): number | null {
    // Compatibilidade com o cadastro legado: ex. "7", "7,00" ou "R$ 7,00".
    const raw = String(city?.deliveryValue ?? '').replace(/R\$/gi, '').replace(/\s/g, '').trim();
    if (!raw) return null;
    const normalized = raw.includes(',') ? raw.replace(/\./g, '').replace(',', '.') : raw;
    const parsed = Number(normalized);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) / 100 : null;
  }

  private parseBooleanQuery(value?: boolean | string) {
    if (typeof value === 'boolean') {
      return value;
    }

    if (typeof value !== 'string') {
      return false;
    }

    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  }

  private async updateConcludedIfoodTrip(row: DeliveryEntity, data: UpdateDeliveryDto, actor: UserEntity) {
    if (actor.type !== UserType.MOTOBOY || !actor.isActive || actor.blocked ||
        !actor.id || actor.id !== row.motoboy?.id || actor.cityId !== row.establishment?.cityId) {
      throw new ForbiddenException('Somente o motoboy desta entrega pode registrar as etapas.');
    }
    const next = localNextAfterConclusion(row);
    const observation = this.isObservationOnlyUpdate(data);
    const finishing = !observation && next === StatusDelivery.FINISHED;
    const allowed = observation
      ? ['destinationObservation', 'destinationObservationConfirmed']
      : finishing ? ['status', 'ifoodLocalConfirmation'] : ['status'];
    if (!next || (observation ? next !== StatusDelivery.FINISHED : data.status !== next) ||
        Object.entries(data).some(([key, value]) => value !== undefined && !allowed.includes(key))) {
      throw new BadRequestException('Etapa indisponível. Atualize a entrega ou procure a Central.');
    }
    if (finishing) {
      if (data.ifoodLocalConfirmation !== 'ENTREGUE_AO_CLIENTE' || !row.destinationObservationConfirmed) {
        throw new BadRequestException('Confirme a observação e a entrega ao cliente no Rappidex.');
      }
      if (!this.hasValidIfoodPayout(row)) {
        throw new BadRequestException('Solicite à Central a conferência da taxa e do repasse.');
      }
    }

    // Both reads are local. Never replay logistics calls or verify a code
    // against a closed order. A conflicting cancellation requires review.
    const [link, events] = await Promise.all([
      this.ifoodOrderLinkService.findByDeliveryId(row.id),
      this.ifoodEventService.findByOrderId(row.ifoodOrderId),
    ]);
    const evidence = verifiedTerminalEvidence(events, row.ifoodMerchantId, row.ifoodOrderId);
    if (!link || link.deliveryId !== row.id || link.ifoodOrderId !== row.ifoodOrderId ||
        link.merchantId !== row.ifoodMerchantId || link.shopkeeperId !== row.establishment.id ||
        evidence.conflict || (evidence.event && this.ifoodTerminalCode(evidence.event.fullCode || evidence.event.code) !== 'CONCLUDED')) {
      throw new ConflictException('Pedido iFood divergente. Solicite conferência à Central.');
    }

    const now = new Date();
    const updatedAt = addHours(now, -3);
    const changes: Record<string, unknown> = { updatedAt };
    if (observation) {
      if (data.destinationObservation !== undefined) changes.destinationObservation = data.destinationObservation;
      if (data.destinationObservationConfirmed !== undefined) changes.destinationObservationConfirmed = data.destinationObservationConfirmed;
    } else {
      changes.status = next;
      if (next === StatusDelivery.ARRIVED_AT_STORE) changes.arrivedAtStoreAt = updatedAt;
      if (next === StatusDelivery.COLLECTED) changes.collectedAt = updatedAt;
      if (next === StatusDelivery.ARRIVED_AT_DESTINATION) changes.arrivedAtDestinationAt = updatedAt;
      if (finishing) Object.assign(changes, this.clearIfoodWorkflow(), {
        finishedAt: updatedAt, ifoodLocalConfirmedAt: now, ifoodLocalConfirmedBy: actor.id,
      });
    }
    // Write only this step. A second tap, an administrative action or a
    // concurrent fee change must not overwrite the first accepted update.
    const result = await this.deliveryRepository.updateOne({
      id: row.id, status: row.status, isActive: true, updatedAt: row.updatedAt ?? null,
      'motoboy.id': actor.id, 'establishment.id': row.establishment.id, 'establishment.cityId': actor.cityId,
      ifoodOrderId: row.ifoodOrderId, ifoodMerchantId: row.ifoodMerchantId, ifoodStatus: row.ifoodStatus,
      source: { $ne: 'MENU_FLOW' }, menuFlowOrderId: null, ifoodEarlyConclusionAt: row.ifoodEarlyConclusionAt,
      ifoodLogisticsDetached: { $ne: true }, ifoodClosedWithoutDelivery: { $ne: true },
      ifoodCancellationPending: { $ne: true }, ifoodCancellationRefundPending: { $ne: true },
      ifoodFinalizationPending: { $ne: true }, ifoodOperationallyReleased: { $ne: true },
      ifoodCodeVerifiedAt: null, ifoodLocalConfirmedAt: null, finishedAt: null,
      onCoursedAt: row.onCoursedAt, arrivedAtStoreAt: row.arrivedAtStoreAt ?? null,
      collectedAt: row.collectedAt ?? null, arrivedAtDestinationAt: row.arrivedAtDestinationAt ?? null,
      ...(finishing ? {
        destinationObservationConfirmed: true, motoboyDeliveryFee: row.motoboyDeliveryFee,
        establishmentDeliveryCharge: row.establishmentDeliveryCharge, feeResolutionStatus: row.feeResolutionStatus ?? null,
      } : {}),
    } as any, { $set: changes } as any);
    if (!result.matchedCount) throw new ConflictException('A entrega mudou. Atualize o painel.');
    const updated = await this.deliveryRepository.findOneByOrFail({ id: row.id });
    const response = DeliveryResult.fromEntity(updated);
    this.ordersGateway.emitDeliveryUpdated(response, updated.establishment?.cityId);
    return response;
  }

  async updateDelivery(
    deliveryId: string,
    deliveryData: UpdateDeliveryDto,
    user: UserRequest,
  ) {
    const [userFinded, deliveryFinded] = await Promise.all([
      this.findOneUserById(user.id),
      this.deliveryRepository.findOneOrFail({
        where: { id: deliveryId },
        relations: { motoboy: true, establishment: true },
      }),
    ]);

    this.ensureCityAccess(
      userFinded,
      deliveryFinded.establishment?.cityId ?? userFinded.cityId,
    );

    this.validateMenuFlowStatusChange(deliveryFinded, deliveryData.status);
    await this.rejectDetachedIfoodOperation(deliveryFinded);

    if (deliveryFinded.ifoodOrderId && (!deliveryFinded.isActive || [StatusDelivery.CANCELED, StatusDelivery.FINISHED].includes(deliveryFinded.status))) {
      throw new BadRequestException('Entrega encerrada não pode ser alterada.');
    }
    if (deliveryFinded.ifoodEarlyConclusionAt) {
      return this.updateConcludedIfoodTrip(deliveryFinded, deliveryData, userFinded);
    }
    if (deliveryData.ifoodLocalConfirmation !== undefined) {
      throw new BadRequestException('Esta entrega não permite confirmação local.');
    }
    if (deliveryFinded.ifoodOrderId && this.ifoodTerminalCode(deliveryFinded.ifoodStatus) &&
        (deliveryData.motoboyId !== undefined || deliveryData.status && deliveryData.status !== StatusDelivery.FINISHED)) {
      throw new BadRequestException('Pedido encerrado no iFood. Solicite regularização à administração.');
    }
    if (userFinded.type === UserType.MOTOBOY && deliveryFinded.ifoodOrderId) {
      const next = deliveryData.status;
      const allowed: Partial<Record<StatusDelivery, StatusDelivery[]>> = {
        [StatusDelivery.PENDING]: [StatusDelivery.ONCOURSE],
        [StatusDelivery.ONCOURSE]: [StatusDelivery.ARRIVED_AT_STORE],
        [StatusDelivery.ARRIVED_AT_STORE]: [StatusDelivery.COLLECTED],
        [StatusDelivery.COLLECTED]: [StatusDelivery.ARRIVED_AT_DESTINATION],
        [StatusDelivery.ARRIVED_AT_DESTINATION]: [StatusDelivery.FINISHED, StatusDelivery.AWAITING_CODE],
        [StatusDelivery.AWAITING_CODE]: [StatusDelivery.FINISHED],
      };
      if (next && next !== deliveryFinded.status && !allowed[deliveryFinded.status]?.includes(next))
        throw new BadRequestException('Etapa inválida para entrega iFood.');
      if (!deliveryFinded.motoboy?.id && (next !== StatusDelivery.ONCOURSE || deliveryData.motoboyId !== userFinded.id))
        throw new BadRequestException('Aceite explicitamente a entrega antes de avançar.');
    }
    if (deliveryFinded.ifoodOrderId && deliveryData.status === StatusDelivery.FINISHED &&
      (!deliveryFinded.motoboy?.id || !this.hasValidIfoodPayout(deliveryFinded) || !deliveryFinded.onCoursedAt || !deliveryFinded.arrivedAtStoreAt || !deliveryFinded.collectedAt || !deliveryFinded.arrivedAtDestinationAt)) {
      throw new BadRequestException('Regularize o entregador e o repasse da entrega iFood antes de finalizar.');
    }
    let establishmentFinded;
    let motoboyFinded;
    const normalizedMotoboyId = this.normalizeMotoboyId(deliveryData.motoboyId);

    let changedDelivery: Record<string, any> = {};

    const isAdminUser = this.isAdminOrSuperAdmin(userFinded);
    const isShopkeeperUser = this.isShopkeeperUser(userFinded);

    if (
      isShopkeeperUser &&
      deliveryFinded.establishment?.id !== userFinded.id
    ) {
      throw new ForbiddenException('Você não é o dono dessa entrega.');
    }

    if (deliveryData.status) {
      this.validateStoreCanUpdateDeliveryStatus(
        userFinded,
        deliveryFinded,
        deliveryData.status,
      );
    }

    // Um motoboy que chega depois de outro deve receber a mensagem de
    // concorrência/atribuição, e não a regra administrativa dos lojistas.
    if (
      userFinded.type === UserType.MOTOBOY &&
      this.isDeliveryAssigned(deliveryFinded) &&
      deliveryFinded.motoboy?.id !== userFinded.id
    ) {
      throw new BadRequestException(
        'Essa entrega já foi atribuída por outro entregador.',
      );
    }

    // A restrição de reatribuição é para lojistas; motoboys continuam
    // autorizados a avançar apenas as próprias entregas.
    // Nem permission=master transforma um lojista em ADMIN/SUPERADMIN.
    if (
      this.isShopkeeperUser(userFinded) &&
      deliveryData.motoboyId !== undefined &&
      this.isDeliveryAssigned(deliveryFinded)
    ) {
      throw new ForbiddenException(
        'Entrega já atribuída: somente administradores podem trocar o motoboy.',
      );
    }

    // Impede atribuir e cancelar na mesma requisição para escapar da validação.
    if (
      !isAdminUser &&
      deliveryData.status === StatusDelivery.CANCELED &&
      deliveryData.motoboyId !== undefined
    ) {
      throw new ForbiddenException(
        'Somente administradores podem atribuir motoboy e cancelar na mesma operação.',
      );
    }

    if (deliveryData.status === StatusDelivery.CANCELED && (deliveryFinded.ifoodOrderId || await this.ifoodOrderLinkService.findByDeliveryId(deliveryFinded.id))) {
      if (!isAdminUser && !isShopkeeperUser) throw new ForbiddenException('Sem permissão para cancelar.');
      await this.requestIfoodCancellation(deliveryFinded);
      return DeliveryResult.fromEntity(await this.deliveryRepository.findOneByOrFail({id:deliveryId}));
    }
    if (deliveryFinded.ifoodOrderId && (deliveryFinded.ifoodFinalizationPending || deliveryFinded.ifoodOperationallyReleased) && deliveryData.status && deliveryData.status!==StatusDelivery.FINISHED) throw new BadRequestException('Finalização iFood aguardando confirmação.');
    if (deliveryFinded.ifoodOrderId && deliveryFinded.ifoodCancellationPending && (deliveryData.status || deliveryData.motoboyId !== undefined)) throw new BadRequestException('Cancelamento iFood aguardando confirmação.');
    if (deliveryFinded.ifoodOrderId && !deliveryFinded.menuFlowOrderId && deliveryFinded.motoboy?.id &&
        deliveryFinded.status !== StatusDelivery.AWAITING_RELEASE && deliveryData.motoboyId !== undefined && normalizedMotoboyId !== deliveryFinded.motoboy.id) {
      if (!isAdminUser) throw new ForbiddenException('Somente administradores podem trocar o entregador.');
      if (!normalizedMotoboyId) throw new BadRequestException('Selecione o novo entregador.');
      if (Object.keys(deliveryData).some(key => !['motoboyId','ifoodHandoffConfirmation'].includes(key) && (deliveryData as any)[key] !== undefined))
        throw new BadRequestException('Salve a troca de entregador separadamente das demais alterações.');
      return this.transferIfoodDriverLocally(deliveryFinded, normalizedMotoboyId, userFinded, deliveryData.ifoodHandoffConfirmation);
    }
    if (deliveryData.ifoodHandoffConfirmation !== undefined) throw new BadRequestException('A confirmação de transferência só pode acompanhar a troca de um entregador iFood já atribuído.');
    if (deliveryFinded.ifoodOrderId && deliveryData.establishmentId && deliveryData.establishmentId !== deliveryFinded.establishment?.id) throw new BadRequestException('Não é permitido transferir pedido iFood para outra empresa.');
    if (isAdminUser || isShopkeeperUser) {
      changedDelivery = { ...deliveryFinded, ...deliveryData };

      if (deliveryData.establishmentId) {
        if (!isAdminUser) {
          throw new UnauthorizedException(
            'Você não tem permissão para alterar o estabelecimento da entrega.',
          );
        }

        establishmentFinded = await this.findOneUserById(
          deliveryData.establishmentId,
        );
        this.ensureCityAccess(userFinded, establishmentFinded.cityId);
      }

      if (normalizedMotoboyId) {
        motoboyFinded = await this.findOneUserById(normalizedMotoboyId);

        if (motoboyFinded.type !== UserType.MOTOBOY) {
          throw new BadRequestException('Usuário selecionado não é motoboy.');
        }

        this.ensureCityAccess(userFinded, motoboyFinded.cityId);
      }
    }

    if (userFinded.type === UserType.MOTOBOY) {
      if (
        deliveryFinded.motoboy != null &&
        deliveryFinded.motoboy.id != userFinded.id
      ) {
        throw new BadRequestException(
          'Essa entrega já foi atribuída por outro entregador.',
        );
      }

      changedDelivery = { ...deliveryFinded, ...deliveryData };

      if (
        deliveryData.status === StatusDelivery.ONCOURSE &&
        !normalizedMotoboyId
      ) {
        throw new BadRequestException(
          'É necessario que você selecione a opção de motoboy.',
        );
      }

      if (normalizedMotoboyId) {
        // A capacidade é consultada apenas ao assumir uma nova entrega.
        // Uma entrega já atribuída ao próprio motoboy não ocupa outra vaga.
        if (deliveryFinded.motoboy?.id !== userFinded.id) {
          const deliveryCityId = deliveryFinded.establishment?.cityId || userFinded.cityId;
          await this.ensureMotoboyCapacity(userFinded.id, deliveryCityId);
        }
        motoboyFinded = userFinded;
      }
    }

    if (establishmentFinded) {
      changedDelivery = {
        ...changedDelivery,
        establishment: establishmentFinded,
      };
    }

    if (motoboyFinded) {
      changedDelivery = {
        ...changedDelivery,
        motoboy: motoboyFinded,
      };
    }

    const dateForUse = addHours(new Date(), -3);
    if (motoboyFinded && motoboyFinded.id !== deliveryFinded.motoboy?.id) {
      // A atribuição pode acontecer antes de a corrida ser liberada.
      changedDelivery.assignedAt = dateForUse;
    }

    if (normalizedMotoboyId && !deliveryData.status) {
      const canAutoAssignStatus =
        deliveryFinded.status === StatusDelivery.PENDING;

      if (canAutoAssignStatus) {
        changedDelivery.status = StatusDelivery.ONCOURSE;
        changedDelivery['onCoursedAt'] = dateForUse;
      }
    }

    if (deliveryData.status === StatusDelivery.ARRIVED_AT_DESTINATION) {
      const ifoodLink = await this.ifoodOrderLinkService.findByDeliveryId(
        deliveryFinded.id,
      );

      if (ifoodLink?.ifoodOrderId) {
        const canRequestCode =
          await this.ifoodEventService.hasDeliveryDropCodeRequested(
            ifoodLink.ifoodOrderId, ifoodLink.merchantId, deliveryFinded.ifoodWorkflowV2 === true,
          );

        if (canRequestCode) {
          changedDelivery.status = StatusDelivery.AWAITING_CODE;
          deliveryData.status = StatusDelivery.AWAITING_CODE;
        }
      }
    }

    if (deliveryData.status) {
      const sameStatus = deliveryData.status === deliveryFinded.status;
      if (deliveryData.status === StatusDelivery.ONCOURSE) {
        changedDelivery.onCoursedAt = (sameStatus && deliveryFinded.onCoursedAt) || dateForUse;
      } else if (deliveryData.status === StatusDelivery.ARRIVED_AT_STORE) {
        changedDelivery.arrivedAtStoreAt = (sameStatus && deliveryFinded.arrivedAtStoreAt) || dateForUse;
      } else if (deliveryData.status === StatusDelivery.COLLECTED) {
        changedDelivery.collectedAt = (sameStatus && deliveryFinded.collectedAt) || dateForUse;
      } else if (
        deliveryData.status === StatusDelivery.ARRIVED_AT_DESTINATION ||
        deliveryData.status === StatusDelivery.AWAITING_CODE
      ) {
        changedDelivery.arrivedAtDestinationAt = deliveryFinded.arrivedAtDestinationAt ?? dateForUse;
        if (deliveryData.status === StatusDelivery.AWAITING_CODE && !sameStatus) {
          changedDelivery.awaitingCodeAt = dateForUse;
        }
      } else if (deliveryData.status === StatusDelivery.FINISHED) {
        changedDelivery.finishedAt = (sameStatus && deliveryFinded.finishedAt) || dateForUse;
      } else if (deliveryData.status === StatusDelivery.CANCELED && !sameStatus) {
        changedDelivery.canceledAt = dateForUse;
      }
      if (deliveryFinded.status === StatusDelivery.AWAITING_RELEASE &&
          [StatusDelivery.PENDING, StatusDelivery.ONCOURSE].includes(deliveryData.status)) {
        changedDelivery.releasedAt = dateForUse;
      }
    }

    if (!Object.keys(changedDelivery).length) {
      throw new UnauthorizedException(
        'Você não tem permissão para atualizar esta entrega.',
      );
    }

    if (this.isObservationOnlyUpdate(deliveryData)) {
      const deliveryUpdated = await this.persistDeliveryUpdate(
        deliveryFinded.id,
        {
          ...changedDelivery,
          updatedAt: addHours(new Date(), -3),
        },
        false, deliveryFinded,
      );

      this.ordersGateway.emitDeliveryUpdated(
        DeliveryResult.fromEntity(deliveryUpdated),
        deliveryUpdated.establishment?.cityId ??
          deliveryFinded.establishment?.cityId,
      );

      return DeliveryResult.fromEntity(deliveryUpdated);
    }

    const isPendingClaimAttempt = this.isPendingClaimAttempt(
      deliveryFinded,
      deliveryData,
    );

    let deliveryUpdated: DeliveryEntity;

    if (isPendingClaimAttempt && motoboyFinded) {
      deliveryUpdated = await this.claimPendingDeliveryAtomically(
        deliveryFinded,
        changedDelivery,
        motoboyFinded,
      );

      let ifoodSyncFlags = {};

      try {
        ifoodSyncFlags =
          deliveryUpdated.status === StatusDelivery.ONCOURSE
            ? await this.syncIfoodOnCourseIfNeeded(
                deliveryFinded,
                deliveryUpdated,
              )
            : await this.syncIfoodIfNeeded(
                deliveryFinded,
                deliveryUpdated,
                deliveryData,
              );
      } catch (error: any) {
        this.logger.error(
          `Claim atômico concluído para delivery ${deliveryFinded.id}, mas falhou sincronização iFood no fluxo PENDENTE -> ACAMINHO. Mantendo atribuição local e registrando para retentativa. status=${error?.response?.status || error?.status || 'N/A'} message=${error?.response?.data?.message || error?.message || error}`,
          error?.stack || error,
        );
      }

      await this.saveIfoodSyncFlags(deliveryUpdated.id, ifoodSyncFlags);
      deliveryUpdated = {
        ...deliveryUpdated,
        ...ifoodSyncFlags,
      } as DeliveryEntity;
    } else {
      const deliveryForSync = {
        ...changedDelivery,
        motoboy: motoboyFinded || changedDelivery['motoboy'],
        establishment: establishmentFinded || changedDelivery['establishment'],
      };

      const shouldSyncInBackground = this.shouldSyncIfoodInBackground(
        deliveryData.status,
      );

      let ifoodSyncFlags = {};

      if (!shouldSyncInBackground) {
        ifoodSyncFlags =
          (deliveryForSync as DeliveryEntity).status === StatusDelivery.ONCOURSE
            ? await this.syncIfoodOnCourseIfNeeded(
                deliveryFinded,
                deliveryForSync as DeliveryEntity,
              )
            : await this.syncIfoodIfNeeded(
                deliveryFinded,
                deliveryForSync as DeliveryEntity,
                deliveryData,
              );
      }

      if ('ifoodOperationallyReleased' in ifoodSyncFlags && ifoodSyncFlags.ifoodOperationallyReleased === true) {
        return DeliveryResult.fromEntity(await this.deliveryRepository.findOneByOrFail({id:deliveryFinded.id}));
      }
      try {
        deliveryUpdated = await this.persistDeliveryUpdate(
          deliveryFinded.id,
          {
            ...changedDelivery,
            ...ifoodSyncFlags,
            updatedAt: addHours(new Date(), -3),
          },
          isShopkeeperUser &&
            (Boolean(deliveryData.status) || deliveryData.motoboyId !== undefined),
          deliveryFinded,
        );
      } catch (error: any) {
        if (error instanceof ConflictException || error instanceof ForbiddenException) {
          throw error;
        }
        this.logger.error(
          `Falha ao salvar entrega ${deliveryFinded.id} no updateDelivery. status=${error?.response?.status || error?.status || 'N/A'} message=${error?.response?.data?.message || error?.message || error}`,
          error?.stack || error,
        );
        throw new InternalServerErrorException(
          'Não foi possível atualizar o pedido. Tente novamente.',
        );
      }

      if (shouldSyncInBackground) {
        this.syncIfoodInBackground(
          deliveryFinded,
          deliveryUpdated,
          deliveryData,
        );
      }
    }

    if (deliveryFinded.motoboy?.id !== deliveryUpdated.motoboy?.id) {
      this.logger.warn(`ATRIBUICAO_ENTREGA deliveryId=${deliveryId} actor=${userFinded.id} role=${userFinded.type} before=${deliveryFinded.motoboy?.id || '-'} after=${deliveryUpdated.motoboy?.id || '-'} status=${deliveryUpdated.status}`);
    }
    this.ordersGateway.emitDeliveryUpdated(
      DeliveryResult.fromEntity(deliveryUpdated),
      deliveryUpdated.establishment?.cityId ??
        deliveryFinded.establishment?.cityId,
    );

    if (
      deliveryData.status === StatusDelivery.CANCELED &&
      deliveryFinded.status !== StatusDelivery.CANCELED
    ) {
      const ifoodLink = await this.ifoodOrderLinkService.findByDeliveryId(
        deliveryFinded.id,
      );

      await this.refundCreditForCanceledDelivery(
        deliveryFinded,
        'Crédito estornado por cancelamento da entrega.',
        ifoodLink?.ifoodOrderId,
      );
    }

    const subscriptionId =
      deliveryFinded.establishment?.notification?.subscriptionId;

    if (subscriptionId) {
      if (
        deliveryData.status &&
        deliveryData.status === StatusDelivery.ONCOURSE
      ) {
        const motoboyName =
          deliveryUpdated.motoboy?.name ||
          motoboyFinded?.name ||
          changedDelivery['motoboy']?.name ||
          deliveryFinded.motoboy?.name ||
          'o motoboy';

        this.sendStatusNotificationInBackground(
          subscriptionId,
          `O motoboy ${motoboyName} aceitou a entrega do pedido do(a) ${deliveryFinded.clientName} e está a caminho!`,
        );
      } else if (deliveryData.status) {
        this.sendStatusNotificationInBackground(
          subscriptionId,
          `Houve uma alteração no status da entrega do pedido do(a) ${deliveryFinded.clientName}`,
        );
      }
    }

    if (deliveryUpdated.ifoodWorkflowV2) void this.retryIfoodWorkflow();
    return DeliveryResult.fromEntity(deliveryUpdated);
  }

  // Logistics does not document a reassign endpoint: assignDriver can return 409
  // for a second assignment. Keep order-level synchronization and the original
  // external evidence intact; never represent a local handoff as an external one.
  private async transferIfoodDriverLocally(delivery: DeliveryEntity, driverId: string, actor: UserEntity, confirmation?: string) {
    if (!this.isAdminOrSuperAdmin(actor)) throw new ForbiddenException('Somente administradores podem trocar o entregador.');
    const cityId = delivery.establishment?.cityId;
    if (!cityId) throw new BadRequestException('Cidade da entrega não identificada.');
    this.ensureCityAccess(actor, cityId);
    if (!delivery.isActive || !delivery.ifoodOrderId || !delivery.ifoodMerchantId || !delivery.motoboy?.id || delivery.menuFlowOrderId || delivery.source === 'MENU_FLOW')
      throw new BadRequestException('Entrega iFood sem vínculo ativo.');
    if (this.ifoodTerminalCode(delivery.ifoodStatus) || delivery.ifoodCancellationPending || delivery.ifoodFinalizationPending)
      throw new BadRequestException('Entrega encerrada ou com cancelamento/finalização em confirmação pelo iFood. Não é possível trocar agora.');
    if (![StatusDelivery.ONCOURSE, StatusDelivery.ARRIVED_AT_STORE, StatusDelivery.PENDING,
          StatusDelivery.COLLECTED, StatusDelivery.ARRIVED_AT_DESTINATION, StatusDelivery.AWAITING_CODE].includes(delivery.status))
      throw new BadRequestException('Não é possível trocar o entregador nesta etapa.');
    // A generic order DISPATCHED/DSP is not proof that this courier physically
    // collected the package. Explicit logistics evidence or local pickup is.
    const physicalHandoffRequired = Boolean(
      [StatusDelivery.COLLECTED, StatusDelivery.ARRIVED_AT_DESTINATION, StatusDelivery.AWAITING_CODE].includes(delivery.status) ||
      delivery.collectedAt || delivery.arrivedAtDestinationAt || delivery.ifoodDispatchSynced ||
      delivery.ifoodArrivedAtDestinationSynced || this.ifoodProgressRank(delivery.ifoodStatus) >= 4 ||
      ['dispatch','arrivedAtDestination'].includes(delivery.ifoodWorkflowAction || '')
    );
    if (physicalHandoffRequired && confirmation !== 'CONFIRMO_TRANSFERENCIA_FISICA_SE_COLETADO')
      throw new BadRequestException('Confirme a transferência física do pedido ao novo entregador antes de salvar a troca.');
    if (!delivery.ifoodWorkflowV2 && !delivery.ifoodAssignDriverSynced)
      throw new BadRequestException('Pedido antigo sem confirmação da atribuição no iFood. Verifique a atribuição no iFood antes de tentar a troca.');
    if (delivery.ifoodWorkflowV2 && !delivery.ifoodAssignDriverSynced && delivery.ifoodWorkflowAction !== 'assignDriver' && (delivery.ifoodWorkflowAction || delivery.ifoodGoingToOriginSynced || delivery.ifoodArrivedAtOriginSynced || this.ifoodProgressRank(delivery.ifoodStatus) > 0))
      throw new BadRequestException('Atribuição iFood inconsistente. Verifique as confirmações na aba Conciliação iFood antes de trocar.');
    const driver = await this.findOneUserById(driverId);
    // blockedBySystem records the origin of an earlier block. unblockUser clears
    // blocked, not that historical flag; authentication also uses blocked.
    if (driver.type !== UserType.MOTOBOY)
      throw new BadRequestException('O usuário selecionado não é motoboy.');
    if (String(driver.cityId || '').trim() !== String(cityId).trim())
      throw new BadRequestException('O motoboy selecionado não pertence à mesma cidade da entrega.');
    if (driver.isActive !== true)
      throw new BadRequestException('O motoboy selecionado está inativo ou sem situação ativa no cadastro.');
    if (driver.blocked)
      throw new BadRequestException('O motoboy selecionado está bloqueado. Desbloqueie o cadastro antes de transferir.');
    const now = new Date();
    // Never transfer while a workflow POST may be in flight. A stale lease is
    // recoverable; existing ACCEPTED/UNCERTAIN actions are preserved verbatim.
    const review = Boolean(delivery.ifoodDriverHandoffReview || delivery.ifoodAssignDriverSynced || delivery.ifoodWorkflowAction || physicalHandoffRequired || this.ifoodProgressRank(delivery.ifoodStatus) > 0 || ['DSP','DISPATCHED'].includes(String(delivery.ifoodStatus || '').toUpperCase()));
    const updatedAt = new Date(Math.max(addHours(now, -3).getTime(), new Date(delivery.updatedAt || 0).getTime() + 1));
    const result = await this.deliveryRepository.updateOne({id:delivery.id,isActive:true,status:delivery.status,
      'motoboy.id':delivery.motoboy.id,updatedAt:delivery.updatedAt,ifoodOrderId:delivery.ifoodOrderId,ifoodMerchantId:delivery.ifoodMerchantId,
      ifoodStatus:delivery.ifoodStatus ?? null,ifoodAssignDriverSynced:delivery.ifoodAssignDriverSynced ?? null,
      ifoodWorkflowAction:delivery.ifoodWorkflowAction ?? null,ifoodWorkflowActionState:delivery.ifoodWorkflowActionState ?? null,
      ifoodCancellationPending:{$ne:true},ifoodFinalizationPending:{$ne:true},
      ifoodDispatchSynced:delivery.ifoodDispatchSynced ?? null,ifoodArrivedAtDestinationSynced:delivery.ifoodArrivedAtDestinationSynced ?? null,
      collectedAt:delivery.collectedAt ?? null,arrivedAtDestinationAt:delivery.arrivedAtDestinationAt ?? null,
      ifoodWorkflowActionAt:delivery.ifoodWorkflowActionAt ?? null,
      $or:[{ifoodWorkflowLeaseUntil:null},{ifoodWorkflowLeaseUntil:{$lte:now}}]} as any,
      {$set:{motoboy:this.withoutCreditMarkers(driver),assignedAt:addHours(now,-3),updatedAt,ifoodDriverHandoffReview:review},
        $push:{ifoodDriverHandoffs:{fromDriverId:delivery.motoboy.id,toDriverId:driver.id,actorId:actor.id,at:now,externalReview:review,physicalHandoffConfirmed:physicalHandoffRequired,localStatus:delivery.status,externalStatus:delivery.ifoodStatus ?? null}}} as any);
    if (!result.matchedCount) throw new ConflictException('Entrega alterada ou sincronização em curso. Atualize o painel e tente novamente.');
    this.logger.warn(`TROCA_LOCAL_IFOOD deliveryId=${delivery.id} actor=${actor.id} before=${delivery.motoboy.id} after=${driver.id} externalReview=${review}`);
    const updated = await this.deliveryRepository.findOneByOrFail({id:delivery.id});
    try { this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(updated),cityId); }
    catch (error:any) { this.logger.warn(`Aviso de troca iFood ${delivery.id}: ${error?.message || error}`); }
    void this.sendAssignedMotoboyNotification(updated.establishment,driver).catch(error=>this.logger.warn('Falha ao avisar novo motoboy: '+(error?.message||error)));
    if (updated.ifoodWorkflowV2) void this.retryIfoodWorkflow();
    return DeliveryResult.fromEntity(updated);
  }

  private normalizeMotoboyId(motoboyId?: string | null) {
    if (motoboyId === undefined || motoboyId === null) {
      return null;
    }

    const normalized = String(motoboyId).trim();
    return normalized.length ? normalized : null;
  }

  private isObservationOnlyUpdate(data: UpdateDeliveryDto) {
    const allowedKeys = new Set([
      'destinationObservation',
      'destinationObservationConfirmed',
      'updatedAt',
    ]);

    const payloadKeys = Object.keys(data || {}).filter(
      (key) => (data as any)[key] !== undefined,
    );

    return (
      payloadKeys.length > 0 && payloadKeys.every((key) => allowedKeys.has(key))
    );
  }

  async createDelivery(
    deliveryData: CreateDeliveryDto,
    user: UserRequest,
    options?: CreateDeliveryOptions,
  ): Promise<DeliveryResult> {
    const userFinded = await this.findOneUserById(user.id);
    let establishment;
    let motoboy = null;
    let onCoursedAt = null;
    const {
      clientName,
      clientPhone,
      status,
      value,
      payment,
      soda,
      observation,
      clientLocation,
      clientAddress,
      addressComplement,
      addressReference,
      addressNeighborhood,
      addressCity,
      addressState,
      addressZipCode,
      addressLatitude,
      addressLongitude,
      addressMapsUrl,
      ifoodOrderId,
      ifoodDisplayId,
      orderLocator,
      ifoodMerchantId,
      ifoodMerchantName,
    } = deliveryData;

    let deliveryStatus = status;

    if (
      (userFinded.type === UserType.ADMIN ||
        userFinded.type === UserType.SUPERADMIN) &&
      deliveryData.establishmentId
    ) {
      establishment = await this.findOneUserById(deliveryData.establishmentId);
      this.ensureCityAccess(userFinded, establishment.cityId);
    } else {
      establishment = userFinded;
    }

    if (!establishment?.cityId) {
      throw new BadRequestException(
        'Estabelecimento sem cidade configurada. Verifique cityId/cityName.',
      );
    }

    const regionCity = await this.findCityEntityById(establishment.cityId);
    this.ensureCityAcceptsDeliveryRequests(regionCity, userFinded);

    const normalizedMotoboyId = this.normalizeMotoboyId(deliveryData.motoboyId);

    if (
      (userFinded.type === UserType.ADMIN ||
        userFinded.type === UserType.SUPERADMIN ||
        userFinded.type === UserType.SHOPKEEPERADMIN) &&
      normalizedMotoboyId
    ) {
      motoboy = await this.findOneUserById(normalizedMotoboyId);
      this.ensureCityAccess(userFinded, motoboy.cityId);
      deliveryStatus = StatusDelivery.ONCOURSE;
      onCoursedAt = addHours(new Date(), -3);
    }

    if (options?.creditOrderId && options.creditOrderId === ifoodOrderId && ifoodMerchantId &&
        (isHomologationMerchant(ifoodMerchantId) || await this.ifoodOrdersService.resolveTargetShopkeeperId(ifoodMerchantId) !== establishment.id)) {
      throw new ConflictException('Pedido iFood sem integração logística ativa ou de homologação.');
    }
    if(ifoodOrderId&&ifoodMerchantId&&this.menuFlowRoutes){
      const claim=await this.menuFlowRoutes.claim(routingKey('IFOOD',ifoodOrderId,ifoodMerchantId),'RAPPIDEX',canonicalCompanyId(establishment.menuFlowCompanyId)??establishment.menuFlowCompanyId??'', 'IFOOD_INTEGRATION');
      if(claim.owner!=='RAPPIDEX')throw new ConflictException('Pedido reservado à logística própria Menu Flow.');
      if(claim.restaurantId&&establishment.menuFlowCompanyId&&!sameCompanyId(claim.restaurantId,establishment.menuFlowCompanyId))
        throw new ConflictException('Reserva iFood vinculada a outro estabelecimento.');
    }
    let ifoodMenuFlowAccepted = false;
    // Logistics uses the iFood order as the credit key. A store may use both
    // Gestor and Menu Flow, even when its default is to skip preparation.
    if (options?.creditOrderId && options.creditOrderId === ifoodOrderId && ifoodMerchantId &&
        [StatusDelivery.PENDING,StatusDelivery.AWAITING_RELEASE].includes(deliveryStatus) && !motoboy && establishment.useIfoodIntegration &&
        establishment.menuFlowEnabled && establishment.menuFlowCompanyId &&
        await this.menuFlowStatusSync?.acceptedInMenuFlow(canonicalCompanyId(establishment.menuFlowCompanyId)??establishment.menuFlowCompanyId, ifoodMerchantId, ifoodOrderId)) {
      ifoodMenuFlowAccepted = true;
      deliveryStatus = StatusDelivery.AWAITING_RELEASE;
    }

    // A integração externa não deve deixar de receber pedidos por cadastro legado da cidade.
    const pricingSnapshot = regionCity
      ? this.regionsService.calculate(regionCity, establishment, addressNeighborhood, Boolean(ifoodOrderId))
      : {feeResolutionStatus: 'PENDING' as const};
    // Não interromper a recepção de pedidos externos (iFood/Menu Flow) sem bairro.
    // Pedidos manuais no modo por bairro exigem tarifa ativa configurada.
    if (pricingSnapshot.feeResolutionStatus === 'PENDING' && !ifoodOrderId && !options?.menuFlow) {
      throw new BadRequestException('Bairro não cadastrado ou desativado para esta loja. Configure a tarifa por bairro antes de solicitar entrega.');
    }


    try {
      const deliveryId = uuid();

      if (!options?.skipCreditConsumption) {
        await this.ifoodCreditsService.consumeCreditForOrder(
          establishment.id,
          options?.creditOrderId || deliveryId,
        );
      }

      const menuFlow = options?.menuFlow;

      const newDelivery = await this.deliveryRepository.save({
        ...pricingSnapshot,
        id: deliveryId,
        clientName,
        clientPhone,
        status: deliveryStatus,
        establishment: this.withoutCreditMarkers(establishment),
        motoboy: this.withoutCreditMarkers(motoboy),
        value,
        payment,
        soda,
        observation,
        clientLocation,
        clientAddress,
        addressComplement,
        addressReference,
        addressNeighborhood,
        addressCity,
        addressState,
        addressZipCode,
        addressLatitude,
        addressLongitude,
        addressMapsUrl,
        ifoodOrderId,
        ifoodDisplayId,
        orderLocator: orderLocator || undefined,
        ifoodMerchantId,
        ifoodMerchantName,
        ifoodImportedAt: ifoodOrderId ? addHours(new Date(), -3) : undefined,
        ifoodWorkflowV2: ifoodOrderId ? process.env.IFOOD_CONFIRMED_WORKFLOW !== 'false' : undefined,
        ifoodMenuFlowAccepted: ifoodMenuFlowAccepted || undefined,
        source: menuFlow ? 'MENU_FLOW' : undefined,
        menuFlowOrderId: menuFlow?.orderId,
        menuFlowOrderNumber: menuFlow?.orderNumber,
        menuFlowCompanyId: menuFlow?.companyId,
        menuFlowRestaurantName: menuFlow?.restaurantName,
        menuFlowSubtotalCents: menuFlow?.subtotalCents,
        menuFlowDeliveryFeeCents: menuFlow?.deliveryFeeCents,
        menuFlowServiceFeeCents: menuFlow?.serviceFeeCents,
        menuFlowDiscountCents: menuFlow?.discountCents,
        menuFlowTotalCents: menuFlow?.totalCents,
        menuFlowPaymentMethod: menuFlow?.paymentMethod,
        menuFlowNeedsChange: menuFlow?.needsChange,
        menuFlowChangeForCents: menuFlow?.changeForCents,
        menuFlowExpectedChangeCents: menuFlow?.expectedChangeCents,
        menuFlowItems: menuFlow?.items,
        menuFlowSyncPending: false,
        menuFlowSyncError: '',
        isActive: true,
        createdBy: user.id,
        onCoursedAt,
        assignedAt: onCoursedAt,
        createdAt: addHours(new Date(), -3),
        updatedAt: addHours(new Date(), -3),
      });

      this.ordersGateway.emitDeliveryCreated(
        DeliveryResult.fromEntity(newDelivery),
        newDelivery.establishment?.cityId,
      );
      this.logger.log(
        `delivery_created id=${newDelivery.id} status=${newDelivery.status} cityId=${newDelivery.establishment?.cityId} cityName=${newDelivery.establishment?.cityName ?? ''} createdBy=${newDelivery.createdBy}`,
      );

      this.notifyNewDeliveryInBackground(
        newDelivery,
        deliveryStatus,
        establishment,
        motoboy,
        userFinded,
      );

      return DeliveryResult.fromEntity(newDelivery);
    } catch (error) {
      throw error;
    }
  }

  async cleanupStaleIfoodDeliveries(
    user: UserRequest,
    companyIdFromAdmin?: string,
  ) {
    const userFinded = await this.userRepository.findOneBy({ id: user.id });

    if (!userFinded) {
      throw new UnauthorizedException('Usuário não encontrado.');
    }

    const companyId =
      this.isAdminOrSuperAdmin(userFinded)
        ? String(companyIdFromAdmin || '').trim() || null
        : userFinded.id;

    if (!companyId) {
      throw new BadRequestException(
        'Informe o companyId para limpeza em usuário admin.',
      );
    }

    const links =
      await this.ifoodOrderLinkService.findByShopkeeperId(companyId);

    if (links.length === 0) {
      return {
        checked: 0,
        removed: 0,
        message: 'Nenhum pedido iFood vinculado encontrado.',
      };
    }

    const deliveryIds = links.map((link) => link.deliveryId).filter(Boolean);
    const deliveries = await this.deliveryRepository.find({
      where: {
        id: { $in: deliveryIds } as any,
        isActive: true,
        status: {
          $in: [StatusDelivery.PENDING, StatusDelivery.ONCOURSE],
        } as any,
      } as any,
      relations: { establishment: true },
    });

    let removed = 0;

    for (const delivery of deliveries) {
      // A limpeza manual é uma ação do usuário. Não permite que lojista
      // cancele uma entrega que já tenha sido assumida pelo motoboy.
      if (this.isShopkeeperUser(userFinded) && this.isDeliveryAssigned(delivery)) {
        continue;
      }

      const link = links.find((item) => item.deliveryId === delivery.id);
      const orderId = String(link?.ifoodOrderId || '').trim();
      const merchantId = String(link?.merchantId || '').trim();

      if (!orderId) continue;

      const external = await this.getIfoodConclusionStatus(orderId, merchantId);
      if (['CAN','CANCELLED','CANCELED'].includes(external.status)) {
        await this.cancelDeliveryFromIfood(orderId, {orderId,merchantId,fullCode:'CANCELLED',fromRead:true});
        removed += 1;
      } else if (external.isConcluded) {
        await this.finishDeliveryFromIfood(orderId, {orderId,merchantId,fullCode:'CONCLUDED',fromRead:true});
      }
    }

    return {
      checked: deliveries.length,
      removed,
      criteria:
        'Cancelamento e conclusão somente confirmados pelo iFood; pedidos sem corrida são encerrados sem repasse; entregas atribuídas sem etapas permanecem para conferência.',
    };
  }

  async deleteDelivery(deliveryId: string, user: UserRequest) {
    const deliveryFinded = await this.deliveryRepository.findOne({
      where: {
        id: deliveryId,
        isActive: true,
      },
      relations: { establishment: true, motoboy: true },
    });

    if (!deliveryFinded) {
      throw new BadRequestException('Entrega não encontrada.');
    }

    const userFinded = await this.userRepository.findOneBy({
      id: user.id,
    });

    if (
      (userFinded.type === UserType.SHOPKEEPER ||
        userFinded.type === UserType.SHOPKEEPERADMIN) &&
      deliveryFinded.establishment.id != userFinded.id
    ) {
      throw new BadRequestException('Você não é o dono dessa entrega.');
    }

    this.validateMenuFlowStatusChange(deliveryFinded, StatusDelivery.CANCELED);
    this.ensureShopkeeperCanCancelDelivery(userFinded, deliveryFinded);

    const ifoodLink = await this.ifoodOrderLinkService.findByDeliveryId(
      deliveryFinded.id,
    );

    if (ifoodLink || deliveryFinded.ifoodOrderId) {
      this.ensureCityAccess(userFinded,deliveryFinded.establishment?.cityId);
      await this.requestIfoodCancellation(deliveryFinded);
      return { status: 202, pending: true, message: 'Cancelamento solicitado. Aguardando confirmação do iFood.' };
    }

    try {
      const canceledAt = addHours(new Date(), -3);
      const cancelResult = await this.deliveryRepository.updateOne(
        {
          id: deliveryFinded.id,
          isActive: true,
          ...(this.isShopkeeperUser(userFinded)
            ? this.getUnassignedDeliveryCondition()
            : {}),
        } as any,
        {
          $set: {
            status: StatusDelivery.CANCELED,
            isActive: false,
            canceledAt,
            updatedAt: canceledAt,
            menuFlowSyncPending:
              deliveryFinded.source === 'MENU_FLOW'
                ? true
                : deliveryFinded.menuFlowSyncPending,
            menuFlowSyncError:
              deliveryFinded.source === 'MENU_FLOW'
                ? ''
                : deliveryFinded.menuFlowSyncError,
          },
        } as any,
      );
      if (!cancelResult?.matchedCount) {
        throw new ConflictException(
          'A entrega já foi atribuída ou alterada. Atualize o painel para continuar.',
        );
      }

      if (deliveryFinded.source === 'MENU_FLOW') this.menuFlowStatusSync?.queueDelivery(deliveryFinded.id);
      await this.refundCreditForCanceledDelivery(
        deliveryFinded,
        'Crédito estornado por exclusão da entrega.',
        ifoodLink?.ifoodOrderId,
      );

      this.ordersGateway.emitDeliveryDeleted(
        deliveryFinded.id,
        deliveryFinded.establishment?.cityId,
      );
    } catch (error) {
      throw error;
    }

    return { status: 200, message: 'Entrega apagada com sucesso!' };
  }

  async findLinkedIfoodDelivery(deliveryId: string, orderId: string, merchantId: string) {
    const row = await this.deliveryRepository.findOne({where:{id:deliveryId} as any});
    if (!row || row.menuFlowOrderId || (row.ifoodOrderId && row.ifoodOrderId !== orderId) || (row.ifoodMerchantId && row.ifoodMerchantId !== merchantId)) return null;
    return row;
  }

  async findImportedIfoodDelivery(orderId: string, merchantId: string) {
    return this.deliveryRepository.findOne({ where: { ifoodOrderId: orderId, ifoodMerchantId: merchantId } as any });
  }

  async cancelDeliveryFromIfood(orderId: string, event?: any) {
    if(!event?.merchantId||(event.orderId&&event.orderId!==orderId))return;
    const link=await this.ifoodOrderLinkService.findByIfoodOrderId(orderId,event.merchantId);
    const delivery=await this.deliveryRepository.findOne({where:link?{id:link.deliveryId}:{ifoodOrderId:orderId,ifoodMerchantId:event.merchantId} as any});
    if(!delivery||delivery.menuFlowOrderId||delivery.source==='MENU_FLOW'||delivery.ifoodOrderId!==orderId||
      delivery.ifoodMerchantId!==event.merchantId||(link&&link.shopkeeperId!==delivery.establishment?.id))return;
    const evidence=verifiedTerminalEvidence(await this.ifoodEventService.findByOrderId(orderId),event.merchantId,orderId);
    if(evidence.conflict||(evidence.event&&this.ifoodTerminalCode(evidence.event.fullCode||evidence.event.code)==='CONCLUDED')){
      this.logger.warn('Eventos terminais conflitantes iFood: '+delivery.id);return;
    }
    const trusted=event.fromRead===true||(['POLLING','WEBHOOK_VERIFIED'].includes(event.verifiedSource)&&
      this.ifoodTerminalCode(event.fullCode||event.code)==='CANCELLED')||
      (evidence.event&&this.ifoodTerminalCode(evidence.event.fullCode||evidence.event.code)==='CANCELLED');
    if(!trusted)return;
    if ([StatusDelivery.FINISHED,StatusDelivery.CANCELED].includes(delivery.status)) await this.reconcileClosedIfoodDelivery(delivery,{...event,fullCode:'CANCELLED'});
    if (delivery.isActive && ![StatusDelivery.FINISHED,StatusDelivery.CANCELED].includes(delivery.status) && this.ifoodTerminalCode(delivery.ifoodStatus)==='CONCLUDED') {
      this.logger.warn(`DIVERGENCIA_IFOOD_TERMINAL orderId=${orderId}: cancelamento após conclusão registrada; conferência necessária.`); return;
    }
    if (delivery.status === StatusDelivery.FINISHED) { this.logger.warn(`DIVERGENCIA_IFOOD_CANCELAMENTO orderId=${orderId} entrega já concluída; conferência necessária.`); return; }
    if (delivery.status === StatusDelivery.CANCELED) {
      if (delivery.ifoodClosedWithoutDelivery || delivery.ifoodLogisticsDetached) return;
      if (delivery.ifoodCancellationRefundPending) {
        await this.refundCreditForCanceledDelivery(delivery, 'Crédito estornado por cancelamento recebido do iFood.', orderId);
        await this.deliveryRepository.updateOne({id:delivery.id} as any,{$set:{ifoodCancellationRefundPending:false}} as any);
      }
      return;
    }
    const code = 'CANCELLED';
    const ts = Date.parse(String(event?.createdAt||''));
    const canceledAt = addHours(new Date(), -3);
    const result = await this.deliveryRepository.updateOne({ id: delivery.id, status: delivery.status, isActive: delivery.isActive, ifoodStatus:delivery.ifoodStatus ?? null,
      ifoodOrderId:orderId,ifoodMerchantId:event.merchantId,source:{$ne:'MENU_FLOW'},menuFlowOrderId:null } as any,
      { $set: { status: StatusDelivery.CANCELED, isActive: false, ifoodStatus: code, externalStatus: code,
        logisticsStatus: code, ...this.clearIfoodWorkflow(), ifoodCancellationRefundPending:true,
        ifoodLastEventCode:'CAN',ifoodLastEventFullCode:'CANCELLED',...(Number.isFinite(ts)?{ifoodLastEventAt:new Date(ts)}:{}), canceledAt, updatedAt: canceledAt,
        observation: [delivery.observation, `Cancelamento iFood: ${code} | OrderId: ${orderId}`].filter(Boolean).join(' | ') } } as any);
    if (!result.modifiedCount) throw new ConflictException('Entrega mudou durante cancelamento iFood.');
    const updated = await this.deliveryRepository.findOneByOrFail({ id: delivery.id });
    this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(updated), updated.establishment?.cityId);
    await this.refundCreditForCanceledDelivery(delivery, 'Crédito estornado por cancelamento recebido do iFood.', orderId);
    await this.deliveryRepository.updateOne({id:delivery.id} as any,{$set:{ifoodCancellationRefundPending:false}} as any);
  }

  async handleIfoodCancellationRequestFailed(orderId: string, event?: any) {
    const ifoodLink =
      await this.ifoodOrderLinkService.findByIfoodOrderId(orderId, event?.merchantId || undefined);
    if (!ifoodLink) return;

    const delivery = await this.deliveryRepository.findOne({
      where: { id: ifoodLink.deliveryId, isActive: true } as any,
      relations: { establishment: true },
    });
    if (!delivery || [StatusDelivery.CANCELED,StatusDelivery.FINISHED].includes(delivery.status) || ['CAN','CANCELLED','CON','CONCLUDED'].includes(delivery.ifoodStatus)) return;
    if (delivery.ifoodCancellationRequestedAt && (!Number.isFinite(Date.parse(event?.createdAt || '')) || Date.parse(event.createdAt) < new Date(delivery.ifoodCancellationRequestedAt).getTime()-1000)) return;

    const ifoodFailureCode =
      event?.fullCode || event?.code || 'CANCELLATION_REQUEST_FAILED';
    const failureNote = `Falha de cancelamento iFood: ${ifoodFailureCode} | OrderId: ${orderId}`;
    const nextObservation = delivery.observation
      ? `${delivery.observation} | ${failureNote}`
      : failureNote;

    await this.deliveryRepository.updateOne({ id: delivery.id, isActive: true, status: delivery.status } as any,
      { $set: { ifoodCancellationPending:false, ifoodStatus: ifoodFailureCode, externalStatus: ifoodFailureCode, logisticsStatus: ifoodFailureCode,
        observation: nextObservation, updatedAt: addHours(new Date(), -3) } } as any);

    const updated = await this.deliveryRepository.findOneByOrFail({id:delivery.id});
    this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(updated),updated.establishment?.cityId);
    this.logger.error(
      `iFood recusou/falhou o cancelamento. DeliveryId: ${delivery.id}. OrderId: ${orderId}. Event: ${ifoodFailureCode}. A entrega foi mantida para rastreabilidade.`,
    );
  }

  /**
   * Finalização LOCAL excepcional de entrega iFood, exclusiva do SUPERADMIN.
   * O operador deve ter confirmado a conclusão no Gestor iFood ANTES de agir.
   * Esta ação não consulta nem altera o iFood e não exige código/evento CON.
   * O CAS protege contra finalizações concorrentes e repasses duplicados.
   */
  async finishIfoodDeliveryAdministratively(
    deliveryId: string,
    user: UserRequest,
  ): Promise<DeliveryResult> {
    const admin = await this.findOneUserById(user.id);
    if (admin.type !== UserType.SUPERADMIN) {
      throw new ForbiddenException('Somente o super admin pode executar esta operação.');
    }

    const delivery = await this.deliveryRepository.findOne({
      where: { id: deliveryId, isActive: true } as any,
      relations: { establishment: true, motoboy: true },
    });
    if (!delivery) {
      throw new BadRequestException('Entrega ativa não encontrada.');
    }
    this.ensureCityAccess(
      admin,
      delivery.establishment?.cityId ?? admin.cityId,
    );

    if (delivery.status === StatusDelivery.FINISHED) {
      return DeliveryResult.fromEntity(delivery);
    }
    if (delivery.status === StatusDelivery.CANCELED || (delivery.status !== StatusDelivery.AWAITING_CODE && !['CON','CONCLUDED'].includes(delivery.ifoodStatus))) {
      throw new BadRequestException(
        'Esta ação exige entrega aguardando código ou conclusão registrada pelo iFood.',
      );
    }

    if (!delivery.motoboy?.id || !this.hasValidIfoodPayout(delivery)) {
      throw new BadRequestException('Regularize o entregador e o repasse antes de finalizar.');
    }
    const link = await this.ifoodOrderLinkService.findByDeliveryId(deliveryId);
    const ifoodOrderId = String(link?.ifoodOrderId || '').trim();
    if (!ifoodOrderId) {
      throw new BadRequestException(
        'Não foi encontrado vínculo iFood válido para esta entrega.',
      );
    }

    // O SUPERADMIN confirmou manualmente o pedido no Gestor iFood.
    // Nenhuma requisição ou sincronização é enviada ao iFood nesta operação.
    const finishedAt = addHours(new Date(), -3);
    // Compare-and-set impede finalizações concorrentes e cobranças repetidas.
    const result = await this.deliveryRepository.updateOne(
      {
        id: deliveryId,
        isActive: true,
        status: delivery.status,
        'motoboy.id': delivery.motoboy.id,
      } as any,
      {
        $set: {
          status: StatusDelivery.FINISHED,
          finishedAt,
          updatedAt: finishedAt,
          manualFinishedById: admin.id,
          manualFinishedAt: finishedAt,
          manualFinishedReason: 'Conclusão local autorizada pelo Super Admin após conferência manual no iFood; código indisponível',
        },
      } as any,
    );

    if (!result?.modifiedCount) {
      const current = await this.deliveryRepository.findOneByOrFail({ id: deliveryId });
      if (current.status === StatusDelivery.FINISHED) {
        return DeliveryResult.fromEntity(current);
      }
      throw new ConflictException(
        'O status da entrega mudou durante a confirmação. Atualize o painel.',
      );
    }

    const updated = await this.deliveryRepository.findOne({
      where: { id: deliveryId },
      relations: { establishment: true, motoboy: true },
    });
    if (!updated) {
      throw new InternalServerErrorException('Entrega atualizada, mas não recuperada.');
    }

    try {
      await this.logRepository.save({
        id: uuid(),
        where: `Finalização administrativa da entrega ${deliveryId}`,
        type: 'FINALIZACAO_MANUAL_IFOOD',
        error: 'Sem erro',
        user: admin,
        status: `Finalização local por Super Admin. Pedido iFood: ${ifoodOrderId}. Status externo declarado, não verificado por API.`,
      });
    } catch (error: any) {
      this.logger.error(
        `Entrega ${deliveryId} finalizada, mas falhou a gravação do log auxiliar: ${error?.message || error}`,
      );
    }

    this.ordersGateway.emitDeliveryUpdated(
      DeliveryResult.fromEntity(updated),
      updated.establishment?.cityId,
    );
    this.logger.warn(
      `Finalização LOCAL excepcional: deliveryId=${deliveryId} adminId=${admin.id} ifoodOrderId=${ifoodOrderId}. Status externo não consultado. Nenhum evento enviado ao iFood.`,
    );
    return DeliveryResult.fromEntity(updated);
  }

  // Encerramento local sem corrida: usa o histórico não faturável existente.
  // Não altera o status externo e nunca dispara um cancelamento ou estorno iFood.
  async closeIfoodWithoutDelivery(deliveryId: string, user: UserRequest, input: { confirmed?: boolean; reason?: string }): Promise<DeliveryResult> {
    const admin = await this.findOneUserById(user.id);
    if (user.type !== UserType.SUPERADMIN || admin.type !== UserType.SUPERADMIN) {
      throw new ForbiddenException('Somente o super admin pode executar esta operação.');
    }
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (input?.confirmed !== true || reason.length < 10 || reason.length > 500) {
      throw new BadRequestException('Confirme a conclusão no Gestor iFood e informe o motivo (10 a 500 caracteres).');
    }
    const delivery = await this.deliveryRepository.findOne({where:{id:deliveryId} as any,relations:{establishment:true,motoboy:true}});
    if (!delivery) throw new BadRequestException('Entrega não encontrada.');
    this.ensureCityAccess(admin, delivery.establishment?.cityId ?? admin.cityId);
    if (delivery.ifoodClosedWithoutDelivery && delivery.status === StatusDelivery.CANCELED && !delivery.isActive) return DeliveryResult.fromEntity(delivery);
    if (!delivery.isActive || ![StatusDelivery.AWAITING_RELEASE,StatusDelivery.PENDING].includes(delivery.status) ||
        this.isDeliveryAssigned(delivery) || delivery.onCoursedAt || delivery.arrivedAtStoreAt || delivery.collectedAt ||
        delivery.arrivedAtDestinationAt || delivery.finishedAt || delivery.ifoodCodeVerifiedAt || delivery.ifoodAssignDriverSynced ||
        delivery.ifoodGoingToOriginSynced || delivery.ifoodArrivedAtOriginSynced || delivery.ifoodDispatchSynced ||
        delivery.ifoodArrivedAtDestinationSynced || delivery.ifoodCancellationRefundPending ||
        delivery.ifoodOperationallyReleased || delivery.menuFlowOrderId || delivery.source === 'MENU_FLOW') {
      throw new BadRequestException('Há atribuição, movimentação ou pendência financeira. Não é permitido encerrar sem entrega.');
    }
    const link = await this.ifoodOrderLinkService.findByDeliveryId(deliveryId);
    if (!delivery.ifoodOrderId || !delivery.ifoodMerchantId || link?.ifoodOrderId !== delivery.ifoodOrderId || link?.merchantId !== delivery.ifoodMerchantId) {
      throw new BadRequestException('Vínculo iFood não confirmado.');
    }
    // A conclusão registrada localmente e a declaração administrativa são
    // requisitos distintos. A declaração não constitui nova confirmação da API.
    if (this.ifoodTerminalCode(delivery.ifoodStatus) !== 'CONCLUDED') {
      throw new BadRequestException('O Rappidex ainda não registrou a conclusão do iFood. Confira o Gestor e a sincronização.');
    }
    const now = new Date();
    const result = await this.deliveryRepository.updateOne({
      ...this.getUnassignedDeliveryCondition(),id:deliveryId,isActive:true,status:delivery.status,
      ifoodOrderId:delivery.ifoodOrderId,ifoodMerchantId:delivery.ifoodMerchantId,ifoodStatus:delivery.ifoodStatus,
      updatedAt:delivery.updatedAt ?? null,menuFlowOrderId:null,source:{$ne:'MENU_FLOW'},
      onCoursedAt:null,arrivedAtStoreAt:null,collectedAt:null,arrivedAtDestinationAt:null,finishedAt:null,
      ifoodCodeVerifiedAt:null,ifoodAssignDriverSynced:{$ne:true},ifoodGoingToOriginSynced:{$ne:true},
      ifoodArrivedAtOriginSynced:{$ne:true},ifoodDispatchSynced:{$ne:true},ifoodArrivedAtDestinationSynced:{$ne:true},
      ifoodCancellationRefundPending:{$ne:true},ifoodOperationallyReleased:{$ne:true},
      $or:[{ifoodWorkflowLeaseUntil:null},{ifoodWorkflowLeaseUntil:{$lte:now}}],
    } as any,{$set:{
      ...this.clearIfoodWorkflow(),status:StatusDelivery.CANCELED,isActive:false,updatedAt:addHours(now,-3),
      ifoodClosedWithoutDelivery:true,ifoodClosedWithoutDeliveryAt:now,
      ifoodClosedWithoutDeliveryBy:admin.id,ifoodClosedWithoutDeliveryReason:reason,
      ifoodOperationallyReleased:false,ifoodCancellationRefundPending:false,
    }} as any);
    if (!result.modifiedCount) {
      const current = await this.deliveryRepository.findOneByOrFail({id:deliveryId});
      if (current.ifoodClosedWithoutDelivery && current.status===StatusDelivery.CANCELED && !current.isActive) return DeliveryResult.fromEntity(current);
      throw new ConflictException('A entrega mudou durante a conferência. Atualize o painel.');
    }
    const updated = await this.deliveryRepository.findOneByOrFail({id:deliveryId});
    try {
      await this.logRepository.save({id:uuid(),where:'Encerramento sem corrida '+deliveryId,type:'ENCERRAMENTO_LOCAL_IFOOD_SEM_ENTREGA',
        error:'Sem erro',user:admin,status:'Pedido concluído no iFood, sem entrega Rappidex. Motivo: '+reason});
    } catch (error:any) {
      this.logger.error('Falha no log auxiliar de encerramento '+deliveryId+': '+(error?.message||error));
    }
    this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(updated),updated.establishment?.cityId);
    return DeliveryResult.fromEntity(updated);
  }

  private hasValidIfoodPayout(delivery: DeliveryEntity) {
    const payout = delivery.motoboyDeliveryFee;
    const charge = delivery.establishmentDeliveryCharge;
    return typeof payout === 'number' && Number.isFinite(payout) && payout >= 0 &&
      typeof charge === 'number' && Number.isFinite(charge) && charge >= payout && delivery.feeResolutionStatus !== 'PENDING';
  }

  async finishDeliveryFromIfood(orderId: string, event?: any) {
    // A terminal event must identify the exact native order and merchant.
    if(!event?.merchantId||(event.orderId&&event.orderId!==orderId))return;
    const link=await this.ifoodOrderLinkService.findByIfoodOrderId(orderId,event.merchantId);
    const delivery=await this.deliveryRepository.findOne({where:link?{id:link.deliveryId}:{ifoodOrderId:orderId,ifoodMerchantId:event.merchantId} as any});
    if(!delivery||delivery.menuFlowOrderId||delivery.source==='MENU_FLOW'||delivery.ifoodOrderId!==orderId||
      delivery.ifoodMerchantId!==event.merchantId||(link&&link.shopkeeperId!==delivery.establishment?.id))return;

    const now=new Date(),ts=Date.parse(String(event?.createdAt||''));
    const fields={ifoodStatus:'CONCLUDED',externalStatus:'CONCLUDED',logisticsStatus:'CONCLUDED',
      ...this.clearIfoodWorkflow(),ifoodOperationallyReleased:false,ifoodLastEventCode:'CON',ifoodLastEventFullCode:'CONCLUDED',
      ...(Number.isFinite(ts)&&(!delivery.ifoodLastEventAt||ts>=new Date(delivery.ifoodLastEventAt).getTime())?{ifoodLastEventAt:new Date(ts)}:{}),
      updatedAt:addHours(now,-3)};
    const identity={id:delivery.id,isActive:true,status:delivery.status,ifoodOrderId:orderId,ifoodMerchantId:event.merchantId,
      source:{$ne:'MENU_FLOW'},menuFlowOrderId:null,ifoodStatus:delivery.ifoodStatus??null,
      ifoodLastEventAt:delivery.ifoodLastEventAt??null,updatedAt:delivery.updatedAt??null,
      'motoboy.id':delivery.motoboy?.id??null};
    const known=await this.ifoodEventService.findByOrderId(orderId);
    const evidence=verifiedTerminalEvidence(known,event.merchantId,orderId);
    if(evidence.conflict||(evidence.event&&this.ifoodTerminalCode(evidence.event.fullCode||evidence.event.code)==='CANCELLED')){
      this.logger.warn('Eventos terminais conflitantes iFood: '+delivery.id);return;
    }
    // Only genuine verified events or an official read permit automatic
    // non-financial closure. A legacy status alone is not evidence.
    const trusted=event.fromRead===true||(['POLLING','WEBHOOK_VERIFIED'].includes(event.verifiedSource)&&
      this.ifoodTerminalCode(event.fullCode||event.code)==='CONCLUDED')||
      (evidence.event&&this.ifoodTerminalCode(evidence.event.fullCode||evidence.event.code)==='CONCLUDED');
    if(!trusted)return;
    if([StatusDelivery.FINISHED,StatusDelivery.CANCELED].includes(delivery.status)){
      await this.reconcileClosedIfoodDelivery(delivery,{...event,fullCode:'CONCLUDED'});return;
    }
    if(!delivery.isActive||this.ifoodTerminalCode(delivery.ifoodStatus)==='CANCELLED')return;
    // A replay after the rider registers arrival must never stand in for
    // the rider's explicit handoff. The original CON predates that arrival.
    if (delivery.ifoodEarlyConclusionAt) return;
    const earlyConclusion = Boolean(
      link && delivery.motoboy?.id && delivery.onCoursedAt && !delivery.arrivedAtDestinationAt &&
      [StatusDelivery.ONCOURSE, StatusDelivery.ARRIVED_AT_STORE, StatusDelivery.COLLECTED].includes(delivery.status),
    );
    const archive=canArchiveExternallyConcluded(delivery,now)&&
      !hasVerifiedCourierMovement(known,event.merchantId,orderId);
    const canFinish=Boolean(delivery.motoboy?.id&&delivery.onCoursedAt&&delivery.arrivedAtStoreAt&&delivery.collectedAt&&delivery.arrivedAtDestinationAt&&
      [StatusDelivery.ARRIVED_AT_DESTINATION,StatusDelivery.AWAITING_CODE].includes(delivery.status)&&this.hasValidIfoodPayout(delivery));
    // Reuse the existing non-billable history state. Never mark a nonexistent
    // courier trip FINISHED, send cancellation to iFood or refund a concluded order.
    const filter=archive?{...this.getUnassignedDeliveryCondition(),...identity,
      onCoursedAt:null,arrivedAtStoreAt:null,collectedAt:null,arrivedAtDestinationAt:null,finishedAt:null,ifoodCodeVerifiedAt:null,
      ifoodAssignDriverSynced:{$ne:true},ifoodGoingToOriginSynced:{$ne:true},ifoodArrivedAtOriginSynced:{$ne:true},
      ifoodDispatchSynced:{$ne:true},ifoodArrivedAtDestinationSynced:{$ne:true},ifoodOperationallyReleased:{$ne:true},
      ifoodFinalizationPending:{$ne:true},ifoodCancellationRefundPending:{$ne:true},ifoodWorkflowAction:null,ifoodWorkflowActionState:null,
      ifoodLogisticsDetached:{$ne:true},ifoodClosedWithoutDelivery:{$ne:true},
      $or:[{ifoodWorkflowLeaseUntil:null},{ifoodWorkflowLeaseUntil:{$lte:now}}]}:identity;
    // Do not erase ambiguous movement evidence in an assigned/inconsistent
    // delivery. Stop further external actions through the recorded terminal status.
    const update=archive?{...fields,status:StatusDelivery.CANCELED,isActive:false,
      ifoodClosedWithoutDelivery:true,ifoodClosedWithoutDeliveryAt:now,ifoodClosedWithoutDeliveryBy:'SYSTEM_IFOOD',
      ifoodClosedWithoutDeliveryReason:'Conclusão oficial iFood sem corrida atribuída no Rappidex.',
      ifoodCancellationRefundPending:false}
      :canFinish?{...fields,status:StatusDelivery.FINISHED,finishedAt:fields.updatedAt}
      :{...(earlyConclusion ? { ifoodEarlyConclusionAt: now } : {}),
        ifoodStatus:fields.ifoodStatus,externalStatus:fields.externalStatus,logisticsStatus:fields.logisticsStatus,
        ifoodLastEventCode:fields.ifoodLastEventCode,ifoodLastEventFullCode:fields.ifoodLastEventFullCode,
        ...(fields.ifoodLastEventAt?{ifoodLastEventAt:fields.ifoodLastEventAt}:{}),updatedAt:fields.updatedAt};
    const result=await this.deliveryRepository.updateOne(filter as any,{$set:update} as any);
    if(!result.matchedCount)throw new ConflictException('Entrega mudou durante conclusão iFood.');
    if(!canFinish&&!archive)this.logger.warn('DIVERGENCIA_IFOOD_CONCLUSAO orderId='+orderId+' deliveryId='+delivery.id+': etapas ou repasse ausentes');
    const updated=await this.deliveryRepository.findOneByOrFail({id:delivery.id});
    this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(updated),updated.establishment?.cityId);
  }

  async findOneUserById(userId: string) {
    const user = await this.userRepository.findOneBy({ id: userId });

    if (!user) {
      throw new BadRequestException('Usuário não encontrado.');
    }

    return user;
  }

  private ensureCityAcceptsDeliveryRequests(city: CityEntity | null, user: UserEntity) {
    if (city?.deliveryRequestsBlocked === true && !this.isAdminOrSuperAdmin(user)) {
      throw new BadRequestException('Infelizmente as entregas foram encerradas por hoje nesta cidade.');
    }
  }

  private async ensureMotoboyCapacity(motoboyId: string, cityId: string) {
    const maxDeliveries = await this.getMaxConcurrentDeliveriesForCity(cityId);
    const deliveriesForMotoboy = await this.deliveryRepository.count({
      'motoboy.id': motoboyId,
      isActive: true,
      status: {
        $in: [
          StatusDelivery.PENDING,
          StatusDelivery.ONCOURSE,
          StatusDelivery.ARRIVED_AT_STORE,
          StatusDelivery.COLLECTED,
          StatusDelivery.ARRIVED_AT_DESTINATION,
          StatusDelivery.AWAITING_CODE,
        ],
      },
      'establishment.cityId': cityId,
      ifoodOperationallyReleased: { $ne: true },
    } as any);
    if (deliveriesForMotoboy >= maxDeliveries) {
      throw new BadRequestException(
        `Você não pode pegar mais do que ${maxDeliveries} solicitações nesta cidade.`,
      );
    }
  }

  private normalizeMaxConcurrentDeliveries(value: number | undefined | null): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 50
      ? value
      : this.defaultMaxConcurrentDeliveries;
  }

  private async getMaxConcurrentDeliveriesForCity(cityId: string): Promise<number> {
    if (!cityId || !ObjectId.isValid(cityId)) {
      throw new BadRequestException('Cidade inválida para limite de entregas.');
    }
    const city = await this.cityRepository.findOne({
      where: { _id: new ObjectId(cityId) },
    });
    if (!city) {
      throw new BadRequestException('Cidade não encontrada para configurar as entregas.');
    }
    return this.normalizeMaxConcurrentDeliveries(city.maxConcurrentDeliveries);
  }

  private async getCurrentAdminCityId(user: UserRequest): Promise<string> {
    // Lê a cidade atual do banco, pois a seleção do superadmin pode mudar
    // depois que o JWT foi emitido.
    const currentUser = await this.findOneUserById(user.id);
    if (currentUser.type !== UserType.ADMIN && currentUser.type !== UserType.SUPERADMIN) {
      throw new UnauthorizedException('Apenas administradores podem configurar entregas.');
    }
    if (!currentUser.cityId || !ObjectId.isValid(currentUser.cityId)) {
      throw new BadRequestException('Selecione uma cidade na aba Cidades antes de configurar as entregas.');
    }
    return currentUser.cityId;
  }

  async findConfigs(user: UserRequest) {
    const cityId = await this.getCurrentAdminCityId(user);
    const city = await this.cityRepository.findOne({ where: { _id: new ObjectId(cityId) } });
    if (!city) {
      throw new BadRequestException('A cidade selecionada não foi encontrada.');
    }
    return {
      status: 200,
      cityId,
      cityName: city.name,
      amount: this.normalizeMaxConcurrentDeliveries(city.maxConcurrentDeliveries),
      blockDeliverys: city.deliveryRequestsBlocked === true,
    };
  }

  async markArrivedAtStore(deliveryId: string, user: UserRequest) {
    return this.updateDelivery(
      deliveryId,
      { status: StatusDelivery.ARRIVED_AT_STORE },
      user,
    );
  }

  // The live company, not its historical snapshot embedded in a delivery,
  // owns the integration settings. Missing/ambiguous config is not authorization
  // to transfer a real order.
  private async detachedIfoodReason(row: DeliveryEntity, company?: UserEntity | null): Promise<string | null> {
    if (!row.ifoodOrderId || !row.ifoodMerchantId || row.menuFlowOrderId || row.source === 'MENU_FLOW') return null;
    if (isHomologationMerchant(row.ifoodMerchantId)) return 'MERCHANT_HOMOLOGACAO';
    if (!row.establishment?.id) return null;
    const live = company ?? await this.userRepository.findOneBy({id:row.establishment.id});
    if (!live || live.id !== row.establishment?.id) return null;
    if (live.useIfoodIntegration === false) return 'INTEGRACAO_IFOOD_DESATIVADA';
    // Honor an explicitly removed merchant, but never interpret a conflicting
    // mapping or a temporary API error as permission to take over a delivery.
    if (live.useIfoodIntegration === true && (live.ifoodMerchantId !== undefined || Array.isArray(live.ifoodMerchants))) {
      const configured = (live.ifoodMerchants || []).find(m => m.merchantId === row.ifoodMerchantId);
      const declared = configured ? configured.enabled !== false : live.ifoodMerchantId === row.ifoodMerchantId;
      if (!declared && await this.ifoodOrdersService.resolveTargetShopkeeperId(row.ifoodMerchantId) !== live.id) return 'MERCHANT_REMOVIDO';
    }
    if (live.menuFlowEnabled === false && (row.ifoodMenuFlowAccepted || row.releasedBy === 'MENU_FLOW_PDV')) return 'INTEGRACAO_MENU_FLOW_DESATIVADA';
    return null;
  }

  private async detachUnassignedIfood(row: DeliveryEntity, reason: string) {
    if (row.ifoodLogisticsDetached && !row.isActive) return true;
    if (!row.isActive || !row.ifoodOrderId || !row.ifoodMerchantId || row.menuFlowOrderId || row.source === 'MENU_FLOW' ||
        ![StatusDelivery.AWAITING_RELEASE,StatusDelivery.PENDING].includes(row.status) || this.isDeliveryAssigned(row) ||
        row.onCoursedAt || row.arrivedAtStoreAt || row.collectedAt || row.arrivedAtDestinationAt || row.finishedAt ||
        row.ifoodAssignDriverSynced || row.ifoodGoingToOriginSynced || row.ifoodArrivedAtOriginSynced || row.ifoodDispatchSynced ||
        row.ifoodArrivedAtDestinationSynced || row.ifoodOperationallyReleased || row.ifoodCodeVerifiedAt ||
        row.ifoodCancellationPending || row.ifoodFinalizationPending || row.ifoodCancellationRefundPending ||
        row.ifoodWorkflowAction || this.ifoodProgressRank(row.ifoodStatus) || this.ifoodTerminalCode(row.ifoodStatus) ||
        ['DSP','DISPATCHED'].includes(String(row.ifoodStatus || '').toUpperCase())) return false;
    const events = this.verifiedIfoodEvents(await this.ifoodEventService.findByOrderId(row.ifoodOrderId),row.ifoodMerchantId);
    if (events.some(event => [event.code,event.fullCode].some(code =>
      this.ifoodProgressRank(code) || this.ifoodTerminalCode(code) || ['DSP','DISPATCHED'].includes(code)))) return false;
    const now = new Date();
    const result = await this.deliveryRepository.updateOne({
      ...this.getUnassignedDeliveryCondition(),id:row.id, isActive:true,status:row.status,
      'establishment.id':row.establishment.id,ifoodOrderId:row.ifoodOrderId,ifoodMerchantId:row.ifoodMerchantId,
      ifoodStatus:row.ifoodStatus ?? null,ifoodLastEventAt:row.ifoodLastEventAt ?? null,updatedAt:row.updatedAt ?? null,
      source:{$ne:'MENU_FLOW'},menuFlowOrderId:null,onCoursedAt:null,arrivedAtStoreAt:null,collectedAt:null,
      arrivedAtDestinationAt:null,finishedAt:null,ifoodCodeVerifiedAt:null,
      ifoodAssignDriverSynced:{$ne:true},ifoodGoingToOriginSynced:{$ne:true},ifoodArrivedAtOriginSynced:{$ne:true},
      ifoodDispatchSynced:{$ne:true},ifoodArrivedAtDestinationSynced:{$ne:true},ifoodOperationallyReleased:{$ne:true},
      ifoodCancellationPending:{$ne:true},ifoodFinalizationPending:{$ne:true},ifoodCancellationRefundPending:{$ne:true},
      ifoodWorkflowAction:null,$or:[{ifoodWorkflowLeaseUntil:null},{ifoodWorkflowLeaseUntil:{$lte:now}}],
    } as any,{$set:{
      ...this.clearIfoodWorkflow(),status:StatusDelivery.CANCELED,isActive:false,updatedAt:addHours(now,-3),
      ifoodLogisticsDetached:true,ifoodLogisticsDetachedAt:now,ifoodLogisticsDetachedReason:reason,
    }} as any);
    if (!result.modifiedCount) return false;
    // Retain the unique order/link and audit fields so replay cannot re-import it.
    // No call to cancellation, completion, or the credit ledger is made.
    this.logger.log(`IFOOD_LOGISTICS_DETACHED deliveryId=${row.id} reason=${reason}`);
    this.ordersGateway.emitDeliveryDeleted(row.id,row.establishment?.cityId);
    return true;
  }

  private async rejectDetachedIfoodOperation(row: DeliveryEntity) {
    if (!row.ifoodOrderId || this.isDeliveryAssigned(row)) return;
    const reason = await this.detachedIfoodReason(row);
    if (!reason) return;
    await this.detachUnassignedIfood(row,reason);
    throw new ConflictException('Integração logística desativada para este pedido. Atualize a lista.');
  }

  // Bounded sweep also repairs orders left behind before this release. It
  // continues even without Menu Flow traffic and never archives assigned work.
  async reconcileDetachedIfoodDeliveries() {
    if (this.ifoodDetachRunning || Date.now() < this.ifoodDetachAfter) return;
    this.ifoodDetachRunning = true;
    this.ifoodDetachAfter = Date.now() + 15000;
    try {
      const rows = await this.deliveryRepository.find({where:{
        ...this.getUnassignedDeliveryCondition(),isActive:true,ifoodOrderId:{$type:'string'},ifoodMerchantId:{$type:'string'},
        menuFlowOrderId:null,source:{$ne:'MENU_FLOW'},status:{$in:[StatusDelivery.AWAITING_RELEASE,StatusDelivery.PENDING]},
        ...(this.ifoodDetachCursor && {id:{$gt:this.ifoodDetachCursor}}),
      } as any,order:{id:'ASC'},take:100});
      this.ifoodDetachCursor = rows.length === 100 ? rows[rows.length-1].id : '';
      const companies = new Map<string,UserEntity | null>();
      for (const row of rows) {
        try {
          const id = row.establishment?.id;
          if (!id) continue;
          if (!companies.has(id)) companies.set(id,await this.userRepository.findOneBy({id}));
          const company = companies.get(id);
          if (!company) continue;
          const reason = await this.detachedIfoodReason(row,company);
          if (reason) await this.detachUnassignedIfood(row,reason);
        } catch (error:any) { this.logger.warn(`Desvinculação iFood ${row.id}: ${error?.message || error}`); }
      }
    } finally { this.ifoodDetachRunning = false; }
  }

  // Read the original order even after the active integration ID was removed.
  // A historical snapshot or the still-associated company ID must prove the
  // restaurant relationship; a generic "not found" is never a detach receipt.
  async ifoodMerchantRouting(merchantId:string){
    return this.ifoodOrdersService.merchantRouting(merchantId);
  }

  // Refuse local ownership when even a historical or orphaned native link exists.
  async hasAnyIfoodDelivery(orderId:string,merchantId:string){
    return !!(await this.ifoodOrderLinkService.findByIfoodOrderId(orderId,merchantId)||
      await this.findImportedIfoodDelivery(orderId,merchantId));
  }

  async syncUnlinkedMenuFlowIfood(data: {
    restaurantId: string; merchantId: string; orderId: string; deliveryId?: string; action: 'STATUS' | 'READY' | 'ISOLATE_TEST';
  }) {
    const {merchantId,orderId} = data;
    const link = await this.ifoodOrderLinkService.findByIfoodOrderId(orderId,merchantId);
    if (link && data.deliveryId && data.deliveryId !== link.deliveryId) return {found:false,linked:false};
    const candidate = link
      ? await this.deliveryRepository.findOne({where:{id:link.deliveryId,ifoodOrderId:orderId,ifoodMerchantId:merchantId} as any})
      : await this.findImportedIfoodDelivery(orderId,merchantId);
    const proveTest = async () => {
      if (isHomologationMerchant(merchantId)) return true;
      if (data.action !== 'ISOLATE_TEST') return false;
      const official = await this.ifoodOrdersService.getOrderDetails(orderId,merchantId);
      return official?.id === orderId && official?.merchant?.id === merchantId && isOfficialTestOrder(official);
    };
    if (!candidate) {
      if (!link && !data.deliveryId && data.action === 'ISOLATE_TEST' && await proveTest()) {
        return {found:false,linked:false,isolated:true,orderId,merchantId};
      }
      return {found:false,linked:false};
    }
    const companyId = candidate.establishment?.id;
    if (!companyId || (link && (companyId !== link.shopkeeperId || candidate.id !== link.deliveryId)) ||
        (data.deliveryId && candidate.id !== data.deliveryId) || candidate.ifoodOrderId !== orderId ||
        candidate.ifoodMerchantId !== merchantId || candidate.menuFlowOrderId || candidate.source === 'MENU_FLOW') return {found:false,linked:false};
    const company = await this.userRepository.findOneBy({id:companyId});
    const historical = sameCompanyId(candidate.establishment?.menuFlowCompanyId,data.restaurantId);
    if (!company || (company.menuFlowCompanyId && !sameCompanyId(company.menuFlowCompanyId,data.restaurantId)) ||
        (!historical && !sameCompanyId(company.menuFlowCompanyId,data.restaurantId))) return {found:false,linked:false};
    if (candidate.ifoodLogisticsDetached && !candidate.isActive) return {found:true,orderId,merchantId,deliveryId:candidate.id,status:'DESVINCULADO'};
    const reason = await this.detachedIfoodReason(candidate,company) ||
      (data.action === 'ISOLATE_TEST' && await proveTest() ? 'PEDIDO_HOMOLOGACAO' : null);
    if (reason && !candidate.ifoodLogisticsDetached) await this.detachUnassignedIfood(candidate,reason);
    const current = await this.deliveryRepository.findOne({where:{id:candidate.id,ifoodOrderId:orderId,ifoodMerchantId:merchantId,
      'establishment.id':companyId,menuFlowOrderId:null,source:{$ne:'MENU_FLOW'}} as any});
    if (!current) return {found:false,linked:false};
    return {found:true,orderId,merchantId,deliveryId:current.id,
      status:current.ifoodLogisticsDetached && !current.isActive ? 'DESVINCULADO' : current.status};
  }

  async syncMenuFlowIfood(company: UserEntity, data: {
    merchantId: string; orderId: string; deliveryId?: string; action: 'STATUS' | 'READY' | 'ISOLATE_TEST';
  }) {
    const { merchantId, orderId } = data;
    if (await this.ifoodOrdersService.resolveTargetShopkeeperId(merchantId) !== company.id) {
      return { found: false, linked: false };
    }
    const link = await this.ifoodOrderLinkService.findByIfoodOrderId(orderId, merchantId);
    let isolation = isHomologationMerchant(merchantId);
    if (data.action === 'ISOLATE_TEST' && !isolation) {
      const official = await this.ifoodOrdersService.getOrderDetails(orderId,merchantId);
      isolation = official?.id === orderId && official?.merchant?.id === merchantId && isOfficialTestOrder(official);
      if (!isolation) throw new ConflictException('Pedido não identificado como homologação pelo iFood.');
    }
    if (!link && isolation && !data.deliveryId) {
      // A competing import is prohibited by the official-test/merchant guards.
      const existing = await this.findImportedIfoodDelivery(orderId,merchantId);
      if (!existing) return {found:false,linked:false,isolated:true,orderId,merchantId};
    }
    if (!link || link.shopkeeperId !== company.id || (data.deliveryId && data.deliveryId !== link.deliveryId)) {
      return { found: false, linked: true };
    }
    const key = {
      id: link.deliveryId, ifoodOrderId: orderId, ifoodMerchantId: merchantId,
      'establishment.id': company.id, source: { $ne: 'MENU_FLOW' }, menuFlowOrderId: null,
    };
    const read = () => this.deliveryRepository.findOne({ where: key as any });
    let delivery = await read();
    if (!delivery) return { found: false, linked: true };
    const reason = isolation ? 'PEDIDO_HOMOLOGACAO' : await this.detachedIfoodReason(delivery,company);
    if (reason && !delivery.ifoodLogisticsDetached) {
      await this.detachUnassignedIfood(delivery,reason);
      delivery = await read();
      if (!delivery) return {found:false,linked:true};
    }
    if (delivery.ifoodLogisticsDetached && !delivery.isActive) {
      return {found:true,orderId,merchantId,deliveryId:delivery.id,status:'DESVINCULADO'};
    }
    // If detachment is refused because work has started, report it but never
    // release or reassign the order on behalf of the disconnected integration.
    if (reason || data.action === 'ISOLATE_TEST') return {found:true,orderId,merchantId,deliveryId:delivery.id,status:delivery.status};

    if (data.action === 'READY' && delivery.status === StatusDelivery.AWAITING_RELEASE &&
        delivery.isActive && !this.isDeliveryAssigned(delivery) && !delivery.ifoodCancellationPending &&
        !delivery.ifoodFinalizationPending && !this.ifoodTerminalCode(delivery.ifoodStatus) &&
        !this.ifoodProgressRank(delivery.ifoodStatus) &&
        !['DSP', 'DISPATCHED'].includes(String(delivery.ifoodStatus || '').toUpperCase())) {
      const events = this.verifiedIfoodEvents(await this.ifoodEventService.findByOrderId(orderId), merchantId);
      const closedOrAssigned = events.some(event => [event.code, event.fullCode].some(code =>
        this.ifoodTerminalCode(code) || this.ifoodProgressRank(code) || ['DISPATCHED', 'DSP'].includes(code)));
      if (!closedOrAssigned) {
        const now = addHours(new Date(), -3);
        // Same-order retries, a concurrent claim or cancellation cannot re-open or reassign the delivery.
        const result = await this.deliveryRepository.updateOne({
          ...key, ...this.getUnassignedDeliveryCondition(), isActive: true, status: StatusDelivery.AWAITING_RELEASE,
          ifoodStatus: delivery.ifoodStatus ?? null, ifoodCancellationPending: { $ne: true },
          ifoodFinalizationPending: { $ne: true }, updatedAt: delivery.updatedAt ?? null,
        } as any, { $set: { status: StatusDelivery.PENDING, releasedAt: now, updatedAt: now,
          releasedBy: 'MENU_FLOW_PDV' } } as any);
        delivery = await read();
        if (!delivery) return { found: false, linked: true };
        if (result.matchedCount) {
          this.logger.log(`Liberação iFood pelo Menu Flow deliveryId=${delivery.id}`);
          this.ordersGateway.emitDeliveryUpdated(DeliveryResult.fromEntity(delivery), delivery.establishment?.cityId);
        }
      }
    }
    return { found: true, orderId, merchantId, deliveryId: delivery.id, status: delivery.status };
  }

  async releaseDelivery(
    deliveryId: string,
    user: UserRequest,
    data?: ReleaseDeliveryDto,
  ) {
    const userFinded = await this.findOneUserById(user.id);
    if (
      ![
        UserType.ADMIN,
        UserType.SUPERADMIN,
        UserType.SHOPKEEPER,
        UserType.SHOPKEEPERADMIN,
      ].includes(userFinded.type as any)
    ) {
      throw new UnauthorizedException(
        'Você não tem permissão para liberar pedido.',
      );
    }
    const delivery = await this.deliveryRepository.findOneByOrFail({
      id: deliveryId,
    });
    if (delivery.ifoodCancellationPending) throw new BadRequestException('Cancelamento iFood aguardando confirmação.');
    if (delivery.ifoodOrderId && this.ifoodTerminalCode(delivery.ifoodStatus)) throw new BadRequestException('Pedido encerrado no iFood. Solicite regularização à administração.');
    if (delivery.status !== StatusDelivery.AWAITING_RELEASE) {
      throw new BadRequestException('Entrega não está aguardando liberação.');
    }

    if (
      this.isShopkeeperUser(userFinded) &&
      delivery.establishment?.id !== userFinded.id
    ) {
      throw new ForbiddenException('Você não é o dono dessa entrega.');
    }

    this.ensureCityAccess(
      userFinded,
      delivery.establishment?.cityId ?? userFinded.cityId,
    );

    await this.rejectDetachedIfoodOperation(delivery);
    const motoboyIdFromBody = this.normalizeMotoboyId(data?.motoboyId);
    const motoboyIdAlreadySaved = this.normalizeMotoboyId(
      delivery?.motoboy?.id,
    );
    const isPreviouslyAssigned = this.isDeliveryAssigned(delivery);

    // Selecionar/salvar não libera a entrega automaticamente. Enquanto ela estiver
    // em AGUARDANDO_LIBERACAO, o lojista pode LIBERAR para o mesmo motoboy salvo,
    // mas não pode trocá-lo ou retirar a atribuição.
    if (this.isShopkeeperUser(userFinded) && isPreviouslyAssigned) {
      if (
        !motoboyIdAlreadySaved ||
        (motoboyIdFromBody && motoboyIdFromBody !== motoboyIdAlreadySaved)
      ) {
        throw new ForbiddenException(
          'Entrega já atribuída: somente administradores podem trocar o motoboy.',
        );
      }
    }

    const finalMotoboyId =
      this.isShopkeeperUser(userFinded) && isPreviouslyAssigned
        ? motoboyIdAlreadySaved
        : motoboyIdFromBody || motoboyIdAlreadySaved;

    let motoboy = null;
    let nextStatus = StatusDelivery.PENDING;

    if (finalMotoboyId) {
      motoboy = await this.findOneUserById(finalMotoboyId);

      if (motoboy.type !== UserType.MOTOBOY) {
        throw new BadRequestException('Usuário selecionado não é motoboy.');
      }
      this.ensureCityAccess(userFinded, motoboy.cityId);

      nextStatus = StatusDelivery.ONCOURSE;
    }

    const releasedAt = addHours(new Date(), -3);
    const releasePayload = this.buildPersistableDelivery({
      ...delivery,
      status: nextStatus,
      motoboy,
      onCoursedAt: delivery.onCoursedAt ?? (motoboy ? releasedAt : null),
      assignedAt: motoboy && finalMotoboyId !== motoboyIdAlreadySaved
        ? releasedAt
        : delivery.assignedAt,
      releasedAt,
      releasedBy: userFinded.id,
      updatedAt: releasedAt,
      menuFlowSyncPending:
        delivery.source === 'MENU_FLOW' ? true : delivery.menuFlowSyncPending,
      menuFlowSyncError:
        delivery.source === 'MENU_FLOW' ? '' : delivery.menuFlowSyncError,
    });

    let updated: DeliveryEntity;
    if (this.isShopkeeperUser(userFinded) || this.isAdminOrSuperAdmin(userFinded)) {
      // Compare-and-set: permite liberar sem atribuição prévia ou liberar
      // exclusivamente para o MESMO motoboy já salvo. Nunca permite reatribuir.
      // A verificação é atômica: troca concorrente, cancelamento ou outra liberação
      // invalidam esta operação em vez de sobrescrever o estado atualizado.
      const { internalId, id, ...setPayload } = releasePayload;
      this.preserveIfoodEventFields(setPayload, delivery);
      void internalId;
      void id;
      const releaseResult = await this.deliveryRepository.updateOne(
        {
          id: delivery.id,
          ...(isPreviouslyAssigned
            ? { 'motoboy.id': motoboyIdAlreadySaved }
            : this.getUnassignedDeliveryCondition()),
          status: StatusDelivery.AWAITING_RELEASE,
          ...(delivery.ifoodOrderId ? {ifoodCancellationPending:{$ne:true},ifoodStatus:{$nin:['CON','CONCLUDED','CAN','CANCELLED','CANCELED']}} : {}),
          isActive: true,
        } as any,
        { $set: setPayload } as any,
      );
      if (!releaseResult?.matchedCount) {
        throw new ConflictException(
          'Entrega já atribuída ou liberada por outro usuário. Atualize o painel.',
        );
      }
      updated = await this.deliveryRepository.findOneByOrFail({ id: delivery.id });
    } else {
      updated = await this.deliveryRepository.save(releasePayload);
    }

    this.queueMenuFlowStatus(updated);
    if (delivery.motoboy?.id !== updated.motoboy?.id) this.logger.warn(`ATRIBUICAO_LIBERACAO deliveryId=${delivery.id} actor=${userFinded.id} role=${userFinded.type} after=${updated.motoboy?.id || '-'}`);
    const ifoodLink = await this.ifoodOrderLinkService.findByDeliveryId(
      delivery.id,
    );
    if (ifoodLink && nextStatus === StatusDelivery.ONCOURSE && motoboy) {
      try {
        const syncFlags = await this.syncIfoodOnCourseIfNeeded(
          delivery,
          updated,
          ifoodLink.ifoodOrderId,
          ifoodLink.merchantId,
        );

        if (Object.keys(syncFlags).length > 0) {
          await this.saveIfoodSyncFlags(updated.id, syncFlags);
          Object.assign(updated, syncFlags);
        }
      } catch (error: any) {
        this.logger.error(
          `Falha ao sincronizar ACAMINHO no iFood durante liberação da entrega ${delivery.id}. orderId=${ifoodLink.ifoodOrderId} merchantId=${ifoodLink.merchantId} status=${error?.response?.status || error?.status || 'N/A'} message=${error?.response?.data?.message || error?.message || error}`,
          error?.stack || error,
        );
        // não bloquear liberação local por falha externa do iFood
      }
    }

    this.ordersGateway.emitDeliveryUpdated(
      DeliveryResult.fromEntity(updated),
      updated.establishment?.cityId,
    );
    if (updated.ifoodWorkflowV2) void this.retryIfoodWorkflow();
    return DeliveryResult.fromEntity(updated);
  }

  async updateExternalIfoodStatus(orderId: string, event?: any) {
    const ifoodLink = await this.ifoodOrderLinkService.findByIfoodOrderId(orderId, event?.merchantId || undefined);
    const delivery = await this.deliveryRepository.findOne({
      where: { ...(ifoodLink ? {id: ifoodLink.deliveryId} : {ifoodOrderId: orderId, ...(event?.merchantId ? {ifoodMerchantId: event.merchantId} : {})}), isActive:true } as any,
    });
    if (!delivery) return;

    const externalCode = String(
      event?.fullCode || event?.code || event?.metadata?.status || '',
    ).trim().toUpperCase();
    if (!externalCode || delivery.menuFlowOrderId || (event?.merchantId && delivery.ifoodMerchantId && event.merchantId!==delivery.ifoodMerchantId) || [StatusDelivery.FINISHED, StatusDelivery.CANCELED].includes(delivery.status)) return;
    if (this.ifoodTerminalCode(delivery.ifoodStatus) && !this.ifoodTerminalCode(externalCode)) return;
    // Terminal updates are applied atomically with workflow cleanup by the terminal handlers.
    if (this.ifoodTerminalCode(externalCode)) return;

    const timestamp = Date.parse(String(event?.createdAt || ''));
    const terminal = ['CAN','CANCELLED','CON','CONCLUDED'].includes(externalCode);
    if (['CARF','CRF','CANCELLATION_REQUEST_FAILED'].includes(externalCode) && delivery.ifoodCancellationRequestedAt && (!Number.isFinite(timestamp) || timestamp < new Date(delivery.ifoodCancellationRequestedAt).getTime()-1000)) return;
    if (!terminal && (!Number.isFinite(timestamp) || (delivery.ifoodLastEventAt && timestamp < new Date(delivery.ifoodLastEventAt).getTime()))) return;
    const previousRank = this.ifoodProgressRank(delivery.ifoodStatus);
    const incomingRank = this.ifoodProgressRank(externalCode);
    if (previousRank > 0 && incomingRank > 0 && incomingRank < previousRank) return;
    const condition = { id: delivery.id, isActive: true, status: delivery.status, ifoodStatus: delivery.ifoodStatus ?? null,
      ...(!terminal ? {$or:[{ifoodLastEventAt:null},{ifoodLastEventAt:{$lte:new Date(timestamp)}}]} : {}) } as any;
    const result = await this.deliveryRepository.updateOne(condition,
      { $set: { ifoodStatus: externalCode, externalStatus: externalCode, logisticsStatus: externalCode,
        ifoodLastEventCode:event?.code || null, ifoodLastEventFullCode:event?.fullCode || null,
        ...(delivery.ifoodWorkflowV2 && this.ifoodProgressRank(externalCode)>0 ? {ifoodWorkflowRetryAt:new Date()} : {}),
        ...(['DDCR','DELIVERY_DROP_CODE_REQUESTED'].includes(externalCode) && ['POLLING','WEBHOOK_VERIFIED'].includes(event?.verifiedSource) && delivery.status===StatusDelivery.ARRIVED_AT_DESTINATION
          ? {status:StatusDelivery.AWAITING_CODE, awaitingCodeAt:addHours(new Date(),-3)} : {}),
        ...(Number.isFinite(timestamp) && (!delivery.ifoodLastEventAt || timestamp>=new Date(delivery.ifoodLastEventAt).getTime()) ? {ifoodLastEventAt:new Date(timestamp)} : {}) } } as any);
    if (!result.matchedCount) throw new ConflictException('Evento iFood concorrente; será reprocessado.');
    const updated = await this.deliveryRepository.findOneByOrFail({ id: delivery.id });

    this.ordersGateway.emitDeliveryUpdated(
      DeliveryResult.fromEntity(updated),
      updated.establishment?.cityId,
    );
  }

  async changeConfigs(configs: ConfigsDto, user: UserRequest) {
    // Nunca confie na cidade do token ou em uma cidade enviada pelo cliente.
    // cityId no corpo apenas confirma qual cidade estava sendo exibida na tela.
    const cityId = await this.getCurrentAdminCityId(user);
    if (configs.cityId !== undefined && configs.cityId !== cityId) {
      throw new ConflictException('A cidade selecionada mudou. Recarregue as configurações e tente novamente.');
    }

    const changes: { maxConcurrentDeliveries?: number; deliveryRequestsBlocked?: boolean } = {};
    if (configs.amountDeliverys !== undefined) {
      const textValue = String(configs.amountDeliverys).trim();
      const maxConcurrentDeliveries = Number(textValue);
      if (!/^\d+$/.test(textValue) || !Number.isInteger(maxConcurrentDeliveries) ||
          maxConcurrentDeliveries < 1 || maxConcurrentDeliveries > 50) {
        throw new BadRequestException('Informe um limite inteiro entre 1 e 50 entregas.');
      }
      changes.maxConcurrentDeliveries = maxConcurrentDeliveries;
    }

    if (configs.blockDeliverys !== undefined) {
      if (![true, false, 'true', 'false'].includes(configs.blockDeliverys)) {
        throw new BadRequestException('Informe um valor válido para o bloqueio de entregas.');
      }
      // Salva o estado solicitado (inclusive false), em vez de alternar o global.
      changes.deliveryRequestsBlocked = configs.blockDeliverys === true || configs.blockDeliverys === 'true';
    }

    if (!Object.keys(changes).length) {
      throw new BadRequestException('Informe uma configuração de entregas para alterar.');
    }
    const result = await this.cityRepository.updateOne(
      { _id: new ObjectId(cityId) },
      { $set: changes },
    );
    if (!result.matchedCount) {
      throw new BadRequestException('Cidade não encontrada para salvar as configurações.');
    }

    return {
      status: 200,
      message: 'Configurações alteradas com sucesso.',
    };
  }

  private isPendingClaimAttempt(
    delivery: DeliveryEntity,
    deliveryData: UpdateDeliveryDto,
  ) {
    const requestedMotoboyId = this.normalizeMotoboyId(deliveryData.motoboyId);

    return (
      delivery.status === StatusDelivery.PENDING &&
      !this.isDeliveryAssigned(delivery) &&
      !!requestedMotoboyId &&
      (!deliveryData.status || deliveryData.status === StatusDelivery.ONCOURSE)
    );
  }

  private async persistDeliveryUpdate(
    deliveryId: string,
    data: Record<string, any>,
    requireUnassigned = false,
    expected?: DeliveryEntity,
  ) {
    const currentDelivery = await this.deliveryRepository.findOneByOrFail({
      id: deliveryId,
    });

    if (expected && (currentDelivery.status !== expected.status || currentDelivery.isActive !== expected.isActive || currentDelivery.motoboy?.id !== expected.motoboy?.id || String(currentDelivery.updatedAt) !== String(expected.updatedAt))) {
      throw new ConflictException('Entrega alterada por outra operação. Atualize o painel.');
    }
    if (expected?.ifoodOrderId && data.status !== StatusDelivery.FINISHED &&
        (Boolean(currentDelivery.ifoodFinalizationPending)!==Boolean(expected.ifoodFinalizationPending) || Boolean(currentDelivery.ifoodOperationallyReleased)!==Boolean(expected.ifoodOperationallyReleased))) {
      throw new ConflictException('A finalização iFood mudou durante a operação. Atualize o painel.');
    }
    const sanitizedData = Object.fromEntries(
      Object.entries(data || {}).filter(([, value]) => value !== undefined),
    );

    const persistable = this.buildPersistableDelivery({
      ...currentDelivery,
      ...sanitizedData,
    });

    if (
      currentDelivery.source === 'MENU_FLOW' &&
      (currentDelivery.status !== persistable.status || currentDelivery.motoboy?.id !== persistable.motoboy?.id)
    ) {
      persistable.menuFlowSyncPending = true;
      persistable.menuFlowSyncError = '';
    }

    const { internalId, id, ...setPayload } = persistable;
    this.preserveIfoodEventFields(setPayload, currentDelivery);
    const finishingIfood = Boolean(currentDelivery.ifoodOrderId && !currentDelivery.menuFlowOrderId && persistable.status===StatusDelivery.FINISHED && currentDelivery.status!==StatusDelivery.FINISHED);
    if (finishingIfood) Object.assign(setPayload,this.clearIfoodWorkflow());
    if (currentDelivery.ifoodWorkflowV2 && !currentDelivery.ifoodWorkflowAction && !currentDelivery.ifoodFinalizationPending && currentDelivery.status!==persistable.status && !finishingIfood) Object.assign(setPayload,{ifoodWorkflowRetryAt:new Date()});

    void internalId;
    void id;

    const result = await this.deliveryRepository.updateOne(
      {
        id: deliveryId,
        ...(requireUnassigned ? this.getUnassignedDeliveryCondition() : {}),
        status: currentDelivery.status,
        isActive: currentDelivery.isActive,
        ...(currentDelivery.ifoodOrderId ? {'motoboy.id':currentDelivery.motoboy?.id ?? null} : {}),
        ...(currentDelivery.ifoodOrderId ? { ifoodEarlyConclusionAt: null } : {}),
        ...(!finishingIfood && currentDelivery.ifoodOrderId && currentDelivery.status !== persistable.status
          ? { ifoodStatus: { $nin: ['CON','CONCLUDED','CAN','CANCELLED','CANCELED'] } } : {}),
        ...(finishingIfood ? {ifoodStatus:{$in:['CON','CONCLUDED']},ifoodCancellationPending:{$ne:true}} : currentDelivery.ifoodOrderId ? {ifoodCancellationPending:currentDelivery.ifoodCancellationPending ?? null,ifoodFinalizationPending:currentDelivery.ifoodFinalizationPending ?? null} : {}),
        updatedAt: currentDelivery.updatedAt,
      } as any,
      { $set: setPayload } as any,
    );

    if (!result?.matchedCount) {
      if (requireUnassigned) {
        throw new ConflictException(
          'A entrega já foi atribuída ou alterada. Atualize o painel para continuar.',
        );
      }
      throw new BadRequestException('Entrega não encontrada.');
    }

    const updated = await this.deliveryRepository.findOneByOrFail({ id: deliveryId });
    this.queueMenuFlowStatus(updated);
    return updated;
  }

  private preserveIfoodEventFields(payload:Record<string,any>, delivery:DeliveryEntity) {
    if (!delivery.ifoodOrderId) return;
    for (const key of ['ifoodStatus','externalStatus','logisticsStatus','ifoodLastEventCode','ifoodLastEventFullCode']) delete payload[key];
    if (delivery.ifoodWorkflowV2) for (const key of ['ifoodAssignDriverSynced','ifoodGoingToOriginSynced','ifoodArrivedAtOriginSynced','ifoodDispatchSynced','ifoodArrivedAtDestinationSynced']) delete payload[key];
  }

  private withoutCreditMarkers(user:any) {
    if (!user) return user;
    const {ifoodCreditConsumedOrderIds,ifoodCreditRefundedOrderIds,...rest} = user;
    return rest;
  }

  private buildPersistableDelivery(data: Record<string, any>) {
    return {
      internalId: data.internalId,
      id: data.id,
      clientName: data.clientName,
      clientPhone: data.clientPhone,
      clientLocation: data.clientLocation ?? null,
      clientAddress: data.clientAddress ?? null,
      addressComplement: data.addressComplement ?? null,
      addressReference: data.addressReference ?? null,
      addressNeighborhood: data.addressNeighborhood ?? null,
      // Campos financeiros preservados em qualquer atualização de status (iFood, Menu Flow, motoboy).
      neighborhoodId: data.neighborhoodId ?? null,
      neighborhoodDeliveryFee: data.neighborhoodDeliveryFee ?? null,
      motoboyDeliveryFee: data.motoboyDeliveryFee ?? null,
      platformServiceFee: data.platformServiceFee ?? null,
      establishmentDeliveryCharge: data.establishmentDeliveryCharge ?? null,
      feeResolutionStatus: data.feeResolutionStatus ?? null,
      addressCity: data.addressCity ?? null,
      addressState: data.addressState ?? null,
      addressZipCode: data.addressZipCode ?? null,
      addressLatitude: data.addressLatitude ?? null,
      addressLongitude: data.addressLongitude ?? null,
      addressMapsUrl: data.addressMapsUrl ?? null,
      status: data.status,
      establishment: this.withoutCreditMarkers(data.establishment) ?? null,
      motoboy: this.withoutCreditMarkers(data.motoboy) ?? null,
      value: data.value,
      observation: data.observation,
      destinationObservation: data.destinationObservation ?? null,
      destinationObservationConfirmed:
        data.destinationObservationConfirmed ?? false,
      soda: data.soda,
      payment: data.payment,
      isActive: data.isActive,
      createdAt: data.createdAt ?? null,
      createdBy: data.createdBy ?? null,
      updatedAt: data.updatedAt ?? null,
      onCoursedAt: data.onCoursedAt ?? null,
      assignedAt: data.assignedAt ?? null,
      collectedAt: data.collectedAt ?? null,
      arrivedAtStoreAt: data.arrivedAtStoreAt ?? null,
      arrivedAtDestinationAt: data.arrivedAtDestinationAt ?? null,
      awaitingCodeAt: data.awaitingCodeAt ?? null,
      ifoodStatus: data.ifoodStatus ?? null,
      externalStatus: data.externalStatus ?? null,
      logisticsStatus: data.logisticsStatus ?? null,
      ifoodOrderId: data.ifoodOrderId ?? null,
      ifoodDisplayId: data.ifoodDisplayId ?? null,
      orderLocator: data.orderLocator ?? null,
      ifoodMerchantId: data.ifoodMerchantId ?? null,
      ifoodMerchantName: data.ifoodMerchantName ?? null,
      ifoodImportedAt: data.ifoodImportedAt ?? null,
      ifoodLastEventCode: data.ifoodLastEventCode ?? null,
      ifoodLastEventFullCode: data.ifoodLastEventFullCode ?? null,
      ifoodConfirmedAt: data.ifoodConfirmedAt ?? null,
      releasedAt: data.releasedAt ?? null,
      releasedBy: data.releasedBy ?? null,
      finishedAt: data.finishedAt ?? null,
      canceledAt: data.canceledAt ?? null,
      manualFinishedById: data.manualFinishedById ?? null,
      manualFinishedAt: data.manualFinishedAt ?? null,
      manualFinishedReason: data.manualFinishedReason ?? null,
      manualFinishedIfoodStatus: data.manualFinishedIfoodStatus ?? null,
      ifoodAssignDriverSynced: data.ifoodAssignDriverSynced ?? false,
      ifoodGoingToOriginSynced: data.ifoodGoingToOriginSynced ?? false,
      ifoodArrivedAtOriginSynced: data.ifoodArrivedAtOriginSynced ?? false,
      ifoodDispatchSynced: data.ifoodDispatchSynced ?? false,
      ifoodArrivedAtDestinationSynced:
        data.ifoodArrivedAtDestinationSynced ?? false,
      source: data.source ?? null,
      menuFlowOrderId: data.menuFlowOrderId ?? null,
      menuFlowOrderNumber: data.menuFlowOrderNumber ?? null,
      menuFlowCompanyId: data.menuFlowCompanyId ?? null,
      menuFlowRestaurantName: data.menuFlowRestaurantName ?? null,
      menuFlowSubtotalCents: data.menuFlowSubtotalCents ?? null,
      menuFlowDeliveryFeeCents: data.menuFlowDeliveryFeeCents ?? null,
      menuFlowServiceFeeCents: data.menuFlowServiceFeeCents ?? null,
      menuFlowDiscountCents: data.menuFlowDiscountCents ?? null,
      menuFlowTotalCents: data.menuFlowTotalCents ?? null,
      menuFlowPaymentMethod: data.menuFlowPaymentMethod ?? null,
      menuFlowNeedsChange: data.menuFlowNeedsChange ?? false,
      menuFlowChangeForCents: data.menuFlowChangeForCents ?? null,
      menuFlowExpectedChangeCents: data.menuFlowExpectedChangeCents ?? null,
      menuFlowItems: data.menuFlowItems ?? [],
      menuFlowSyncPending: data.menuFlowSyncPending ?? false,
      menuFlowLastSyncAt: data.menuFlowLastSyncAt ?? null,
      menuFlowLastSyncedStatus: data.menuFlowLastSyncedStatus ?? null,
      menuFlowSyncError: data.menuFlowSyncError ?? '',
    };
  }

  async updateIfoodOrderLocatorIfBetter(
    deliveryId: string,
    nextLocator?: string | null,
    ifoodDisplayId?: string | null,
  ) {
    const normalizedLocator = String(nextLocator || '').trim();

    if (!normalizedLocator) {
      return;
    }

    const delivery = await this.deliveryRepository.findOne({
      where: { id: deliveryId, isActive: true } as any,
    });

    if (!delivery) {
      return;
    }

    const currentLocator = String((delivery as any).orderLocator || '').trim();
    const displayId = String(
      ifoodDisplayId || (delivery as any).ifoodDisplayId || '',
    ).trim();
    const ifoodOrderId = String((delivery as any).ifoodOrderId || '').trim();

    if (
      currentLocator &&
      currentLocator !== displayId &&
      currentLocator !== ifoodOrderId
    ) {
      return;
    }

    await this.deliveryRepository.updateOne(
      { id: deliveryId } as any,
      {
        $set: {
          orderLocator: normalizedLocator,
          updatedAt: addHours(new Date(), -3),
        },
      } as any,
    );
  }

  private async saveIfoodSyncFlags(
    deliveryId: string,
    flags: Partial<Record<string, boolean>>,
  ) {
    const keysToPersist = Object.keys(flags).filter((key) => flags[key]);

    if (!keysToPersist.length) {
      return;
    }

    const updatePayload = keysToPersist.reduce(
      (acc, key) => {
        acc[key] = true;
        return acc;
      },
      { updatedAt: addHours(new Date(), -3) } as Record<string, any>,
    );

    await this.deliveryRepository.updateOne(
      { id: deliveryId } as any,
      { $set: updatePayload } as any,
    );
  }

  private async rollbackPendingClaimAfterIfoodSyncFailure(
    deliveryId: string,
    motoboyId: string,
  ) {
    const rollbackAt = addHours(new Date(), -3);

    const rollbackResult = await this.deliveryRepository.updateOne(
      {
        id: deliveryId,
        isActive: true,
        status: StatusDelivery.ONCOURSE,
        'motoboy.id': motoboyId,
      } as any,
      {
        $set: {
          status: StatusDelivery.PENDING,
          motoboy: null,
          onCoursedAt: null,
          assignedAt: null,
          ifoodAssignDriverSynced: false,
          ifoodGoingToOriginSynced: false,
          updatedAt: rollbackAt,
        },
      } as any,
    );

    if (rollbackResult?.modifiedCount) {
      this.logger.warn(
        `Rollback aplicado para delivery ${deliveryId} após falha de sincronização iFood no fluxo PENDENTE -> ACAMINHO. Entrega retornada para PENDENTE e motoboy removido.`,
      );
      return;
    }

    this.logger.warn(
      `Rollback não aplicado para delivery ${deliveryId} após falha de sincronização iFood, pois a entrega não estava mais em ACAMINHO com o mesmo motoboy.`,
    );
  }

  private async claimPendingDeliveryAtomically(
    deliveryFinded: DeliveryEntity,
    changedDelivery: Record<string, any>,
    motoboyFinded: UserEntity,
  ) {
    await this.rejectDetachedIfoodOperation(deliveryFinded);
    const dateForUse = addHours(new Date(), -3);

    const deliveryToPersist = this.buildPersistableDelivery({
      ...changedDelivery,
      status: StatusDelivery.ONCOURSE,
      motoboy: motoboyFinded,
      onCoursedAt: changedDelivery.onCoursedAt ?? dateForUse,
      updatedAt: dateForUse,
    });

    if (deliveryFinded.source === 'MENU_FLOW') {
      deliveryToPersist.menuFlowSyncPending = true;
      deliveryToPersist.menuFlowSyncError = '';
    }

    const { internalId, id, ...claimPayload } = deliveryToPersist;
    this.preserveIfoodEventFields(claimPayload, deliveryFinded);

    void internalId;
    void id;

    const claimResult = await this.deliveryRepository.updateOne(
      {
        id: deliveryFinded.id,
        isActive: true,
        status: StatusDelivery.PENDING,
        ...(deliveryFinded.ifoodOrderId ? {ifoodCancellationPending:{$ne:true}} : {}),
        $or: [{ motoboy: null }, { motoboy: { $exists: false } }],
      } as any,
      {
        $set: claimPayload,
      } as any,
    );

    if (!claimResult?.modifiedCount) {
      const currentDelivery = await this.deliveryRepository.findOne({
        where: {
          id: deliveryFinded.id,
        } as any,
        relations: {
          motoboy: true,
          establishment: true,
        },
      });

      if (
        currentDelivery?.motoboy?.id &&
        currentDelivery.motoboy.id !== motoboyFinded.id
      ) {
        throw new BadRequestException(
          'Essa entrega já foi atribuída por outro entregador.',
        );
      }

      throw new BadRequestException(
        'Essa entrega acabou de ser aceita por outro entregador. Atualize a lista.',
      );
    }

    const deliveryUpdated = await this.deliveryRepository.findOneByOrFail({
      id: deliveryFinded.id,
    });

    this.queueMenuFlowStatus(deliveryUpdated);
    return deliveryUpdated;
  }

  private ensureCityAccess(user: UserEntity, resourceCityId: string) {
    if (
      user.type !== UserType.SUPERADMIN &&
      String(user.cityId || '') !== String(resourceCityId || '')
    ) {
      throw new UnauthorizedException(
        'Você não tem permissão para acessar recursos de outra cidade.',
      );
    }
  }

  private async sendNotificationsToRelevantUsers(
    establishmentName: string,
    cityId: string,
  ) {
    console.log('=== INÍCIO NOTIFICAÇÃO DE NOVO PEDIDO (MOTOBOYS/ADMINS) ===');
    console.log('Estabelecimento:', establishmentName);
    console.log('Cidade do pedido:', cityId);

    const where: Record<string, unknown> = {
      type: { $in: [UserType.MOTOBOY, UserType.ADMIN, UserType.SUPERADMIN] },
      isActive: true,
    };

    console.log('Filtro usado para buscar usuários notificados:', where);

    const usersToNotify = await this.userRepository.find({ where });

    console.log('Usuários encontrados para notificação:', usersToNotify.length);

    const usersNotificationsIds = usersToNotify
      .filter((userToNotify: UserEntity) => {
        if (userToNotify.type === UserType.SUPERADMIN) {
          return true;
        }

        return !!cityId && userToNotify.cityId === cityId;
      })
      .map((userToNotify: UserEntity) => {
        console.log('Usuário candidato à notificação:', {
          id: userToNotify.id,
          name: userToNotify.name,
          cityId: userToNotify.cityId,
          type: userToNotify.type,
          isActive: userToNotify.isActive,
          subscriptionId: userToNotify.notification?.subscriptionId ?? null,
        });

        if (
          userToNotify.notification &&
          userToNotify.notification.subscriptionId
        ) {
          return userToNotify.notification.subscriptionId;
        }

        return null;
      })
      .filter((i) => !!i);

    console.log('Subscription IDs encontrados:', usersNotificationsIds);

    await sendNotificationsFor(
      usersNotificationsIds,
      `Nova solicitação de entrega no estabelecimento: ${establishmentName}`,
    );

    console.log('=== FIM NOTIFICAÇÃO DE NOVO PEDIDO (MOTOBOYS/ADMINS) ===');
  }

  private parseReportDateFilter(dateValue: string, endOfDay = false): Date {
    const onlyDate = /^\d{4}-\d{2}-\d{2}$/.test(dateValue);

    if (onlyDate) {
      const [year, month, day] = dateValue.split('-').map(Number);

      return new Date(
        year,
        month - 1,
        day,
        endOfDay ? 23 : 0,
        endOfDay ? 59 : 0,
        endOfDay ? 59 : 0,
        endOfDay ? 999 : 0,
      );
    }

    const parsedDate = new Date(dateValue);

    if (Number.isNaN(parsedDate.getTime())) {
      throw new BadRequestException('Data inválida no filtro de relatório.');
    }

    return parsedDate;
  }

  private buildReportDateRange(queryParams: ListDeliveriesQueryDTO) {
    if (!queryParams.createdIn && !queryParams.createdUntil) {
      return null;
    }

    const start = queryParams.createdIn
      ? this.parseReportDateFilter(queryParams.createdIn)
      : undefined;
    const end = this.parseReportDateFilter(
      queryParams.createdUntil || queryParams.createdIn,
      true,
    );

    return { start, end };
  }

  private buildDateRangeFilter(start?: Date, end?: Date) {
    const range: Record<string, Date> = {};

    if (start) range.$gte = start;
    if (end) range.$lte = end;

    return range;
  }

  private applyReportDateWhere(
    where: Record<string, any>,
    queryParams: ListDeliveriesQueryDTO,
  ) {
    const dateRange = this.buildReportDateRange(queryParams);

    if (!dateRange) {
      return;
    }

    const rangeFilter = this.buildDateRangeFilter(
      dateRange.start,
      dateRange.end,
    );

    where.createdAt = rangeFilter;
  }

  private normalizeReportDateToYmd(
    value?: Date | string | null,
  ): string | null {
    if (!value) return null;

    if (value instanceof Date) {
      return value.toISOString().slice(0, 10);
    }

    const textValue = String(value).trim();

    const isoDateMatch = textValue.match(/^\d{4}-\d{2}-\d{2}/);
    if (isoDateMatch) {
      return isoDateMatch[0];
    }

    const parsedDate = new Date(textValue);
    if (Number.isNaN(parsedDate.getTime())) {
      return null;
    }

    return parsedDate.toISOString().slice(0, 10);
  }

  private isDeliveryInsideReportDateFilter(
    delivery: DeliveryEntity,
    queryParams: ListDeliveriesQueryDTO,
  ): boolean {
    const deliveryDate = this.normalizeReportDateToYmd(delivery.createdAt);

    if (!deliveryDate) return false;

    const startDate = this.normalizeReportDateToYmd(
      queryParams.createdIn || null,
    );
    const endDate = this.normalizeReportDateToYmd(
      queryParams.createdUntil || queryParams.createdIn || null,
    );

    if (startDate && deliveryDate < startDate) {
      return false;
    }

    if (endDate && deliveryDate > endDate) {
      return false;
    }

    return true;
  }

  private buildDeliveriesWhere(
    userForRequest: UserEntity,
    queryParams: ListDeliveriesQueryDTO,
  ) {
    const selectedStatuses = queryParams.status
      ? queryParams.status.split(',')
      : [];
    const includeCanceled = selectedStatuses.includes(StatusDelivery.CANCELED);
    const where: Record<string, any> = {
      isActive: includeCanceled ? { $in: [true, false] } : true,
    };

    this.applyCityWhere(userForRequest, where, queryParams.cityId);

    if (
      userForRequest.type === UserType.ADMIN ||
      userForRequest.type === UserType.SUPERADMIN
    ) {
      if (selectedStatuses.length) where['status'] = { $in: selectedStatuses };
      if (queryParams.establishmentId)
        where['establishment.id'] = queryParams.establishmentId;
      if (queryParams.motoboyId) where['motoboy.id'] = queryParams.motoboyId;
      if (queryParams.createdBy) where['createdBy'] = queryParams.createdBy;
    }

    if (userForRequest.type === UserType.MOTOBOY) {
      if (selectedStatuses.length) {
        where['status'] = {
          $in: selectedStatuses.filter(
            (status) => status !== StatusDelivery.AWAITING_RELEASE,
          ),
        };

        // Se tiver um momento em que for necessario que o motoboy solicite todos os pedidos, ele vai conseguir ver tudo
        if (!selectedStatuses.includes(StatusDelivery.PENDING)) {
          where['motoboy.id'] = userForRequest.id;
        }
      } else {
        where['motoboy.id'] = userForRequest.id;
        where['status'] = { $ne: StatusDelivery.AWAITING_RELEASE };
      }

      // Released deliveries stay visible to administration and appear again
      // in the rider's regular history once terminal. Do not count them as active.
      where.$or = [{ifoodOperationallyReleased:{$ne:true}},{status:{$in:[StatusDelivery.FINISHED,StatusDelivery.CANCELED]}}];
      if (queryParams.establishmentId)
        where['establishment.id'] = queryParams.establishmentId;
    }

    //Lojistaadmin pode ver o mesmo que o lojista normal, unica diferença é que eles podem atribuir uma entrega ao motoboy
    if (
      userForRequest.type === UserType.SHOPKEEPER ||
      userForRequest.type === UserType.SHOPKEEPERADMIN
    ) {
      where['establishment.id'] = userForRequest.id;
      if (selectedStatuses.length) where['status'] = { $in: selectedStatuses };
      if (queryParams.motoboyId) where['motoboy.id'] = queryParams.motoboyId;
    }

    // if (queryParams.hasOwnProperty('isActive')) {
    //   where['isActive'] = queryParams.isActive ? true : false;
    // }

    this.applyReportDateWhere(where, queryParams);

    return where;
  }
}
