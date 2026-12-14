import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { IfoodEventEntity } from '../database/entities';

@Injectable()
export class IfoodEventService implements OnModuleInit {
  private readonly logger = new Logger(IfoodEventService.name);

  constructor(
    @InjectRepository(IfoodEventEntity)
    private readonly ifoodEventRepository: MongoRepository<IfoodEventEntity>,
  ) {}

  async onModuleInit() {
    try {
      await this.ifoodEventRepository.createCollectionIndex({ processingPending: 1, processedAt: 1 }, {name: 'IDX_IFOOD_PENDING_PROCESSING'});
      await this.ifoodEventRepository.createCollectionIndex({ eventId: 1 }, { unique: true });
      await this.ifoodEventRepository.createCollectionIndex(
        { acknowledged: 1 },
        {},
      );
      this.logger.log('Índice MongoDB garantido em ifood_event: acknowledged');
      await this.ifoodEventRepository.createCollectionIndex(
        { orderId: 1, merchantId: 1 },
        { name: 'IDX_IFOOD_EVENT_ORDER_MERCHANT' },
      );
    } catch (error: any) {
      this.logger.warn(
        `Não foi possível garantir o índice acknowledged em ifood_event: ${error?.message || error}`,
      );
    }
  }

  async findByEventId(eventId: string) {
    return this.ifoodEventRepository.findOneBy({ eventId });
  }

  async findByOrderId(orderId: string) {
    const events = await this.ifoodEventRepository.find({
      where: { orderId } as any,
    });

    return Array.isArray(events) ? events : [];
  }

  async hasDeliveryDropCodeRequested(orderId: string, merchantId?: string | null, requireVerified = false) {
    const events = await this.findByOrderId(orderId);

    return events.some(
      (event) => (!merchantId || event.merchantId === merchantId) && (!requireVerified || ['POLLING','WEBHOOK_VERIFIED'].includes(event.verifiedSource)) && (event?.fullCode === 'DELIVERY_DROP_CODE_REQUESTED' || event?.code === 'DDCR'),
    );
  }

  async findRecentEligibleImportEvents(limit = 500) {
    const events = await this.ifoodEventRepository.find({
      where: {
        importResolved: { $ne: true },
        $or: [
          { code: 'CFM' },
          { code: 'CONFIRMED' },
          { code: 'DSP' },
          { code: 'RTP' },
          { fullCode: 'CONFIRMED' },
          { fullCode: 'DISPATCHED' },
          { fullCode: 'READY_TO_PICKUP' },
        ],
      } as any,
      order: { processedAt: 'DESC' },
      take: limit,
    });

    return Array.isArray(events) ? events : [];
  }

  async receive(event: any, source: 'POLLING' | 'WEBHOOK_VERIFIED') {
    const eventId = String(event?.id || '').trim();
    if (!eventId) return;
    try {
      const identity={eventId,orderId:event.orderId??'',merchantId:event.merchantId??'',
        code:event.code??'',fullCode:event.fullCode??''};
      const inserted=await this.ifoodEventRepository.updateOne(identity, { $setOnInsert: {
        ...identity,salesChannel:event.salesChannel??'',createdAt:event.createdAt??'',
        verifiedSource:source,processedAt:new Date(),acknowledged:source==='WEBHOOK_VERIFIED',processingPending:true,
      } } as any, { upsert: true });
      // An authenticated replay may repair an event persisted by the old
      // polling implementation without source/processing flags. Verified
      // duplicates are not requeued and identity must be identical.
      if(inserted.matchedCount)await this.ifoodEventRepository.updateOne({...identity,
        verifiedSource:{$nin:['POLLING','WEBHOOK_VERIFIED']}} as any,{$set:{verifiedSource:source,
        processingPending:true,processingRetryAt:null,...(source==='WEBHOOK_VERIFIED'?{acknowledged:true}:{})}} as any);
    } catch (error: any) {
      if(error?.code!==11000)throw error;
      const existing=await this.findByEventId(eventId);
      if(!existing||existing.orderId!==(event.orderId??'')||existing.merchantId!==(event.merchantId??'')||
         existing.code!==(event.code??'')||existing.fullCode!==(event.fullCode??''))throw error;
    }
  }

  async markImportResolved(orderId: string, merchantId: string) {
    await this.ifoodEventRepository.updateMany({orderId,merchantId},{$set:{importResolved:true}} as any);
  }

  async pendingProcessing() {
    return this.ifoodEventRepository.find({ where: { processingPending: true, $or: [{ processingRetryAt: null }, { processingRetryAt: { $lte: new Date() } }] } as any,
      order: { processedAt: 'ASC' }, take: 500 });
  }

  async deferProcessing(eventId: string) {
    await this.ifoodEventRepository.updateOne({ eventId, processingPending: true }, { $set: { processingRetryAt: new Date(Date.now() + 60000) } } as any);
  }

  async completeProcessing(eventId: string) {
    await this.ifoodEventRepository.updateOne({ eventId }, { $set: { processingPending: false } } as any);
  }

  async markAsProcessed(
    event: {
      id: string;
      orderId?: string;
      merchantId?: string;
      code?: string;
      fullCode?: string;
      salesChannel?: string;
      createdAt?: string;
    },
    acknowledged = false,
    verifiedSource?: 'POLLING' | 'WEBHOOK_VERIFIED',
  ) {
    return this.ifoodEventRepository.save({
      eventId: event.id,
      orderId: event.orderId ?? '',
      merchantId: event.merchantId ?? '',
      code: event.code ?? '',
      fullCode: event.fullCode ?? '',
      salesChannel: event.salesChannel ?? '',
      verifiedSource,
      createdAt: event.createdAt ?? '',
      processedAt: new Date(),
      acknowledged,
    });
  }

  async markAsAcknowledged(eventId: string) {
    await this.ifoodEventRepository.updateOne({ eventId }, {
      $set: {
        acknowledged: true,
      },
    } as any);
  }

  async findUnacknowledgedEventIds(limit = 500) {
    const events = await this.findUnacknowledgedEvents(limit);

    return events.map((event) => event.eventId);
  }

  async findUnacknowledgedEvents(limit = 500) {
    const events = await this.ifoodEventRepository.find({
      where: {
        acknowledged: false,
      } as any,
      take: limit,
      select: {
        eventId: true,
        merchantId: true,
      } as any,
    });

    return (Array.isArray(events) ? events : [])
      .map((event) => ({
        eventId: String(event?.eventId || '').trim(),
        merchantId: String((event as any)?.merchantId || '').trim(),
      }))
      .filter((event) => Boolean(event.eventId));
  }
}
