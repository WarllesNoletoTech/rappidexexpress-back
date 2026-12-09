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
      const pendingImports = await this.ifoodImportService.importFromEvents(events);
      for (const event of events) {
        try {
          if (pendingImports?.has(event.orderId) && this.ifoodImportService.isEligibleImportEvent(event)) {
            await this.ifoodEventService.deferProcessing(event.id);
            continue;
          }
          await this.deliveryService.updateExternalIfoodStatus(event.orderId, event);
          if (event.code === 'CAN' || event.fullCode === 'CANCELLED')
            await this.deliveryService.cancelDeliveryFromIfood(event.orderId, event);
          else if (event.code === 'CON' || event.fullCode === 'CONCLUDED')
            await this.deliveryService.finishDeliveryFromIfood(event.orderId, event);
          else if (['CRF', 'CARF'].includes(event.code) || event.fullCode === 'CANCELLATION_REQUEST_FAILED')
            await this.deliveryService.handleIfoodCancellationRequestFailed(event.orderId, event);
          await this.ifoodEventService.completeProcessing(event.id);
          if (this.ifoodImportService.isEligibleImportEvent?.(event) && !pendingImports?.has(event.orderId)) await this.ifoodEventService.markImportResolved?.(event.orderId,event.merchantId);
        } catch (error: any) {
          await this.ifoodEventService.deferProcessing?.(event.id);
          this.logger.error(`Evento iFood pendente ${event.id}: ${error?.message || error}`);
        }
      }
      // Event ingestion must not wait for remote movement/status requests.
      void this.deliveryService.retryIfoodWorkflow?.();
    } catch (error: any) { this.logger.error(`Fila iFood: ${error?.message || error}`); }
    finally { this.running = false; }
  }
}
