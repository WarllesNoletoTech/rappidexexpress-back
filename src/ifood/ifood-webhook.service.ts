import { forwardRef, Inject, Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { DeliveryService } from '../delivery/delivery.service';
import { IfoodEventService } from './ifood-event.service';
import { IfoodImportService } from './ifood-import.service';

@Injectable()
export class IfoodWebhookService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IfoodWebhookService.name);
  private running = false;
  private importing = false;
  private timer: ReturnType<typeof setInterval>;
  constructor(private readonly ifoodEventService: IfoodEventService,
    private readonly ifoodImportService: IfoodImportService,
    @Inject(forwardRef(() => DeliveryService)) private readonly deliveryService: DeliveryService) {}
  onModuleInit() {
    const tick = () => {
      void this.drain();
      // Independent of slow/failed imports; DeliveryService owns the persisted leases.
      this.kickWorkflow();
    };
    this.timer = setInterval(tick, 15000);
    tick();
  }
  private kickWorkflow() {
    void Promise.resolve(this.deliveryService.retryIfoodWorkflow?.()).catch(error => this.logger.error(`Recuperação iFood: ${error?.message || error}`));
    void Promise.resolve(this.deliveryService.reconcileDetachedIfoodDeliveries?.()).catch(error => this.logger.error(`Desvinculação iFood: ${error?.message || error}`));
  }
  onModuleDestroy() { clearInterval(this.timer); }
  async enqueueIncomingEvents(events: any[]) {
    for (const event of events || []) await this.ifoodEventService.receive(event, 'WEBHOOK_VERIFIED');
    void this.drain();
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    let ownsStatusLock = true;
    try {
      const records = await this.ifoodEventService.pendingProcessing();
      const events = records.map(r => ({...r, id: r.eventId}));
      const terminalPriority = (e: any) => e.code === 'CAN' || e.fullCode === 'CANCELLED' ? 0 : 1;
      events.sort((a,b) => terminalPriority(a)-terminalPriority(b));
      const eligible = events.filter(event => this.ifoodImportService.isEligibleImportEvent(event));
      const statusEvents = events.filter(event => !this.ifoodImportService.isEligibleImportEvent(event));
      const processEvent = async (event: typeof events[number], resolveImport = false) => {
        try {
          await this.deliveryService.updateExternalIfoodStatus(event.orderId, event);
          if (event.code === 'CAN' || ['CANCELLED','CANCELED'].includes(event.fullCode))
            await this.deliveryService.cancelDeliveryFromIfood(event.orderId, event);
          else if (event.code === 'CON' || event.fullCode === 'CONCLUDED')
            await this.deliveryService.finishDeliveryFromIfood(event.orderId, event);
          else if (['CRF', 'CARF'].includes(event.code) || event.fullCode === 'CANCELLATION_REQUEST_FAILED')
            await this.deliveryService.handleIfoodCancellationRequestFailed(event.orderId, event);
          if (resolveImport) await this.ifoodEventService.markImportResolved?.(event.orderId,event.merchantId);
          await this.ifoodEventService.completeProcessing(event.id);
        } catch (error: any) {
          await this.ifoodEventService.deferProcessing?.(event.id);
          this.logger.error(`Evento iFood pendente ${event.id}: ${error?.message || error}`);
        }
      };
      // A stalled import must not delay completion/cancellation/driver events.
      for (const event of statusEvents) await processEvent(event);
      this.kickWorkflow();
      // Release only our status lock before awaiting slow external import operations.
      this.running = false;
      ownsStatusLock = false;
      if (eligible.length && !this.importing) {
        this.importing = true;
        try {
          // Include all events for readiness decisions, including terminal ones.
          const pendingImports = await this.ifoodImportService.importFromEvents(events);
          for (const event of eligible) {
            if (pendingImports?.has(event.orderId)) await this.ifoodEventService.deferProcessing(event.id);
            else await processEvent(event, true);
          }
        } finally { this.importing = false; }
      }
      this.kickWorkflow();
    } catch (error: any) { this.logger.error(`Fila iFood: ${error?.message || error}`); }
    finally { if (ownsStatusLock) this.running = false; }
  }
}
