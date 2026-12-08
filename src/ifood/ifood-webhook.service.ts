import { forwardRef, Inject, Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { DeliveryService } from '../delivery/delivery.service';
import { IfoodEventService } from './ifood-event.service';
import { IfoodImportService } from './ifood-import.service';

@Injectable()
export class IfoodWebhookService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IfoodWebhookService.name);
  private running = false;
  private timer: ReturnType<typeof setInterval>;
  constructor(private readonly ifoodEventService: IfoodEventService,
    private readonly ifoodImportService: IfoodImportService,
    @Inject(forwardRef(() => DeliveryService)) private readonly deliveryService: DeliveryService) {}
  onModuleInit() { this.timer = setInterval(() => void this.drain(), 15000); }
  onModuleDestroy() { clearInterval(this.timer); }
  async enqueueIncomingEvents(events: any[]) {
    for (const event of events || []) await this.ifoodEventService.receive(event, 'WEBHOOK_VERIFIED');
    void this.drain();
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      const records = await this.ifoodEventService.pendingProcessing();
      const events = records.map(r => ({...r, id: r.eventId}));
      const terminalPriority = (e: any) => e.code === 'CAN' || e.fullCode === 'CANCELLED' ? 0 : 1;
      events.sort((a,b) => terminalPriority(a)-terminalPriority(b));
      await this.ifoodImportService.importFromEvents(events);
      for (const event of events) {
        try {
          await this.deliveryService.updateExternalIfoodStatus(event.orderId, event);
          if (event.code === 'CAN' || event.fullCode === 'CANCELLED')
            await this.deliveryService.cancelDeliveryFromIfood(event.orderId, event);
          else if (event.code === 'CON' || event.fullCode === 'CONCLUDED')
            await this.deliveryService.finishDeliveryFromIfood(event.orderId, event);
          else if (event.code === 'CRF' || event.fullCode === 'CANCELLATION_REQUEST_FAILED')
            await this.deliveryService.handleIfoodCancellationRequestFailed(event.orderId, event);
          await this.ifoodEventService.completeProcessing(event.id);
        } catch (error: any) {
          this.logger.error(`Evento iFood pendente ${event.id}: ${error?.message || error}`);
        }
      }
    } catch (error: any) { this.logger.error(`Fila iFood: ${error?.message || error}`); }
    finally { this.running = false; }
  }
}
