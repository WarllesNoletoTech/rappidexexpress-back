import { Injectable, Logger } from '@nestjs/common';
import { DeliveryService } from '../delivery/delivery.service';
import { IfoodEventService } from './ifood-event.service';
import { IfoodOrderLinkService } from './ifood-order-link.service';
import { IfoodOrdersService } from './ifood-orders.service';
import { IfoodReadinessService } from './ifood-readiness.service';
import { isHomologationMerchant, isOfficialTestOrder } from './ifood-homologation-policy';
import { verifiedTerminalEvidence,terminalCode } from './ifood-terminal-policy';

@Injectable()
export class IfoodImportService {
  private readonly logger = new Logger(IfoodImportService.name);
  private readonly importingOrderIds = new Set<string>();
  private static readonly IFOOD_IMPORT_EVENT_CODES = new Set([
    'CFM',
    'CONFIRMED',
    'DSP',
    'DISPATCHED',
    'RTP',
    'READY_TO_PICKUP',
  ]);

  constructor(
    private readonly deliveryService: DeliveryService,
    private readonly ifoodOrdersService: IfoodOrdersService,
    private readonly ifoodOrderLinkService: IfoodOrderLinkService,
    private readonly ifoodReadinessService: IfoodReadinessService,
    private readonly ifoodEventService: IfoodEventService,
  ) {}

  async importFromEvents(events: any[]): Promise<Set<string>> {
    const pending = new Set<string>();
    if (!Array.isArray(events) || events.length === 0) {
      this.logger.log(
        'Importação automática: nenhum evento recebido do iFood.',
      );
      return pending;
    }

    const eligibleEvents = events.filter((event) =>
      this.isEligibleImportEvent(event),
    );

    if (eligibleEvents.length === 0) {
      this.logger.log(
        'Importação automática: nenhum evento elegível encontrado. Códigos monitorados: CFM, CONFIRMED, DSP, DISPATCHED, RTP, READY_TO_PICKUP',
      );
      return pending;
    }

    const uniqueOrders = [
      ...new Map(
        eligibleEvents
          .filter((event) => event?.orderId)
          .map((event) => [event.orderId, event]),
      ).values(),
    ];

    for (const eventReference of uniqueOrders) {
      const orderId = eventReference?.orderId;
      const merchantId = eventReference?.merchantId ?? null;
      if (isHomologationMerchant(merchantId)) continue;
      pending.add(orderId);

      if (this.importingOrderIds.has(orderId)) {
        this.logger.log(
          `iFood: importação ignorada porque o pedido já está em processamento | merchantId=${merchantId ?? 'n/a'} orderId=${orderId}`,
        );
        continue;
      }

      this.importingOrderIds.add(orderId);

      try {
        const existingLink =
          await this.ifoodOrderLinkService.findByIfoodOrderId(orderId, merchantId);

        if (existingLink) {
          const stored = await this.deliveryService.findLinkedIfoodDelivery(existingLink.deliveryId, orderId, existingLink.merchantId || merchantId);
          if (!stored || stored.id !== existingLink.deliveryId || stored.establishment?.id !== existingLink.shopkeeperId) throw new Error('Vínculo iFood órfão ou divergente; conferência necessária.');
          const order = await this.ifoodOrdersService.getOrderDetails(
            orderId,
            existingLink.merchantId || merchantId,
          );
          const locatorResult =
            this.ifoodOrdersService.resolveOrderLocator(order);
          await this.deliveryService.updateIfoodOrderLocatorIfBetter(
            existingLink.deliveryId,
            locatorResult.value,
            order?.displayId ?? existingLink.ifoodDisplayId ?? orderId,
          );
          this.logger.log(
            `iFood: pedido ignorado porque já existe vínculo | merchantId=${existingLink.merchantId || merchantId || 'n/a'} orderId=${orderId} displayId=${order?.displayId ?? existingLink.ifoodDisplayId ?? ''} localizador=${locatorResult.value || 'Não informado'} origemLocalizador=${locatorResult.source || 'não encontrado'}`,
          );
          pending.delete(orderId);
          continue;
        }

        const orderEvents = events.filter(
          (event) => event?.orderId === orderId && (!merchantId || event.merchantId === merchantId),
        );

        const readiness = await this.ifoodReadinessService.getOrderReadiness(
          orderId,
          orderEvents,
        );

        if (!readiness?.canCreateRappidexDelivery) {
          this.logger.warn(
            `iFood: pedido não importado | merchantId=${merchantId ?? 'n/a'} orderId=${orderId} code=${eventReference?.code ?? ''} fullCode=${eventReference?.fullCode ?? ''} motivo=${readiness?.reason}`,
          );
          if (readiness?.eventSummary?.hasCancelledEvent || readiness?.eventSummary?.hasConcludedEvent || readiness?.summary?.isTerminalStatus || (readiness?.summary?.orderType && readiness.summary.orderType !== 'DELIVERY') || (readiness?.summary?.deliveredBy && readiness.summary.deliveredBy !== 'MERCHANT')) pending.delete(orderId);
          continue;
        }

        const order = await this.ifoodOrdersService.getOrderDetails(
          orderId,
          merchantId,
        );
        const realMerchantId = String(order?.merchant?.id || '').trim();
        if (!realMerchantId || (merchantId && realMerchantId !== merchantId)) throw new Error('Merchant do evento diverge dos detalhes oficiais.');
        if (order?.id !== orderId || order.orderType !== 'DELIVERY' || order.delivery?.deliveredBy !== 'MERCHANT' || isOfficialTestOrder(order)) {
          pending.delete(orderId);
          continue;
        }
        const existingRealMerchantLink =
          await this.ifoodOrderLinkService.findByIfoodOrderId(
            orderId,
            realMerchantId || null,
          );

        if (existingRealMerchantLink) {
          const stored = await this.deliveryService.findLinkedIfoodDelivery(existingRealMerchantLink.deliveryId, orderId, realMerchantId);
          if (!stored || stored.establishment?.id !== existingRealMerchantLink.shopkeeperId) throw new Error('Vínculo iFood órfão ou divergente; conferência necessária.');
          const locatorResult =
            this.ifoodOrdersService.resolveOrderLocator(order);
          await this.deliveryService.updateIfoodOrderLocatorIfBetter(
            existingRealMerchantLink.deliveryId,
            locatorResult.value,
            order?.displayId ??
              existingRealMerchantLink.ifoodDisplayId ??
              orderId,
          );
          this.logger.log(
            `iFood: pedido ignorado porque já existe vínculo após consulta de detalhes | merchantId=${realMerchantId || merchantId || 'n/a'} orderId=${orderId} deliveryId=${existingRealMerchantLink.deliveryId} displayId=${order?.displayId ?? existingRealMerchantLink.ifoodDisplayId ?? ''} localizador=${locatorResult.value || 'Não informado'} origemLocalizador=${locatorResult.source || 'não encontrado'}`,
          );
          pending.delete(orderId);
          continue;
        }

        const targetShopkeeperId: string | null =
          await this.ifoodOrdersService.resolveTargetShopkeeperId(
            realMerchantId,
          );

        if (!targetShopkeeperId) {
          this.logger.error(
            `iFood: loja não encontrada para merchantId | merchantId=${order?.merchant?.id ?? merchantId ?? '(vazio)'} orderId=${orderId}`,
          );
          continue;
        }

        const deliveryDto =
          await this.ifoodOrdersService.buildCreateDeliveryDto(
            orderId,
            realMerchantId || merchantId,
          );

        deliveryDto.ifoodOrderId = orderId;
        const locatorResult =
          this.ifoodOrdersService.resolveOrderLocator(order);

        deliveryDto.ifoodDisplayId = order?.displayId ?? orderId;
        deliveryDto.orderLocator = locatorResult.value || undefined;
        deliveryDto.ifoodMerchantId = realMerchantId;
        deliveryDto.ifoodMerchantName = order?.merchant?.name ?? '';

        if (deliveryDto.establishmentId !== targetShopkeeperId) throw new Error('Vínculo de empresa alterado durante a importação.');
        const savedDelivery = await this.deliveryService.findImportedIfoodDelivery(orderId, realMerchantId);
        if (savedDelivery && savedDelivery.establishment?.id !== targetShopkeeperId) throw new Error('Pedido existente vinculado a outra empresa.');
        const createdDelivery = savedDelivery || await this.deliveryService.createDelivery(
          deliveryDto,
          {
            id: targetShopkeeperId,
            phone: '',
            user: 'ifood.integration',
            type: 'shopkeeperadmin' as any,
            permission: 'admin' as any,
            cityId: '',
          },
          { creditOrderId: orderId },
        );

        this.logger.log(
          `iFood: pedido importado e entrega criada | merchantId=${order?.merchant?.id ?? merchantId ?? 'n/a'} orderId=${orderId} displayId=${deliveryDto.ifoodDisplayId || ''} localizador=${deliveryDto.orderLocator || 'Não informado'} origemLocalizador=${locatorResult.source || 'não encontrado'} status=${deliveryDto.status} deliveryId=${createdDelivery.id} shopkeeperId=${targetShopkeeperId}`,
        );

        await this.ifoodOrderLinkService.createLink({
          ifoodOrderId: orderId,
          ifoodDisplayId: order?.displayId ?? orderId,
          merchantId: realMerchantId,
          merchantName: order?.merchant?.name ?? '',
          deliveryId: createdDelivery.id,
          shopkeeperId: targetShopkeeperId,
        });

        // Reconcile terminal events received between readiness and link creation.
        const terminalEvents = await this.ifoodEventService.findByOrderId(orderId);
        const evidence=verifiedTerminalEvidence(terminalEvents,realMerchantId,orderId);
        if(evidence.conflict)this.logger.warn('Eventos terminais conflitantes após importação: '+orderId);
        else if(evidence.event){
          if(terminalCode(evidence.event.fullCode||evidence.event.code)==='CANCELLED')await this.deliveryService.cancelDeliveryFromIfood(orderId,evidence.event);
          else await this.deliveryService.finishDeliveryFromIfood(orderId,evidence.event);
        }
        pending.delete(orderId);
        this.logger.log(
          `iFood: vínculo criado com sucesso | merchantId=${realMerchantId || merchantId || 'n/a'} orderId=${orderId} displayId=${order?.displayId ?? ''}`,
        );
      } catch (error: any) {
        this.logger.error(
          `iFood: erro na importação/persistência do pedido | merchantId=${merchantId ?? 'n/a'} orderId=${orderId} code=${eventReference?.code ?? ''} fullCode=${eventReference?.fullCode ?? ''} mongoCode=${error?.code || 'N/A'} mongoCodeName=${error?.codeName || 'N/A'} keyPattern=${JSON.stringify(error?.keyPattern || {})} keyValue=${JSON.stringify(error?.keyValue || {})} erro=${error?.message || error}`,
          error?.stack,
        );
      } finally {
        this.importingOrderIds.delete(orderId);
      }
    }
    return pending;
  }
  async retryPendingImportsForCompany(companyId: string, limit = 500) {
    const recentEvents =
      await this.ifoodEventService.findRecentEligibleImportEvents(limit);

    if (recentEvents.length === 0) {
      this.logger.log(
        `Reprocessamento pós-crédito: nenhum evento elegível encontrado para a empresa ${companyId}.`,
      );
      return;
    }

    const filteredEvents: any[] = [];

    for (const event of recentEvents) {
      if (!event?.merchantId || !event?.orderId) {
        continue;
      }

      const targetShopkeeperId =
        await this.ifoodOrdersService.resolveTargetShopkeeperId(
          event.merchantId,
        );

      if (targetShopkeeperId !== companyId) {
        continue;
      }

      filteredEvents.push({
        id: event.eventId,
        orderId: event.orderId,
        merchantId: event.merchantId,
        code: event.code,
        fullCode: event.fullCode,
        salesChannel: event.salesChannel,
        createdAt: event.createdAt,
      });
    }

    if (filteredEvents.length === 0) {
      this.logger.log(
        `Reprocessamento pós-crédito: sem eventos pendentes para a empresa ${companyId}.`,
      );
      return;
    }

    this.logger.log(
      `Reprocessamento pós-crédito: ${filteredEvents.length} evento(s) serão reavaliados para a empresa ${companyId}.`,
    );

    const pending = await this.importFromEvents(filteredEvents);
    for (const event of filteredEvents) if (!pending.has(event.orderId)) await this.ifoodEventService.markImportResolved(event.orderId,event.merchantId);
  }

  async retryPendingImportsForActiveMerchants(limit = 300) {
    const recentEvents =
      await this.ifoodEventService.findRecentEligibleImportEvents(limit);
    if (recentEvents.length === 0) {
      return;
    }

    const replayCandidates = recentEvents.map((event) => ({
      id: event.eventId,
      orderId: event.orderId,
      merchantId: event.merchantId,
      code: event.code,
      fullCode: event.fullCode,
      salesChannel: event.salesChannel,
      createdAt: event.createdAt,
    }));

    this.logger.log(
      `iFood: tentando importar pedido(s) recentes pendentes | total=${replayCandidates.length}`,
    );
    const pending = await this.importFromEvents(replayCandidates);
    for (const event of replayCandidates) if (!pending.has(event.orderId)) await this.ifoodEventService.markImportResolved(event.orderId,event.merchantId);
  }

  isEligibleImportEvent(event: any) {
    const code = String(event?.code || '').toUpperCase();
    const fullCode = String(event?.fullCode || '').toUpperCase();
    return (
      IfoodImportService.IFOOD_IMPORT_EVENT_CODES.has(code) ||
      IfoodImportService.IFOOD_IMPORT_EVENT_CODES.has(fullCode)
    );
  }
}
