import { randomUUID } from 'crypto';
import { DeliveryService } from '../delivery/delivery.service';
import { StatusDelivery, UserType } from '../shared/constants/enums.constants';
import { MenuFlowIntegrationService } from './menuflow-integration.service';
import { MenuFlowStatusSyncService } from './menuflow-status-sync.service';

describe('Menu Flow and iFood Logistics', () => {
  function setup() {
    const data = { restaurantId: 'a'.repeat(24), orderId: randomUUID(), merchantId: randomUUID(), action: 'READY' as const };
    const company = { id: randomUUID(), cityId: 'city', type: UserType.SHOPKEEPER, menuFlowCompanyId: data.restaurantId,
      menuFlowEnabled: true, isActive: true, useIfoodIntegration: true };
    const row: any = { id: randomUUID(), establishment: {...company}, isActive: true, ifoodOrderId: data.orderId,
      ifoodMerchantId: data.merchantId, status: StatusDelivery.AWAITING_RELEASE };
    const link = { shopkeeperId: company.id, deliveryId: row.id };
    const events: any[] = [];
    const repo = {
      findOne: jest.fn(async (query:any) => query?.where?.['establishment.id'] && query.where['establishment.id'] !== row.establishment.id ? null : ({ ...row })),
      updateOne: jest.fn(async (query, update) => {
        if (query.status !== row.status) return { matchedCount: 0 };
        Object.assign(row, update.$set);
        return { matchedCount: 1, modifiedCount: 1 };
      }),
      save: jest.fn(async value => value),
    };
    const delivery = Object.assign(Object.create(DeliveryService.prototype), {
      logger: { log: jest.fn() },
      deliveryRepository: repo, userRepository: {findOneBy: async () => company}, findOneUserById: async () => company, findCityEntityById: async () => null,
      ifoodOrdersService: { resolveTargetShopkeeperId: async id => id === data.merchantId ? company.id : null },
      ifoodOrderLinkService: { findByIfoodOrderId: async id => id === data.orderId ? link : null },
      ifoodEventService: { findByOrderId: async () => events },
      ordersGateway: { emitDeliveryUpdated: jest.fn(), emitDeliveryCreated: jest.fn(), emitDeliveryDeleted: jest.fn() },
      menuFlowStatusSync: { acceptedInMenuFlow: jest.fn() },
      ifoodCreditsService: { consumeCreditForOrder: jest.fn() }, notifyNewDeliveryInBackground: jest.fn(),
    });
    const service = new MenuFlowIntegrationService({
      findOneBy: async ({ menuFlowCompanyId }) => menuFlowCompanyId === data.restaurantId ? company : null,
    } as any, repo as any, delivery, {} as any);
    return { data, company, row, link, events, repo, service, delivery };
  }

  it.each([true, false])('keeps Gestor defaults and holds only PDV acceptance (%s)', async accepted => {
    const { delivery, row, data, company, repo } = setup();
    delivery.menuFlowStatusSync.acceptedInMenuFlow.mockResolvedValue(accepted);
    await delivery.createDelivery({ ...row, status: StatusDelivery.PENDING }, company, { creditOrderId: data.orderId });
    expect(delivery.menuFlowStatusSync.acceptedInMenuFlow).toHaveBeenCalledWith(data.restaurantId, data.merchantId, data.orderId);
    expect(repo.save.mock.calls[0][0].status).toBe(accepted ? StatusDelivery.AWAITING_RELEASE : StatusDelivery.PENDING);
    expect(delivery.ifoodCreditsService.consumeCreditForOrder).toHaveBeenCalledTimes(1);
  });

  it('keeps status queries read-only and releases once even on concurrent retries', async () => {
    const { service, row, data, repo, delivery, company } = setup();
    const status = { ...data, action: 'STATUS' as const };
    expect(await service.syncIfood(status)).toMatchObject({ found: true, status: 'AGUARDANDO_LIBERACAO' });
    expect(repo.updateOne).not.toHaveBeenCalled();
    await Promise.all([service.syncIfood(data), service.syncIfood(data)]);
    expect(row.status).toBe('PENDENTE');
    expect(repo.updateOne.mock.calls[0][0]).toMatchObject({
      id: row.id, ifoodOrderId: data.orderId, ifoodMerchantId: data.merchantId, 'establishment.id': company.id,
      isActive: true, status: 'AGUARDANDO_LIBERACAO', motoboy: null, source: { $ne: 'MENU_FLOW' }, menuFlowOrderId: null,
    });
    expect(delivery.ordersGateway.emitDeliveryUpdated).toHaveBeenCalledTimes(1);
    for (const stage of ['ACAMINHO', 'COLETADO', 'FINALIZADO', 'CANCELADO']) {
      row.status = stage;
      expect(await service.syncIfood(data)).toEqual({ found: true, status: stage, orderId: data.orderId,
        merchantId: data.merchantId, deliveryId: row.id });
    }
    expect(repo.save).not.toHaveBeenCalled();
    expect(delivery.ifoodCreditsService.consumeCreditForOrder).not.toHaveBeenCalled();
  });

  it('rejects a foreign or disabled binding, a different delivery and a missing Logistics link', async () => {
    const { service, data, company, link, repo } = setup();
    for (const key of ['merchantId', 'restaurantId', 'orderId', 'deliveryId']) {
      expect(await service.syncIfood({ ...data, [key]: randomUUID() })).toMatchObject({ found: false });
    }
    link.shopkeeperId = randomUUID();
    expect(await service.syncIfood(data)).toMatchObject({ found: false });
    company.menuFlowEnabled = false;
    // A known native Logistics delivery remains visible to the old PDV but cannot be released by it.
    expect(await service.syncIfood(data)).toMatchObject({ found: false });
    link.shopkeeperId = company.id;
    expect(await service.syncIfood(data)).toMatchObject({found:true,status:StatusDelivery.AWAITING_RELEASE});
    expect(repo.updateOne).not.toHaveBeenCalled();
  });

  it('archives an unassigned order when the iFood integration is explicitly disabled, then returns a durable detach receipt', async () => {
    const {service,data,company,row,repo,delivery}=setup();
    row.status=StatusDelivery.PENDING;
    company.useIfoodIntegration=false;
    expect(await service.syncIfood(data)).toMatchObject({found:true,status:'DESVINCULADO',deliveryId:row.id});
    expect(row).toMatchObject({status:StatusDelivery.CANCELED,isActive:false,ifoodLogisticsDetached:true});
    expect(repo.updateOne.mock.calls[0][0]).toMatchObject({motoboy:null,ifoodOrderId:data.orderId,ifoodMerchantId:data.merchantId,isActive:true});
    expect(delivery.ordersGateway.emitDeliveryDeleted).toHaveBeenCalledWith(row.id,row.establishment.cityId);
    expect(delivery.ifoodCreditsService.consumeCreditForOrder).not.toHaveBeenCalled();
    expect(await service.syncIfood(data)).toMatchObject({status:'DESVINCULADO'});
    expect(repo.updateOne).toHaveBeenCalledTimes(1);
  });

  it('preserves an assigned or progressed order after disabling the integration', async () => {
    for (const patch of [{motoboy:{id:'m'}},{collectedAt:new Date()},{ifoodCancellationPending:true},{ifoodStatus:'DISPATCHED'}]) {
      const {service,data,company,row,repo}=setup();
      company.useIfoodIntegration=false;
      Object.assign(row,patch);
      expect(await service.syncIfood(data)).toMatchObject({found:true,status:StatusDelivery.AWAITING_RELEASE});
      expect(repo.updateOne).not.toHaveBeenCalled();
    }
  });

  it('never reopens or reassigns an order with local or verified iFood progress', async () => {
    for (const patch of [{ isActive: false }, { motoboy: { id: 'm' } }, { ifoodCancellationPending: true },
      { ifoodStatus: 'DISPATCHED' }, { ifoodStatus: 'CANCELLED' }, { ifoodFinalizationPending: true }, {}]) {
      const { service, data, row, repo, events } = setup();
      Object.assign(row, patch);
      if (!Object.keys(patch).length) events.push({ merchantId: data.merchantId, verifiedSource: 'POLLING', code: 'ADR' });
      await service.syncIfood(data);
      expect(repo.updateOne).not.toHaveBeenCalled();
    }
  });

  it('trusts only explicit confirmation from the authenticated Menu Flow backend', async () => {
    const sync = new MenuFlowStatusSyncService({} as any, { get: k => k.endsWith('URL') ? 'https://test.invalid/api/' : 'test' } as any);
    const fetch = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ accepted: true }))
      .mockResolvedValueOnce(Response.json({ accepted: 'false' }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    try {
      for (const accepted of [true, false, false]) expect(await sync.acceptedInMenuFlow('r', 'm', 'o')).toBe(accepted);
      expect(fetch).toHaveBeenCalledWith('https://test.invalid/integrations/rappidex/ifood/origin',
        expect.objectContaining({ redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer test' }) }));
    } finally { fetch.mockRestore(); }
  });
});
