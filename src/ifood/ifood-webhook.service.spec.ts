jest.mock('../delivery/delivery.service', () => ({ DeliveryService: class DeliveryServiceMock {} }));
import { IfoodWebhookService } from './ifood-webhook.service';
describe('IfoodWebhookService', () => {
  it('persiste antes de retornar do webhook', async () => {
    const events = {receive: jest.fn().mockResolvedValue(undefined), pendingProcessing: jest.fn().mockResolvedValue([])};
    const service = new IfoodWebhookService(events as any, {importFromEvents: jest.fn()} as any, {} as any);
    await service.enqueueIncomingEvents([{id:'evt',orderId:'ord'}]);
    expect(events.receive).toHaveBeenCalledWith({id:'evt',orderId:'ord'},'WEBHOOK_VERIFIED');
  });
  it('mantém cancelamento pendente se o processamento falhar', async () => {
    const events = {pendingProcessing: jest.fn().mockResolvedValue([{eventId:'evt',orderId:'ord',code:'CAN'}]),completeProcessing:jest.fn()};
    const delivery = {updateExternalIfoodStatus: jest.fn(),cancelDeliveryFromIfood:jest.fn().mockRejectedValueOnce(new Error('falha')).mockResolvedValueOnce(undefined)};
    const service = new IfoodWebhookService(events as any,{isEligibleImportEvent: () => false, importFromEvents:jest.fn()} as any,delivery as any);
    await service.drain(); expect(events.completeProcessing).not.toHaveBeenCalled();
    await service.drain(); expect(events.completeProcessing).toHaveBeenCalledWith('evt');
  });
});
