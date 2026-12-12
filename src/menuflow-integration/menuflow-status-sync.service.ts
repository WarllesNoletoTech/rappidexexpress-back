import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { DeliveryEntity } from '../database/entities';

@Injectable()
export class MenuFlowStatusSyncService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(MenuFlowStatusSyncService.name);
  private retryTimer?: NodeJS.Timeout;
  private retryRunning = false;
  private syncQueue: Promise<void> = Promise.resolve();

  constructor(
    @InjectRepository(DeliveryEntity)
    private readonly deliveries: MongoRepository<DeliveryEntity>,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    this.retryTimer = setInterval(() => void this.retryPending(), 60_000);
    this.retryTimer.unref?.();
    setTimeout(() => void this.retryPending(), 7_500).unref?.();
  }

  onModuleDestroy() {
    if (this.retryTimer) clearInterval(this.retryTimer);
  }

  queueDelivery(deliveryId: string) {
    void this.enqueueSync(() => this.syncDelivery(deliveryId)).catch(
      (error) => {
        this.logger.warn(
          `Rappidex -> Menu Flow falhou deliveryId=${deliveryId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  }

  private enqueueSync(operation: () => Promise<void>): Promise<void> {
    const queued = this.syncQueue.then(operation);
    this.syncQueue = queued.catch(() => undefined);
    return queued;
  }

  private async syncDelivery(deliveryId: string) {
    const delivery = await this.deliveries.findOne({
      where: { id: deliveryId } as any,
      relations: { motoboy: true, establishment: true },
    });
    if (
      !delivery ||
      delivery.source !== 'MENU_FLOW' ||
      !delivery.menuFlowOrderId
    ) {
      return;
    }

    // Rappidex persists local wall-clock timestamps shifted by -3h; Menu Flow expects UTC.
    const updatedAt = delivery.updatedAt ? new Date(new Date(delivery.updatedAt).getTime() + 3 * 60 * 60 * 1000) : new Date();
    const eventId = `${delivery.id}:${delivery.status}:${new Date(updatedAt).getTime()}:${delivery.motoboy?.id || "unassigned"}`;

    // Acknowledge only the exact snapshot that was sent. A newer write stays queued.
    const snapshot = { id: delivery.id, source: 'MENU_FLOW', status: delivery.status, updatedAt: delivery.updatedAt, 'motoboy.id': delivery.motoboy?.id ?? null };

    try {
      await this.request('/integrations/rappidex/status', {
        method: 'POST',
        body: JSON.stringify({
          orderId: delivery.menuFlowOrderId,
          deliveryId: delivery.id,
          status: delivery.status,
          eventId,
          updatedAt: new Date(updatedAt).toISOString(),
          motoboyName: delivery.motoboy?.name || '',
          motoboyPhone: delivery.motoboy?.phone || '',
        }),
      });

      await this.deliveries.updateOne(
        snapshot as any,
        {
          $set: {
            menuFlowSyncPending: false,
            menuFlowLastSyncAt: new Date(),
            menuFlowLastSyncedStatus: delivery.status,
            menuFlowSyncError: '',
          },
        } as any,
      );

      this.logger.log(
        `Rappidex -> Menu Flow deliveryId=${delivery.id} orderId=${delivery.menuFlowOrderId} status=${delivery.status}`,
      );
    } catch (error) {
      await this.deliveries.updateOne(
        snapshot as any,
        {
          $set: {
            menuFlowSyncPending: true,
            menuFlowSyncError: (error instanceof Error
              ? error.message
              : String(error)
            ).slice(0, 1000),
          },
        } as any,
      );
      throw error;
    }
  }

  private async retryPending() {
    if (this.retryRunning) {
      this.logger.warn('Fila Menu Flow: ciclo anterior ainda em execução.');
      return;
    }
    this.retryRunning = true;
    try {
      const pending = await this.deliveries.find({
        where: {
          source: 'MENU_FLOW',
          menuFlowSyncPending: true,
        } as any,
        take: 25,
      });
      // Sequencial por intenção: com pool de 5, o retry nunca deve tomar todas
      // as conexões das requisições HTTP.
      for (const delivery of pending) {
        try {
          await this.enqueueSync(() => this.syncDelivery(delivery.id));
        } catch (error) {
          this.logger.warn(
            `Fila Menu Flow deliveryId=${delivery.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } catch (error) {
      this.logger.warn(
        `Fila de status Menu Flow: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.retryRunning = false;
    }
  }

  async acceptedInMenuFlow(restaurantId: string, merchantId: string, orderId: string) {
    try {
      const text = await this.request('/integrations/rappidex/ifood/origin', {
        method: 'POST', body: JSON.stringify({ restaurantId, merchantId, orderId }),
      }, 2500);
      return JSON.parse(text)?.accepted === true;
    } catch {
      // A store using the iFood Gestor must retain its configured defaults.
      this.logger.warn('Origem do pedido iFood indisponível. Mantida a configuração da loja.');
      return false;
    }
  }

  private async request(path: string, init: RequestInit, timeoutMs = 10_000) {
    const base = String(this.config.get<string>('MENUFLOW_API_URL') || '')
      .trim()
      .replace(/\/+$/, '')
      .replace(/\/api$/i, '');
    const secret = String(
      this.config.get<string>('MENUFLOW_INTEGRATION_SECRET') || '',
    ).trim();
    if (!base || !secret) {
      throw new Error(
        'MENUFLOW_API_URL e MENUFLOW_INTEGRATION_SECRET precisam estar configurados no backend da Rappidex.',
      );
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${base}${path}`, {
        ...init,
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${secret}`,
          ...(init.headers || {}),
        },
      });
      const text = await response.text();
      if (!response.ok) {
        let detail: any = text;
        try {
          detail = text ? JSON.parse(text) : null;
        } catch {
          // mantém o corpo textual
        }
        throw new Error(
          `Menu Flow respondeu ${response.status}: ${detail?.message || detail?.error || text || 'erro sem corpo'}`,
        );
      }
      return text;
    } finally {
      clearTimeout(timeout);
    }
  }
}
