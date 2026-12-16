import { ConflictException, ForbiddenException } from '@nestjs/common';
import { auditDelivery } from '../ifood/ifood-audit';
import { StatusDelivery as S, UserType } from '../shared/constants/enums.constants';
import { DeliveryService } from './delivery.service';
import { DeliveryResult, UpdateDeliveryDto } from './dto';
import { localNextAfterConclusion } from './ifood-local-trip';

const conclusion = {
  code: 'CON', fullCode: 'CONCLUDED', orderId: 'order', merchantId: 'merchant',
  verifiedSource: 'WEBHOOK_VERIFIED', createdAt: '2026-01-02T21:07:00Z',
};
const confirm = { status: S.FINISHED, ifoodLocalConfirmation: 'ENTREGUE_AO_CLIENTE' };
const observation = { destinationObservation: 'Sem observação.', destinationObservationConfirmed: true };

function scenario(start: S = S.COLLECTED) {
  const assigned = new Date('2026-01-02T18:00:00Z');
  const actor: any = { id: 'driver', cityId: 'city', type: UserType.MOTOBOY, isActive: true };
  const row: any = {
    id: 'trip', isActive: true, motoboy: { id: actor.id }, establishment: { id: 'store', cityId: actor.cityId },
    status: start, onCoursedAt: assigned, updatedAt: assigned, createdAt: assigned,
    arrivedAtStoreAt: start === S.ONCOURSE ? null : new Date(+assigned + 60000),
    collectedAt: [S.ONCOURSE, S.ARRIVED_AT_STORE].includes(start) ? null : new Date(+assigned + 120000),
    motoboyDeliveryFee: 6, establishmentDeliveryCharge: 8,
    ifoodOrderId: 'order', ifoodMerchantId: 'merchant', ifoodStatus: 'DISPATCHED', ifoodWorkflowV2: true,
  };
  const link = { deliveryId: 'trip', shopkeeperId: 'store', merchantId: 'merchant', ifoodOrderId: 'order' };
  const links = { findByIfoodOrderId: jest.fn(async () => link), findByDeliveryId: jest.fn(async () => link) };
  const events = {
    findByOrderId: jest.fn().mockResolvedValue([conclusion]),
    hasDeliveryDropCodeRequested: jest.fn().mockResolvedValue(true),
  };
  const read = async () => ({ ...row });
  const repository = {
    findOne: read, findOneOrFail: read, findOneByOrFail: read,
    updateOne: jest.fn(async (filter, update) => {
      if (filter.status && filter.status !== row.status) return { matchedCount: 0 };
      Object.assign(row, update.$set);
      return { matchedCount: 1 };
    }),
  };
  const gateway = { emitDeliveryUpdated: jest.fn() };
  const orders = { verifyDeliveryCode: jest.fn().mockResolvedValue({ httpStatus: 200, status: 'VERIFIED' }) };
  const service = new DeliveryService(
    { findOneBy: async () => actor } as any, repository as any, null, null,
    gateway as any, null, orders as any, links as any, null, events as any,
  );
  jest.spyOn(service as any, 'retryIfoodWorkflow').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'simpleIfoodWorkflow').mockReturnValue(true);
  const conclude = () => service.finishDeliveryFromIfood('order', conclusion);
  const put = (data: UpdateDeliveryDto) => service.updateDelivery('trip', data, actor);
  return { row, actor, repository, gateway, orders, events, links, conclude, put, service };
}

describe('Entrega iFood interrompida antes da chegada ao destino', () => {
  it.each([S.ONCOURSE, S.ARRIVED_AT_STORE, S.COLLECTED])('continua após CON em %s sem simular validação', async start => {
    const { row, conclude, put, gateway, orders, events, repository } = scenario(start);
    await conclude();
    expect(row.status).toBe(start);
    const steps = [S.ONCOURSE, S.ARRIVED_AT_STORE, S.COLLECTED, S.ARRIVED_AT_DESTINATION];
    for (const status of steps.slice(steps.indexOf(start) + 1)) {
      expect(DeliveryResult.fromEntity(row).ifoodLocalNextStatus).toBe(status);
      expect((await put({ status })).status).toBe(status);
    }
    expect(row.arrivedAtDestinationAt).toBeInstanceOf(Date);
    await conclude();
    expect(row.status).toBe(S.ARRIVED_AT_DESTINATION);
    expect(row.finishedAt).toBeUndefined();
    await expect(put(confirm)).rejects.toThrow(/observação/);
    expect((await put(observation)).ifoodLocalNextStatus).toBe(S.FINISHED);
    await expect(put({ status: S.FINISHED })).rejects.toThrow(/entrega ao cliente/);
    await expect(put({ ...confirm, deliveryCode: '1234' })).rejects.toThrow();
    const [a, b] = await Promise.allSettled([put(confirm), put(confirm)]);
    expect([a, b].filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(row).toMatchObject({
      status: S.FINISHED, ifoodStatus: 'CONCLUDED', ifoodLocalConfirmedBy: 'driver',
      ifoodLocalConfirmedAt: expect.any(Date), finishedAt: expect.any(Date),
      motoboyDeliveryFee: 6, establishmentDeliveryCharge: 8,
    });
    expect(auditDelivery(row, [], [], new Set(), new Set()).localConfirmation).toBe(true);
    expect(row.ifoodCodeVerifiedAt).toBeUndefined();
    expect(row.ifoodCodeVerificationState).toBeUndefined();
    expect(events.hasDeliveryDropCodeRequested).not.toHaveBeenCalled();
    expect(orders.verifyDeliveryCode).not.toHaveBeenCalled();
    expect(gateway.emitDeliveryUpdated).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: S.FINISHED, ifoodLocalNextStatus: null }), 'city',
    );
    expect(repository.updateOne).toHaveBeenLastCalledWith(expect.objectContaining({
      status: S.ARRIVED_AT_DESTINATION, 'motoboy.id': 'driver', ifoodLocalConfirmedAt: null,
      ifoodCancellationPending: { $ne: true }, ifoodStatus: 'CONCLUDED', motoboyDeliveryFee: 6,
    }), expect.anything());
    await expect(put(confirm)).rejects.toThrow(/encerrada/);
  });

  it('mantém a validação oficial do pedido aberto com DDCR', async () => {
    const { row, put, events, orders } = scenario();
    events.findByOrderId.mockResolvedValue([]);
    await expect(put(confirm)).rejects.toThrow(/confirmação local/);
    const arrival = await put({ status: S.ARRIVED_AT_DESTINATION });
    expect(arrival).toMatchObject({ status: S.AWAITING_CODE, ifoodLocalNextStatus: null, isIfoodOrder: true });
    await put(observation);
    await expect(put({ status: S.FINISHED, deliveryCode: '1234' })).resolves.toMatchObject({ status: S.FINISHED });
    expect(orders.verifyDeliveryCode).toHaveBeenCalledTimes(1);
    expect(orders.verifyDeliveryCode).toHaveBeenCalledWith('order', '1234', 'merchant');
    expect(row.ifoodCodeVerificationState).toBe('VERIFIED');
    expect(row.ifoodLocalConfirmedAt).toBeUndefined();
  });

  it('mantém o tratamento normal de CON após a chegada', async () => {
    const { row, conclude } = scenario(S.AWAITING_CODE);
    row.arrivedAtDestinationAt = new Date();
    await conclude();
    expect(row.status).toBe(S.FINISHED);
    expect(row.ifoodEarlyConclusionAt).toBeUndefined();
  });

  it('não habilita uma conclusão sem prova nem uma entrega sem vínculo', async () => {
    const { row, events, service, links, conclude, put } = scenario();
    row.ifoodStatus = 'CONCLUDED';
    events.findByOrderId.mockResolvedValue([]);
    await service.finishDeliveryFromIfood('order', { ...conclusion, verifiedSource: 'UNVERIFIED' });
    expect(localNextAfterConclusion(row)).toBeNull();
    links.findByIfoodOrderId.mockResolvedValue(null);
    await conclude();
    expect(localNextAfterConclusion(row)).toBeNull();
    await expect(put({ status: S.ARRIVED_AT_DESTINATION })).rejects.toThrow();
  });

  it('nega avanço por terceiros, perfis administrativos, bloqueados e outra cidade', async () => {
    const { actor, row, conclude, put } = scenario();
    await conclude();
    const original = { ...actor };
    for (const patch of [{ id: 'other' }, { type: UserType.SUPERADMIN }, { blocked: true }, { isActive: false }]) {
      Object.assign(actor, original, patch);
      await expect(put({ status: S.ARRIVED_AT_DESTINATION })).rejects.toThrow(ForbiddenException);
    }
    actor.cityId = 'other';
    await expect(put({ status: S.ARRIVED_AT_DESTINATION })).rejects.toThrow(/outra cidade/);
    expect(row.status).toBe(S.COLLECTED);
  });

  it('bloqueia salto de etapas, transferência, cancelamento conflitante e vínculo divergente', async () => {
    const { row, events, conclude, links, put } = scenario(S.ONCOURSE);
    await conclude();
    await expect(put({ status: S.COLLECTED })).rejects.toThrow();
    await expect(put({ status: S.ARRIVED_AT_STORE, motoboyId: 'other' })).rejects.toThrow();
    await expect(put(observation)).rejects.toThrow();
    const cancel = { ...conclusion, fullCode: 'CANCELLED', code: 'CAN' };
    for (const list of [[conclusion, cancel], [cancel]]) {
      events.findByOrderId.mockResolvedValue(list);
      await expect(put({ status: S.ARRIVED_AT_STORE })).rejects.toThrow(ConflictException);
    }
    events.findByOrderId.mockResolvedValue([conclusion]);
    links.findByDeliveryId.mockResolvedValue({ ...await links.findByDeliveryId(), merchantId: 'other' });
    await expect(put({ status: S.ARRIVED_AT_STORE })).rejects.toThrow(ConflictException);
    expect(row.status).toBe(S.ONCOURSE);
  });

  it('não autoriza corrida irregular ou sem repasse válido', async () => {
    const { row, put, conclude } = scenario();
    await conclude();
    for (const patch of [
      { ifoodStatus: 'CANCELLED' }, { ifoodCancellationPending: true }, { ifoodFinalizationPending: true },
      { ifoodCancellationRefundPending: true }, { ifoodLogisticsDetached: true }, { isActive: false },
      { ifoodClosedWithoutDelivery: true }, { menuFlowOrderId: 'other' }, { source: 'MENU_FLOW' },
      { motoboy: null }, { arrivedAtStoreAt: null }, { onCoursedAt: null }, { collectedAt: null },
    ]) expect(localNextAfterConclusion({ ...row, ...patch })).toBeNull();
    await put({ status: S.ARRIVED_AT_DESTINATION });
    await put(observation);
    row.motoboyDeliveryFee = 9;
    await expect(put(confirm)).rejects.toThrow(/repasse/);
    expect(row.finishedAt).toBeUndefined();
  });
});
