import { Test, TestingModule } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import { ConfigsDto } from './dto/configs.dto';
import { ObjectId } from 'mongodb';
import { getRepositoryToken } from '@nestjs/typeorm';
import { MenuFlowRouteService } from '../menuflow-integration/menuflow-route.service';
import { DeliveryService } from './delivery.service';
import { IFOOD_PERFORMANCE_INDEXES } from './ifood-performance-indexes';
import {
  CityEntity,
  DeliveryEntity,
  LogEntity,
  UserEntity,
} from '../database/entities';
import { OrdersGateway } from '../gateway/orders.gateway';
import { RegionsService } from '../regions/regions.service';
import { IfoodOrdersService } from '../ifood/ifood-orders.service';
import { IfoodOrderLinkService } from '../ifood/ifood-order-link.service';
import { IfoodCreditsService } from '../ifood/ifood-credits.service';
import { IfoodEventService } from '../ifood/ifood-event.service';
import {
  Permissions,
  StatusDelivery,
  UserType,
} from '../shared/constants/enums.constants';

describe('DeliveryService', () => {
  let service: DeliveryService;
  let ifoodOrdersService: any;
  let ifoodOrderLinkService: any;
  let ifoodEventService: any;
  let userRepository: any;
  let deliveryRepository: any;
  let cityRepository: any;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeliveryService,
        { provide: MenuFlowRouteService, useValue: {claim: jest.fn().mockResolvedValue({owner:'RAPPIDEX'})} },
        { provide: RegionsService, useValue: {calculate: jest.fn().mockReturnValue({feeResolutionStatus:'FIXED',establishmentDeliveryCharge:10,platformServiceFee:0})} },
        {
          provide: getRepositoryToken(UserEntity),
          useValue: {
            findOne: jest.fn(),
            findOneBy: jest.fn(),
            findOneOrFail: jest.fn(),
            findOneByOrFail: jest.fn(),
            find: jest.fn(),
            save: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(DeliveryEntity),
          useValue: {
            findOne: jest.fn(),
            findOneBy: jest.fn(),
            findOneOrFail: jest.fn(),
            findOneByOrFail: jest.fn(),
            find: jest.fn(),
            save: jest.fn(),
            deleteOne: jest.fn(),
            createCollectionIndex: jest.fn().mockResolvedValue('ok'),
            updateOne: jest.fn(),
            count: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(LogEntity),
          useValue: {
            find: jest.fn(),
            save: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(CityEntity),
          useValue: {
            findOne: jest.fn(),
            updateOne: jest.fn(),
          },
        },
        {
          provide: OrdersGateway,
          useValue: {
            emit: jest.fn(),
            emitDeliveryCreated: jest.fn(),
            emitDeliveryUpdated: jest.fn(),
            emitDeliveryDeleted: jest.fn(),
          },
        },
        {
          provide: IfoodOrdersService,
          useValue: {
            assignDriver: jest.fn(),
            notifyGoingToOrigin: jest.fn(),
            notifyArrivedAtOrigin: jest.fn(),
            dispatchLogisticsOrder: jest.fn(),
            dispatchOrder: jest.fn(),
            notifyArrivedAtDestination: jest.fn(),
            verifyDeliveryCode: jest.fn().mockResolvedValue({ success: true }),
            requestCancellation: jest.fn(),
            getOrderDetails: jest
              .fn()
              .mockResolvedValue({ orderStatus: 'CON' }),
            getOrderState: jest.fn().mockResolvedValue({ status: 'CONCLUDED' }),
          },
        },
        {
          provide: IfoodOrderLinkService,
          useValue: {
            findByIfoodOrderId: jest.fn(),
            findByDeliveryId: jest.fn(),
            findByDeliveryIds: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: IfoodCreditsService,
          useValue: {
            consumeCredit: jest.fn(),
            rollbackCreditUsage: jest.fn(),
          },
        },
        {
          provide: IfoodEventService,
          useValue: {
            hasDeliveryDropCodeRequested: jest.fn().mockResolvedValue(true),
            findByOrderId: jest.fn().mockResolvedValue([]),
          },
        },
      ],
    }).compile();

    service = module.get<DeliveryService>(DeliveryService);
    ifoodOrdersService = module.get(IfoodOrdersService);
    ifoodOrderLinkService = module.get(IfoodOrderLinkService);
    ifoodEventService = module.get(IfoodEventService);
    userRepository = module.get(getRepositoryToken(UserEntity));
    deliveryRepository = module.get(getRepositoryToken(DeliveryEntity));
    cityRepository = module.get(getRepositoryToken(CityEntity));
  });

  describe('índices MongoDB para consultas iFood', () => {
    it('mantém os índices legados e cria os quatro índices de desempenho sem bloquear o startup', async () => {
      let resolveBuild: (name: string) => void;
      const firstBuild = new Promise<string>(resolve => { resolveBuild = resolve; });
      const firstName = IFOOD_PERFORMANCE_INDEXES[0].options.name;
      deliveryRepository.createCollectionIndex.mockImplementation((keys, options) =>
        options.name === firstName ? firstBuild : Promise.resolve('ok'),
      );

      await service.onModuleInit();
      expect(deliveryRepository.createCollectionIndex).toHaveBeenCalledWith(
        { ifoodOrderId: 1, ifoodMerchantId: 1 },
        expect.objectContaining({ name: 'IDX_DELIVERIES_IFOOD_ORDER_MERCHANT_UNIQUE', unique: true }),
      );
      expect(deliveryRepository.createCollectionIndex).toHaveBeenCalledWith(
        IFOOD_PERFORMANCE_INDEXES[0].keys, IFOOD_PERFORMANCE_INDEXES[0].options,
      );
      expect(deliveryRepository.createCollectionIndex).not.toHaveBeenCalledWith(
        IFOOD_PERFORMANCE_INDEXES[1].keys, IFOOD_PERFORMANCE_INDEXES[1].options,
      );

      resolveBuild('ok');
      await new Promise<void>(resolve => setImmediate(resolve));
      for (const index of IFOOD_PERFORMANCE_INDEXES) {
        expect(deliveryRepository.createCollectionIndex).toHaveBeenCalledWith(index.keys, index.options);
        expect(index.options.unique).not.toBe(true);
      }
    });

    it('continua garantindo os demais índices mesmo se um novo índice falhar', async () => {
      const firstName = IFOOD_PERFORMANCE_INDEXES[0].options.name;
      deliveryRepository.createCollectionIndex.mockImplementation((keys, options) =>
        options.name === firstName ? Promise.reject(new Error('index build failed')) : Promise.resolve('ok'),
      );
      await service.onModuleInit();
      await new Promise<void>(resolve => setImmediate(resolve));

      const last = IFOOD_PERFORMANCE_INDEXES[IFOOD_PERFORMANCE_INDEXES.length - 1];
      expect(deliveryRepository.createCollectionIndex).toHaveBeenCalledWith(last.keys, last.options);
    });
  });

  describe('configurações de entregas independentes por cidade', () => {
    const cityA = new ObjectId().toHexString();
    const cityB = new ObjectId().toHexString();
    const adminA = { id: 'admin-A', type: UserType.ADMIN, cityId: cityA };
    const adminB = { id: 'admin-B', type: UserType.ADMIN, cityId: cityB };
    const superAdmin = { id: 'super', type: UserType.SUPERADMIN, cityId: cityB };

    let cities: Map<string, any>;
    beforeEach(() => {
      cities = new Map([
        [cityA, { name: 'Cidade A', maxConcurrentDeliveries: 3 }],
        [cityB, { name: 'Cidade B' }],
      ]);
      userRepository.findOneBy.mockImplementation(({ id }) =>
        Promise.resolve(({ 'admin-A': adminA, 'admin-B': adminB, super: superAdmin } as any)[id] ?? null),
      );
      cityRepository.findOne.mockImplementation(({ where }) =>
        Promise.resolve(cities.get(String(where._id)) ?? null),
      );
      cityRepository.updateOne.mockImplementation(({ _id }, { $set }) => {
        const id = String(_id);
        if (!cities.has(id)) return Promise.resolve({ matchedCount: 0 });
        cities.set(id, { ...cities.get(id), ...$set });
        return Promise.resolve({ matchedCount: 1 });
      });
    });

    it('consulta os limites de cada cidade e usa 2 como padrão legado', async () => {
      expect((await service.findConfigs(adminA as any)).amount).toBe(3);
      expect((await service.findConfigs(adminB as any)).amount).toBe(2);
    });

    it('alterar Cidade A não muda Cidade B', async () => {
      await service.changeConfigs({ amountDeliverys: '5' } as any, adminA as any);
      expect((await service.findConfigs(adminA as any)).amount).toBe(5);
      expect((await service.findConfigs(adminB as any)).amount).toBe(2);
    });

    it('usa a cidade atual persistida, não o cityId antigo do JWT', async () => {
      const staleTokenUser = { ...superAdmin, cityId: cityA };
      await service.changeConfigs({ amountDeliverys: '4' } as any, staleTokenUser as any);
      expect(cities.get(cityB).maxConcurrentDeliveries).toBe(4);
      expect(cities.get(cityA).maxConcurrentDeliveries).toBe(3);
    });

    it('não aceita valores zero, negativos, fracionários ou maiores que 50', async () => {
      for (const bad of ['0', '-1', '1.5', '51', 'abc']) {
        await expect(service.changeConfigs({ amountDeliverys: bad } as any, adminA as any))
          .rejects.toThrow();
      }
    });

    it('motoboy respeita o limite persistido da cidade da entrega', async () => {
      deliveryRepository.count.mockResolvedValue(2);
      await expect((service as any).ensureMotoboyCapacity('moto-A', cityA)).resolves.toBeUndefined();
      await expect((service as any).ensureMotoboyCapacity('moto-B', cityB)).rejects.toThrow('2 solicitações');
      expect(deliveryRepository.count).toHaveBeenCalledWith(expect.objectContaining({
        'motoboy.id': 'moto-A', 'establishment.cityId': cityA, isActive: true,
        ifoodOperationallyReleased: { $ne: true },
      }));
      expect(deliveryRepository.count).toHaveBeenCalledWith(expect.objectContaining({
        'motoboy.id': 'moto-B', 'establishment.cityId': cityB,
      }));
    });

    it('bloqueia e desbloqueia somente a cidade indicada, com estado persistente e idempotente', async () => {
      const patch = { cityId: cityA, blockDeliverys: true };
      await service.changeConfigs(patch, adminA as any);
      await service.changeConfigs(patch, adminA as any);
      expect(await service.findConfigs(adminA as any)).toMatchObject({ amount: 3, blockDeliverys: true });
      expect(await service.findConfigs(adminB as any)).toMatchObject({ amount: 2, blockDeliverys: false });
      await service.changeConfigs({ cityId: cityB, blockDeliverys: true, amountDeliverys: '5' }, adminB as any);
      await service.changeConfigs({ cityId: cityA, blockDeliverys: false }, adminA as any);
      expect(await service.findConfigs(adminA as any)).toMatchObject({ amount: 3, blockDeliverys: false });
      expect(await service.findConfigs(adminB as any)).toMatchObject({ amount: 5, blockDeliverys: true });
    });

    it('não altera uma cidade diferente da do admin, nem a partir de uma tela antiga do superadmin', async () => {
      await expect(service.changeConfigs({ cityId: cityB, blockDeliverys: true }, adminA as any)).rejects.toThrow('cidade selecionada mudou');
      await expect(service.changeConfigs({ cityId: cityA, amountDeliverys: '5' }, superAdmin as any)).rejects.toThrow('cidade selecionada mudou');
      expect(cityRepository.updateOne).not.toHaveBeenCalled();
    });

    it('não permite bloquear entregas sem uma cidade válida ou sem perfil administrativo real', async () => {
      userRepository.findOneBy.mockResolvedValueOnce({ ...adminA, cityId: null });
      await expect(service.changeConfigs({ blockDeliverys: true }, adminA as any)).rejects.toThrow('Selecione uma cidade');
      userRepository.findOneBy.mockResolvedValueOnce({ ...adminA, type: UserType.SHOPKEEPER });
      await expect(service.changeConfigs({ blockDeliverys: true }, adminA as any)).rejects.toThrow('Apenas administradores');
      expect(cityRepository.updateOne).not.toHaveBeenCalled();
    });

    it('valida true e false no mesmo ValidationPipe usado pela API, sem converter false em true', async () => {
      const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true,
        transformOptions: { enableImplicitConversion: true } });
      const metadata = { type: 'body' as const, metatype: ConfigsDto };
      for (const value of [true, false, 'true', 'false']) {
        const data = await pipe.transform({ cityId: cityA, blockDeliverys: value }, metadata);
        await service.changeConfigs(data, adminA as any);
        expect((await service.findConfigs(adminA as any)).blockDeliverys).toBe(value === true || value === 'true');
      }
      await expect(pipe.transform({ cityId: cityA, blockDeliverys: 'inválido' }, metadata)).rejects.toThrow();
    });

    it('nega novas solicitações de lojistas apenas na cidade bloqueada e preserva a exceção administrativa', async () => {
      await service.changeConfigs({ cityId: cityA, blockDeliverys: true }, adminA as any);
      const storeA = { id: 'store-A', type: UserType.SHOPKEEPER, cityId: cityA };
      const storeB = { id: 'store-B', type: UserType.SHOPKEEPER, cityId: cityB };
      userRepository.findOneBy.mockImplementation(({ id }) =>
        Promise.resolve(({ 'store-A': storeA, 'store-B': storeB, 'admin-A': adminA } as any)[id] ?? null));
      deliveryRepository.save.mockImplementation(async row => row);
      jest.spyOn(service as any, 'notifyNewDeliveryInBackground').mockImplementation(() => {});
      const input = { clientName: 'Cliente', clientPhone: '000', status: StatusDelivery.PENDING, value: '10', payment: 'PIX' } as any;
      const options = { skipCreditConsumption: true };

      await expect(service.createDelivery(input, storeA as any, options)).rejects.toThrow('encerradas por hoje nesta cidade');
      expect(deliveryRepository.save).not.toHaveBeenCalled();
      await expect(service.createDelivery(input, storeB as any, options)).resolves.toMatchObject({ establishmentCityId: cityB });
      await expect(service.createDelivery({ ...input, establishmentId: storeA.id }, adminA as any, options)).resolves.toMatchObject({ establishmentCityId: cityA });
      await service.changeConfigs({ cityId: cityA, blockDeliverys: false }, adminA as any);
      await expect(service.createDelivery(input, storeA as any, options)).resolves.toMatchObject({ establishmentCityId: cityA });
    });

    it('nega a nova atribuição ao atingir o limite da cidade no fluxo real do motoboy', async () => {
      const driver = { id: 'moto-A', type: UserType.MOTOBOY, cityId: cityA };
      userRepository.findOneBy.mockResolvedValue(driver);
      deliveryRepository.findOneOrFail.mockResolvedValue({ id: 'delivery-1', status: StatusDelivery.PENDING, isActive: true,
        establishment: { id: 'store-A', cityId: cityA }, motoboy: null });
      deliveryRepository.count.mockResolvedValue(3);
      await expect(service.updateDelivery('delivery-1', { status: StatusDelivery.ONCOURSE, motoboyId: driver.id }, driver as any))
        .rejects.toThrow('3 solicitações');
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });
  });


  describe('encerramento iFood sem corrida Rappidex', () => {
    const actor = { id: 'superadmin-1', type: UserType.SUPERADMIN, cityId: 'city-1' };
    const input = { confirmed: true, reason: 'Entrega realizada fora do Rappidex.' };
    const row = { id: 'delivery-1', isActive: true, status: StatusDelivery.AWAITING_RELEASE,
      establishment: { id: 'shop-1', cityId: 'city-1' }, ifoodOrderId: 'ifood-1',
      ifoodMerchantId: 'merchant-1', ifoodStatus: 'CONCLUDED', ifoodCancellationPending: true,
      updatedAt: new Date(), motoboy: null };
    const prepare = (overrides: any = {}) => {
      const delivery = { ...row, ...overrides };
      userRepository.findOneBy.mockResolvedValue(actor);
      deliveryRepository.findOne.mockResolvedValue(delivery);
      ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({ ifoodOrderId: row.ifoodOrderId, merchantId: row.ifoodMerchantId });
      return delivery;
    };
    it('arquiva o pedido sem corrida, preserva valores e status externo e não aciona o iFood', async () => {
      const delivery = prepare();
      deliveryRepository.updateOne.mockResolvedValue({ modifiedCount: 1 });
      deliveryRepository.findOneByOrFail.mockResolvedValue({ ...delivery, status: StatusDelivery.CANCELED, isActive: false, ifoodClosedWithoutDelivery: true });
      const result = await service.closeIfoodWithoutDelivery(row.id, actor as any, input);
      expect(result.ifoodClosedWithoutDelivery).toBe(true);
      const [condition, update] = deliveryRepository.updateOne.mock.calls[0];
      expect(condition).toEqual(expect.objectContaining({ status: StatusDelivery.AWAITING_RELEASE, isActive: true, motoboy: null, ifoodStatus: 'CONCLUDED' }));
      expect(update.$set).toEqual(expect.objectContaining({ status: StatusDelivery.CANCELED, isActive: false,
        ifoodClosedWithoutDelivery: true, ifoodCancellationPending: false, ifoodFinalizationPending: false,
        ifoodClosedWithoutDeliveryBy: actor.id, ifoodClosedWithoutDeliveryReason: input.reason }));
      for (const key of ['ifoodStatus','motoboy','motoboyDeliveryFee','establishmentDeliveryCharge','finishedAt']) expect(update.$set).not.toHaveProperty(key);
      expect(ifoodOrdersService.requestCancellation).not.toHaveBeenCalled();
      expect(ifoodOrdersService.verifyDeliveryCode).not.toHaveBeenCalled();
    });
    it.each([{motoboy:{id:'moto-1'}},{collectedAt:new Date()},{ifoodStatus:'CANCELLED'},
      {ifoodCancellationRefundPending:true},{menuFlowOrderId:'menu-1'},{ifoodAssignDriverSynced:true}])('bloqueia registro incompatível: %j', async overrides => {
      prepare(overrides);
      await expect(service.closeIfoodWithoutDelivery(row.id, actor as any, input)).rejects.toThrow();
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });
    it('exige confirmação e superadministrador real', async () => {
      prepare();
      await expect(service.closeIfoodWithoutDelivery(row.id, actor as any, {confirmed:false,reason:input.reason})).rejects.toThrow();
      userRepository.findOneBy.mockResolvedValue({...actor,type:UserType.ADMIN});
      await expect(service.closeIfoodWithoutDelivery(row.id, actor as any, input)).rejects.toThrow('Somente o super admin');
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });
    it('não duplica o encerramento em nova tentativa', async () => {
      prepare({ifoodClosedWithoutDelivery:true,status:StatusDelivery.CANCELED,isActive:false});
      const result = await service.closeIfoodWithoutDelivery(row.id, actor as any, input);
      expect(result.ifoodClosedWithoutDelivery).toBe(true);
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });
  });

  describe('conclusão oficial externa e recuperação de pedidos presos',()=>{
    const event={orderId:'o',merchantId:'m',code:'CON',fullCode:'CONCLUDED',verifiedSource:'POLLING',createdAt:'2026-12-14T12:00:00Z'};
    const row={id:'d',ifoodOrderId:'o',ifoodMerchantId:'m',isActive:true,status:StatusDelivery.AWAITING_RELEASE,
      establishment:{id:'s',cityId:'city'},motoboy:null,ifoodStatus:'CONFIRMED',updatedAt:new Date()};
    function prepare(patch:any={},events:any[]=[event]){
      const current={...row,...patch};
      ifoodOrderLinkService.findByIfoodOrderId.mockResolvedValue({deliveryId:'d',shopkeeperId:'s'});
      deliveryRepository.findOne.mockResolvedValue(current);
      ifoodEventService.findByOrderId.mockResolvedValue(events);
      deliveryRepository.updateOne.mockResolvedValue({matchedCount:1,modifiedCount:1});
      deliveryRepository.findOneByOrFail.mockResolvedValue({...current,status:StatusDelivery.CANCELED,isActive:false,ifoodClosedWithoutDelivery:true});
      return current;
    }
    it.each([StatusDelivery.AWAITING_RELEASE,StatusDelivery.PENDING])('encerra %s sem corrida, sem cancelamento externo e sem repasse',async status=>{
      prepare({status});
      await service.finishDeliveryFromIfood('o',event);
      const [filter,update]=deliveryRepository.updateOne.mock.calls[0];
      expect(filter).toMatchObject({id:'d',ifoodOrderId:'o',ifoodMerchantId:'m',motoboy:null,status,isActive:true});
      expect(update.$set).toMatchObject({ifoodStatus:'CONCLUDED',status:StatusDelivery.CANCELED,isActive:false,
        ifoodClosedWithoutDelivery:true,ifoodCancellationRefundPending:false});
      for(const key of ['motoboy','finishedAt','motoboyDeliveryFee','establishmentDeliveryCharge'])expect(update.$set).not.toHaveProperty(key);
      expect(ifoodOrdersService.requestCancellation).not.toHaveBeenCalled();
      expect(ifoodOrdersService.verifyDeliveryCode).not.toHaveBeenCalled();
    });
    it('preserva corrida atribuída sem evidência local de entrega completa',async()=>{
      prepare({motoboy:{id:'rider'},status:StatusDelivery.ONCOURSE});
      await service.finishDeliveryFromIfood('o',event);
      expect(deliveryRepository.updateOne.mock.calls[0][1].$set).not.toHaveProperty('status');
    });
    it('não encerra ordem com merchant diferente ou evidência terminal conflitante',async()=>{
      prepare({ifoodMerchantId:'foreign'});
      await service.finishDeliveryFromIfood('o',event);
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
      prepare({},[event,{...event,code:'CAN',fullCode:'CANCELLED'}]);
      await service.finishDeliveryFromIfood('o',event);
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });
    it('recupera conclusão já processada sem nova chamada à API',async()=>{
      const current=prepare({ifoodStatus:'CONCLUDED'});
      deliveryRepository.find.mockResolvedValue([current]);
      await (service as any).recoverActiveIfoodTerminal();
      expect(deliveryRepository.updateOne.mock.calls.some(([,u])=>u.$set?.ifoodClosedWithoutDelivery===true)).toBe(true);
      expect(ifoodOrdersService.getOrderDetails).not.toHaveBeenCalled();
      expect(ifoodOrdersService.getOrderState).not.toHaveBeenCalled();
    });
    it('mantém uma atualização concorrente para reprocessamento',async()=>{
      prepare();
      deliveryRepository.updateOne.mockResolvedValue({matchedCount:0});
      await expect(service.finishDeliveryFromIfood('o',event)).rejects.toThrow('Entrega mudou');
    });
  });

  describe('troca de motoboy iFood sem duplicar assignDriver',()=>{
    it('preserva andamento, valores e evidência externa e atualiza o motoboy local',async()=>{
      const actor={id:'admin',type:UserType.SUPERADMIN,cityId:'city'};
      const driver={id:'new',type:UserType.MOTOBOY,cityId:'city',isActive:true,blocked:false};
      const row={id:'delivery',isActive:true,status:StatusDelivery.ONCOURSE,
        establishment:{id:'shop',cityId:'city',name:'Loja'},motoboy:{id:'old'},
        ifoodOrderId:'order',ifoodMerchantId:'merchant',ifoodAssignDriverSynced:true,
        ifoodStatus:'ASSIGN_DRIVER',updatedAt:new Date(),onCoursedAt:new Date(),motoboyDeliveryFee:7};
      userRepository.findOneBy.mockResolvedValue(driver);
      deliveryRepository.updateOne.mockResolvedValue({matchedCount:1,modifiedCount:1});
      deliveryRepository.findOneByOrFail.mockResolvedValue({...row,motoboy:driver,ifoodDriverHandoffReview:true});
      const result=await (service as any).transferIfoodDriverLocally(row,driver.id,actor);
      expect(result.motoboyId).toBe(driver.id);
      const [filter,update]=deliveryRepository.updateOne.mock.calls[0];
      expect(filter).toMatchObject({'motoboy.id':'old',ifoodAssignDriverSynced:true,status:StatusDelivery.ONCOURSE});
      expect(update.$set.motoboy.id).toBe('new');
      for(const key of ['status','ifoodStatus','ifoodAssignDriverSynced','onCoursedAt','motoboyDeliveryFee'])expect(update.$set).not.toHaveProperty(key);
      expect(ifoodOrdersService.assignDriver).not.toHaveBeenCalled();
      expect(update.$push.ifoodDriverHandoffs).toMatchObject({fromDriverId:'old',toDriverId:'new',actorId:'admin'});
    });
  });

  describe('finalização LOCAL excepcional do iFood (só SUPERADMIN)', () => {
    const superAdmin = { id: 'superadmin-1', type: UserType.SUPERADMIN, cityId: 'city-1' };
    const delivery = {
      id: 'delivery-1', status: StatusDelivery.AWAITING_CODE, isActive: true,
      establishment: { id: 'shop-1', cityId: 'city-1' },
      motoboy: { id: 'motoboy-1' },
      motoboyDeliveryFee: 7, establishmentDeliveryCharge: 10, feeResolutionStatus: 'FIXED',
    };
    const prepare = () => {
      userRepository.findOneBy.mockResolvedValue(superAdmin);
      deliveryRepository.findOne.mockResolvedValue(delivery);
      ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
        ifoodOrderId: 'ifood-1', merchantId: 'merchant-1',
      });
    };

    it('finaliza localmente sem exigir código, consulta à API Order ou evento CON', async () => {
      prepare();
      deliveryRepository.findOne
        .mockResolvedValueOnce(delivery)
        .mockResolvedValueOnce({ ...delivery, status: StatusDelivery.FINISHED });
      deliveryRepository.updateOne.mockResolvedValue({ modifiedCount: 1 });
      const result = await service.finishIfoodDeliveryAdministratively(
        'delivery-1', { id: superAdmin.id, type: UserType.SUPERADMIN } as any,
      );
      expect(result.status).toBe(StatusDelivery.FINISHED);
      expect(deliveryRepository.updateOne).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'delivery-1', status: StatusDelivery.AWAITING_CODE }),
        expect.objectContaining({ $set: expect.objectContaining({
          status: StatusDelivery.FINISHED,
          finishedAt: expect.any(Date),
          manualFinishedById: superAdmin.id,
          manualFinishedReason: expect.stringContaining('conferência manual'),
        }) }),
      );
      expect(ifoodEventService.findByOrderId).not.toHaveBeenCalled();
      expect(ifoodOrdersService.getOrderDetails).not.toHaveBeenCalled();
      expect(ifoodOrdersService.getOrderState).not.toHaveBeenCalled();
      expect(ifoodOrdersService.verifyDeliveryCode).not.toHaveBeenCalled();
      expect(ifoodOrdersService.dispatchOrder).not.toHaveBeenCalled();
    });

    it('não grava duas vezes quando já está finalizado', async () => {
      prepare();
      deliveryRepository.findOne.mockResolvedValue({ ...delivery, status: StatusDelivery.FINISHED });
      const result = await service.finishIfoodDeliveryAdministratively(
        'delivery-1', { id: superAdmin.id, type: UserType.SUPERADMIN } as any,
      );
      expect(result.status).toBe(StatusDelivery.FINISHED);
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });

    it('bloqueia entrega cancelada ou fora de AGUARDANDO_CODIGO', async () => {
      prepare();
      deliveryRepository.findOne.mockResolvedValue({ ...delivery, status: StatusDelivery.CANCELED });
      await expect(service.finishIfoodDeliveryAdministratively(
        'delivery-1', { id: superAdmin.id, type: UserType.SUPERADMIN } as any,
      )).rejects.toThrow('aguardando código');
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });

    it('exige vínculo com pedido iFood', async () => {
      prepare();
      ifoodOrderLinkService.findByDeliveryId.mockResolvedValue(null);
      await expect(service.finishIfoodDeliveryAdministratively(
        'delivery-1', { id: superAdmin.id, type: UserType.SUPERADMIN } as any,
      )).rejects.toThrow('vínculo iFood válido');
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });

    it('impede duas finalizações concorrentes pelo compare-and-set', async () => {
      prepare();
      deliveryRepository.updateOne.mockResolvedValue({ modifiedCount: 0 });
      deliveryRepository.findOneByOrFail.mockResolvedValue({ ...delivery, status: StatusDelivery.FINISHED });
      const result = await service.finishIfoodDeliveryAdministratively(
        'delivery-1', { id: superAdmin.id, type: UserType.SUPERADMIN } as any,
      );
      expect(result.status).toBe(StatusDelivery.FINISHED);
      expect(deliveryRepository.updateOne).toHaveBeenCalledTimes(1);
    });

    it('bloqueia administrador comum', async () => {
      userRepository.findOneBy.mockResolvedValue({ id: 'admin-1', type: UserType.ADMIN, cityId: 'city-1' });
      await expect(service.finishIfoodDeliveryAdministratively(
        'delivery-1', { id: 'admin-1', type: UserType.ADMIN } as any,
      )).rejects.toThrow('Somente o super admin');
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });

    it('verifica perfil no banco e bloqueia token com tipo SUPERADMIN indevido', async () => {
      userRepository.findOneBy.mockResolvedValue({ id: 'admin-1', type: UserType.ADMIN, cityId: 'city-1' });
      await expect(service.finishIfoodDeliveryAdministratively(
        'delivery-1', { id: 'admin-1', type: UserType.SUPERADMIN } as any,
      )).rejects.toThrow('Somente o super admin');
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });

    it('bloqueia lojista e entregador', async () => {
      for (const type of [UserType.SHOPKEEPER, UserType.MOTOBOY]) {
        userRepository.findOneBy.mockResolvedValue({ id: 'other-1', type, cityId: 'city-1' });
        await expect(service.finishIfoodDeliveryAdministratively(
          'delivery-1', { id: 'other-1', type } as any,
        )).rejects.toThrow('Somente o super admin');
      }
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('deve executar sequência logística no status ONCOURSE', async () => {
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
      ifoodOrderId: 'ifood-1',
      merchantId: 'merchant-1',
    });

    await (service as any).syncIfoodIfNeeded(
      {
        id: 'delivery-1',
        status: StatusDelivery.PENDING,
        ifoodAssignDriverSynced: false,
        ifoodGoingToOriginSynced: false,
      },
      { motoboy: { id: 'm1', name: 'João', phone: '11999999999' } },
      { status: StatusDelivery.ONCOURSE },
    );

    expect(ifoodOrdersService.assignDriver).toHaveBeenCalledWith(
      'ifood-1',
      expect.objectContaining({ id: 'm1' }),
      'merchant-1',
    );
    expect(ifoodOrdersService.notifyGoingToOrigin).toHaveBeenCalledWith(
      'ifood-1',
      'merchant-1',
    );
  });

  it('não deve sincronizar ACAMINHO sem motoboy em pedido iFood', async () => {
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
      ifoodOrderId: 'ifood-10',
      merchantId: 'merchant-10',
    });

    const result = await (service as any).syncIfoodIfNeeded(
      {
        id: 'delivery-10',
        status: StatusDelivery.PENDING,
        ifoodAssignDriverSynced: false,
        ifoodGoingToOriginSynced: false,
      },
      {},
      { status: StatusDelivery.ONCOURSE },
    );

    expect(result).toEqual({});
    expect(ifoodOrdersService.assignDriver).not.toHaveBeenCalled();
    expect(ifoodOrdersService.notifyGoingToOrigin).not.toHaveBeenCalled();
  });

  it('deve executar apenas dispatch no status COLLECTED sem chamar arrivedAtOrigin', async () => {
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
      ifoodOrderId: 'ifood-2',
      merchantId: 'merchant-2',
    });

    await (service as any).syncIfoodIfNeeded(
      {
        id: 'delivery-2',
        status: StatusDelivery.ONCOURSE,
        ifoodArrivedAtOriginSynced: false,
        ifoodDispatchSynced: false,
      },
      {},
      { status: StatusDelivery.COLLECTED },
    );

    expect(ifoodOrdersService.notifyArrivedAtOrigin).not.toHaveBeenCalled();
    expect(ifoodOrdersService.dispatchLogisticsOrder).toHaveBeenCalledWith(
      'ifood-2',
      'merchant-2',
    );
    expect(ifoodOrdersService.dispatchOrder).not.toHaveBeenCalled();
  });

  it('deve enviar arrivedAtOrigin no status ARRIVED_AT_STORE', async () => {
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
      ifoodOrderId: 'ifood-8',
      merchantId: 'merchant-8',
    });

    await (service as any).syncIfoodIfNeeded(
      {
        id: 'delivery-8',
        status: StatusDelivery.ONCOURSE,
        ifoodArrivedAtOriginSynced: false,
      },
      {},
      { status: StatusDelivery.ARRIVED_AT_STORE },
    );

    expect(ifoodOrdersService.notifyArrivedAtOrigin).toHaveBeenCalledWith(
      'ifood-8',
      'merchant-8',
    );
    expect(ifoodOrdersService.dispatchLogisticsOrder).not.toHaveBeenCalled();
  });

  it('deve enviar arrivedAtDestination no status ARRIVED_AT_DESTINATION', async () => {
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
      ifoodOrderId: 'ifood-9',
      merchantId: 'merchant-9',
    });

    await (service as any).syncIfoodIfNeeded(
      {
        id: 'delivery-9',
        status: StatusDelivery.COLLECTED,
        ifoodArrivedAtDestinationSynced: false,
      },
      {},
      { status: StatusDelivery.ARRIVED_AT_DESTINATION },
    );

    expect(ifoodOrdersService.notifyArrivedAtDestination).toHaveBeenCalledWith(
      'ifood-9',
      'merchant-9',
    );
  });

  it('deve validar código de entrega quando houver DELIVERY_DROP_CODE_REQUESTED', async () => {
    jest.spyOn(service as any, 'simpleIfoodWorkflow').mockReturnValue(false);
    deliveryRepository.updateOne.mockResolvedValue({ matchedCount: 1 });
    ifoodOrdersService.getOrderDetails.mockResolvedValue({ status: 'DISPATCHED' });
    ifoodOrdersService.getOrderState.mockResolvedValue({ status: 'DISPATCHED' });
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
      ifoodOrderId: 'ifood-3',
      merchantId: 'merchant-3',
    });
    ifoodEventService.hasDeliveryDropCodeRequested.mockResolvedValue(true);

    jest.spyOn(service as any, 'retryIfoodWorkflow').mockResolvedValue(undefined);
    ifoodOrdersService.verifyDeliveryCode.mockResolvedValue({ httpStatus: 202 });
    deliveryRepository.findOneByOrFail.mockResolvedValue({ id: 'delivery-3' });
    await expect((service as any).syncIfoodIfNeeded(
      {
        id: 'delivery-3',
        status: StatusDelivery.AWAITING_CODE,
        ifoodArrivedAtDestinationSynced: true,
      },
      {},
      { status: StatusDelivery.FINISHED, deliveryCode: '1234' },
    )).rejects.toThrow('Código enviado. Aguardando confirmação do iFood.');

    expect(
      ifoodOrdersService.notifyArrivedAtDestination,
    ).not.toHaveBeenCalled();
    expect(ifoodOrdersService.verifyDeliveryCode).toHaveBeenCalledWith(
      'ifood-3',
      '1234',
      'merchant-3',
    );
  });

  it('deve rejeitar finalização quando não houver evento DELIVERY_DROP_CODE_REQUESTED', async () => {
    jest.spyOn(service as any, 'simpleIfoodWorkflow').mockReturnValue(false);
    deliveryRepository.updateOne.mockResolvedValue({ matchedCount: 1 });
    ifoodOrdersService.getOrderDetails.mockResolvedValue({ status: 'DISPATCHED' });
    ifoodOrdersService.getOrderState.mockResolvedValue({ status: 'DISPATCHED' });
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
      ifoodOrderId: 'ifood-4',
      merchantId: 'merchant-4',
    });
    ifoodEventService.hasDeliveryDropCodeRequested.mockResolvedValue(false);

    await expect(
      (service as any).syncIfoodIfNeeded(
        {
          id: 'delivery-4',
          status: StatusDelivery.AWAITING_CODE,
          ifoodArrivedAtDestinationSynced: true,
        },
        {},
        { status: StatusDelivery.FINISHED, deliveryCode: '9999' },
      ),
    ).rejects.toThrow('Aguardando confirmação de conclusão ou solicitação do código pelo iFood.');
  });

  it('deve finalizar localmente quando iFood já estiver concluído', async () => {
    jest.spyOn(service as any, 'simpleIfoodWorkflow').mockReturnValue(false);
    deliveryRepository.updateOne.mockResolvedValue({ matchedCount: 1 });
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
      ifoodOrderId: 'ifood-5',
      merchantId: 'merchant-5',
    });
    ifoodEventService.hasDeliveryDropCodeRequested.mockResolvedValue(true);
    ifoodOrdersService.verifyDeliveryCode.mockRejectedValue(
      new Error('already delivered'),
    );
    ifoodOrdersService.getOrderDetails.mockResolvedValue({
      orderStatus: 'CONCLUDED',
    });

    await expect(
      (service as any).syncIfoodIfNeeded(
        {
          id: 'delivery-5',
          status: StatusDelivery.AWAITING_CODE,
          ifoodArrivedAtDestinationSynced: true,
          establishment: { usesExternalIfoodPdv: true, name: 'Loja Teste' },
        },
        {},
        { status: StatusDelivery.FINISHED, deliveryCode: '6013' },
      ),
    ).resolves.toEqual({});
  });

  it('deve finalizar localmente sem DELIVERY_DROP_CODE_REQUESTED quando iFood já estiver concluído', async () => {
    jest.spyOn(service as any, 'simpleIfoodWorkflow').mockReturnValue(false);
    deliveryRepository.updateOne.mockResolvedValue({ matchedCount: 1 });
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
      ifoodOrderId: 'ifood-7',
      merchantId: 'merchant-7',
    });
    ifoodEventService.hasDeliveryDropCodeRequested.mockResolvedValue(false);
    ifoodOrdersService.getOrderDetails.mockResolvedValue({
      orderStatus: 'CONCLUDED',
    });

    await expect(
      (service as any).syncIfoodIfNeeded(
        {
          id: 'delivery-7',
          status: StatusDelivery.AWAITING_CODE,
          ifoodArrivedAtDestinationSynced: true,
        },
        {},
        { status: StatusDelivery.FINISHED, deliveryCode: '6013' },
      ),
    ).resolves.toEqual({});

    expect(ifoodOrdersService.verifyDeliveryCode).not.toHaveBeenCalledWith(
      'ifood-7',
      '6013',
      'merchant-7',
    );
  });

  it('deve ser idempotente ao receber finalização de delivery já finalizado', async () => {
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue({
      ifoodOrderId: 'ifood-6',
      merchantId: 'merchant-6',
    });

    await expect(
      (service as any).syncIfoodIfNeeded(
        {
          id: 'delivery-6',
          status: StatusDelivery.FINISHED,
          ifoodArrivedAtDestinationSynced: true,
        },
        {},
        { status: StatusDelivery.FINISHED, deliveryCode: '6013' },
      ),
    ).resolves.toEqual({});

    expect(ifoodOrdersService.verifyDeliveryCode).not.toHaveBeenCalledWith(
      'ifood-6',
      '6013',
      'merchant-6',
    );
  });

  it('aplica filtro de relatório sempre por createdAt no where do MongoDB', () => {
    const where = (service as any).buildDeliveriesWhere(
      { type: 'superadmin' },
      {
        status: StatusDelivery.FINISHED,
        createdIn: '2026-06-23',
        createdUntil: '2026-06-23',
      },
    );

    expect(where.$or).toBeUndefined();
    expect(where.finishedAt).toBeUndefined();
    expect(where.updatedAt).toBeUndefined();
    expect(where.createdAt).toEqual({
      $gte: new Date(2026, 5, 23),
      $lte: new Date(2026, 5, 23, 23, 59, 59, 999),
    });
    expect(where.status).toEqual({ $in: [StatusDelivery.FINISHED] });
  });

  it('filtra entregas finalizadas em memória pelo dia de createdAt', () => {
    const delivery = {
      status: StatusDelivery.FINISHED,
      createdAt: new Date('2026-06-22T23:50:00.000Z'),
      finishedAt: new Date('2026-06-23T00:10:00.000Z'),
    };

    expect(
      (service as any).isDeliveryInsideReportDateFilter(delivery, {
        status: StatusDelivery.FINISHED,
        createdIn: '2026-06-22',
        createdUntil: '2026-06-22',
      }),
    ).toBe(true);

    expect(
      (service as any).isDeliveryInsideReportDateFilter(delivery, {
        status: StatusDelivery.FINISHED,
        createdIn: '2026-06-23',
        createdUntil: '2026-06-23',
      }),
    ).toBe(false);
  });

  it('permite lojista atualizar status quando o pedido ainda não tem motoboy atribuído', () => {
    expect(() =>
      (service as any).validateStoreCanUpdateDeliveryStatus(
        { type: UserType.SHOPKEEPER },
        { status: StatusDelivery.PENDING, motoboy: null },
      ),
    ).not.toThrow();
  });

  it('bloqueia lojista ao atualizar status de pedido já atribuído a motoboy', () => {
    expect(() =>
      (service as any).validateStoreCanUpdateDeliveryStatus(
        { type: UserType.SHOPKEEPER },
        { status: StatusDelivery.ONCOURSE, motoboy: { id: 'motoboy-1' } },
      ),
    ).toThrow(
      'Este pedido já foi atribuído a um motoboy. Apenas administradores podem alterar o status.',
    );
  });

  it('bloqueia lojista ao cancelar pedido já atribuído a motoboy', () => {
    expect(() =>
      (service as any).ensureShopkeeperCanCancelDelivery(
        { type: UserType.SHOPKEEPERADMIN },
        { status: StatusDelivery.PENDING, motoboyId: 'motoboy-1' },
      ),
    ).toThrow(
      'Entrega já atribuída: somente administradores podem cancelar.',
    );
  });

  it('permite apenas admin e superadmin alterar status de pedido atribuído', () => {
    const delivery = {
      status: StatusDelivery.COLLECTED,
      motoboy: { id: 'motoboy-1' },
    };

    expect(() =>
      (service as any).validateStoreCanUpdateDeliveryStatus(
        { type: UserType.ADMIN },
        delivery,
      ),
    ).not.toThrow();
    expect(() =>
      (service as any).validateStoreCanUpdateDeliveryStatus(
        { type: UserType.SUPERADMIN },
        delivery,
      ),
    ).not.toThrow();
    expect(() =>
      (service as any).validateStoreCanUpdateDeliveryStatus(
        { type: UserType.SHOPKEEPER, permission: Permissions.MASTER },
        delivery,
      ),
    ).toThrow();
  });


  describe('bloqueio de cancelamento e troca após atribuição', () => {
    const cityId = 'city-1';
    const assignedDelivery = {
      id: 'delivery-1',
      isActive: true,
      status: StatusDelivery.ONCOURSE,
      motoboy: { id: 'motoboy-1' },
      establishment: { id: 'shop-1', cityId },
    };

    beforeEach(() => {
      deliveryRepository.findOneOrFail.mockResolvedValue(assignedDelivery);
      deliveryRepository.findOneByOrFail.mockResolvedValue(assignedDelivery);
      deliveryRepository.findOne.mockResolvedValue(assignedDelivery);
      ifoodOrderLinkService.findByDeliveryId.mockResolvedValue(null);
      deliveryRepository.updateOne.mockResolvedValue({ matchedCount: 1 });
    });

    it('retorna a mensagem antiga para o segundo motoboy em entrega já atribuída', async () => {
      userRepository.findOneBy.mockResolvedValue({
        id: 'motoboy-2', type: UserType.MOTOBOY, cityId,
      });
      await expect(
        service.updateDelivery(
          'delivery-1',
          { motoboyId: 'motoboy-2', status: StatusDelivery.ONCOURSE },
          { id: 'motoboy-2', type: UserType.MOTOBOY } as any,
        ),
      ).rejects.toThrow('Essa entrega já foi atribuída por outro entregador.');
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
      expect(deliveryRepository.save).not.toHaveBeenCalled();
    });

    it.each([UserType.SHOPKEEPER, UserType.SHOPKEEPERADMIN])(
      'nega troca de motoboy pelo perfil %s sem status no PUT',
      async (type) => {
        userRepository.findOneBy.mockResolvedValue({ id: 'shop-1', type, cityId });
        await expect(
          service.updateDelivery(
            'delivery-1',
            { motoboyId: 'motoboy-2' },
            { id: 'shop-1', type } as any,
          ),
        ).rejects.toThrow('somente administradores podem trocar o motoboy');
        expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
        expect(deliveryRepository.save).not.toHaveBeenCalled();
      },
    );

    it('nega cancelamento via PUT para lojista com entrega atribuída', async () => {
      userRepository.findOneBy.mockResolvedValue({ id: 'shop-1', type: UserType.SHOPKEEPER, cityId });
      await expect(
        service.updateDelivery(
          'delivery-1',
          { status: StatusDelivery.CANCELED },
          { id: 'shop-1', type: UserType.SHOPKEEPER } as any,
        ),
      ).rejects.toThrow('somente administradores podem cancelar');
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });

    it('nega cancelamento via DELETE para lojista com entrega atribuída', async () => {
      userRepository.findOneBy.mockResolvedValue({ id: 'shop-1', type: UserType.SHOPKEEPER, cityId });
      await expect(
        service.deleteDelivery('delivery-1', { id: 'shop-1', type: UserType.SHOPKEEPER } as any),
      ).rejects.toThrow('somente administradores podem cancelar');
      expect(ifoodOrdersService.requestCancellation).not.toHaveBeenCalled();
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });

    it.each([UserType.SHOPKEEPER, UserType.SHOPKEEPERADMIN])(
      'libera entrega iFood já atribuída, sem trocar motoboy, para o perfil %s',
      async (type) => {
        const shopkeeper = { id: 'shop-1', type, cityId };
        const motoboy = { id: 'motoboy-1', type: UserType.MOTOBOY, cityId };
        const waiting = { ...assignedDelivery, status: StatusDelivery.AWAITING_RELEASE };
        const released = {
          ...waiting,
          status: StatusDelivery.ONCOURSE,
          releasedBy: shopkeeper.id,
        };
        userRepository.findOneBy.mockImplementation(async ({ id }) =>
          id === 'motoboy-1' ? motoboy : shopkeeper,
        );
        deliveryRepository.findOneByOrFail
          .mockResolvedValueOnce(waiting)
          .mockResolvedValueOnce(released);
        ifoodOrderLinkService.findByDeliveryId.mockResolvedValue(null);

        await expect(
          service.releaseDelivery('delivery-1', { id: shopkeeper.id, type } as any, {}),
        ).resolves.toEqual(expect.objectContaining({ status: StatusDelivery.ONCOURSE }));

        const [filter, mutation] = deliveryRepository.updateOne.mock.calls[0];
        expect(filter).toEqual(expect.objectContaining({
          id: waiting.id,
          status: StatusDelivery.AWAITING_RELEASE,
          'motoboy.id': 'motoboy-1',
        }));
        expect(filter).not.toHaveProperty('motoboy', null);
        expect(mutation.$set).toEqual(expect.objectContaining({
          status: StatusDelivery.ONCOURSE,
          motoboy: expect.objectContaining({ id: 'motoboy-1' }),
          releasedBy: shopkeeper.id,
        }));
      },
    );

    it('mantém horários separados ao atribuir antes de liberar', async () => {
      const shopkeeper = { id: 'shop-1', type: UserType.SHOPKEEPER, cityId };
      const motoboy = { id: 'motoboy-1', type: UserType.MOTOBOY, cityId };
      const createdAt = new Date('2026-12-16T18:00:00Z');
      let row = {
        ...assignedDelivery,
        status: StatusDelivery.AWAITING_RELEASE,
        motoboy: null,
        createdAt,
      };
      userRepository.findOneBy.mockImplementation(async ({ id }) =>
        id === motoboy.id ? motoboy : shopkeeper,
      );
      deliveryRepository.findOneOrFail.mockImplementation(async () => row);
      deliveryRepository.findOneByOrFail.mockImplementation(async () => row);
      deliveryRepository.updateOne.mockImplementation(async (_, { $set }) => {
        row = { ...row, ...$set };
        return { matchedCount: 1 };
      });

      const waiting = await service.updateDelivery(row.id, { motoboyId: motoboy.id }, shopkeeper as any);
      expect(waiting).toMatchObject({
        status: StatusDelivery.AWAITING_RELEASE,
        createdAt,
        assignedAt: expect.any(Date),
        releasedAt: null,
        onCoursedAt: null,
      });

      const released = await service.releaseDelivery(row.id, shopkeeper as any);
      expect(released).toMatchObject({
        status: StatusDelivery.ONCOURSE,
        createdAt,
        assignedAt: waiting.assignedAt,
        releasedAt: expect.any(Date),
        onCoursedAt: released.releasedAt,
      });
    });

    it('registra a espera do código sem alterar a chegada ao destino em eventos repetidos', async () => {
      const arrivedAtDestinationAt = new Date('2026-12-16T18:30:00Z');
      let row = {
        ...assignedDelivery,
        status: StatusDelivery.ARRIVED_AT_DESTINATION,
        arrivedAtDestinationAt,
      };
      deliveryRepository.findOne.mockImplementation(async () => row);
      deliveryRepository.findOneByOrFail.mockImplementation(async () => row);
      deliveryRepository.updateOne.mockImplementation(async (_, { $set }) => {
        row = { ...row, ...$set };
        return { matchedCount: 1 };
      });
      const event = { code: 'DDCR', verifiedSource: 'POLLING', createdAt: '2026-12-16T21:31:00Z' };

      await service.updateExternalIfoodStatus('ifood-1', event);
      expect(row).toMatchObject({
        status: StatusDelivery.AWAITING_CODE,
        arrivedAtDestinationAt,
        awaitingCodeAt: expect.any(Date),
      });
      await service.updateExternalIfoodStatus('ifood-1', event);
      expect(deliveryRepository.updateOne.mock.calls[1][1].$set).not.toHaveProperty('awaitingCodeAt');
    });

    it('permite liberar com o ID do MESMO motoboy salvo', async () => {
      const shopkeeper = { id: 'shop-1', type: UserType.SHOPKEEPERADMIN, cityId };
      const waiting = { ...assignedDelivery, status: StatusDelivery.AWAITING_RELEASE };
      userRepository.findOneBy.mockImplementation(async ({ id }) =>
        id === 'motoboy-1'
          ? { id, type: UserType.MOTOBOY, cityId }
          : shopkeeper,
      );
      deliveryRepository.findOneByOrFail
        .mockResolvedValueOnce(waiting)
        .mockResolvedValueOnce({ ...waiting, status: StatusDelivery.ONCOURSE });
      ifoodOrderLinkService.findByDeliveryId.mockResolvedValue(null);
      await expect(service.releaseDelivery(waiting.id, shopkeeper as any, {
        motoboyId: 'motoboy-1',
      })).resolves.toEqual(expect.objectContaining({ status: StatusDelivery.ONCOURSE }));
    });

    it.each([UserType.SHOPKEEPER, UserType.SHOPKEEPERADMIN])(
      'impede reatribuição do pedido aguardando liberação ao perfil %s',
      async (type) => {
        userRepository.findOneBy.mockResolvedValue({ id: 'shop-1', type, cityId });
        deliveryRepository.findOneByOrFail.mockResolvedValue({
          ...assignedDelivery,
          status: StatusDelivery.AWAITING_RELEASE,
        });
        await expect(
          service.releaseDelivery(
            'delivery-1',
            { id: 'shop-1', type } as any,
            { motoboyId: 'motoboy-2' },
          ),
        ).rejects.toThrow('somente administradores podem trocar o motoboy');
        expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
      },
    );

    it('rejeita liberação concorrente se outro usuário mudou o motoboy ou status', async () => {
      const shopkeeper = { id: 'shop-1', type: UserType.SHOPKEEPERADMIN, cityId };
      userRepository.findOneBy.mockImplementation(async ({ id }) =>
        id === 'motoboy-1'
          ? { id, type: UserType.MOTOBOY, cityId }
          : shopkeeper,
      );
      deliveryRepository.findOneByOrFail.mockResolvedValue({
        ...assignedDelivery,
        status: StatusDelivery.AWAITING_RELEASE,
      });
      deliveryRepository.updateOne.mockResolvedValue({ matchedCount: 0 });
      await expect(service.releaseDelivery('delivery-1', shopkeeper as any, {}))
        .rejects.toThrow('Entrega já atribuída ou liberada por outro usuário');
    });

    it('permite liberar sem motoboy salvo e mantém PENDENTE', async () => {
      const shopkeeper = { id: 'shop-1', type: UserType.SHOPKEEPERADMIN, cityId };
      const waiting = {
        ...assignedDelivery, status: StatusDelivery.AWAITING_RELEASE, motoboy: null,
      };
      userRepository.findOneBy.mockResolvedValue(shopkeeper);
      deliveryRepository.findOneByOrFail
        .mockResolvedValueOnce(waiting)
        .mockResolvedValueOnce({ ...waiting, status: StatusDelivery.PENDING });
      ifoodOrderLinkService.findByDeliveryId.mockResolvedValue(null);
      await expect(service.releaseDelivery(waiting.id, shopkeeper as any, {}))
        .resolves.toEqual(expect.objectContaining({ status: StatusDelivery.PENDING }));
      expect(deliveryRepository.updateOne.mock.calls[0][0])
        .toEqual(expect.objectContaining({ motoboy: null, status: StatusDelivery.AWAITING_RELEASE }));
    });

    it.each([UserType.ADMIN, UserType.SUPERADMIN])(
      'autoriza cancelamento da entrega atribuída pelo perfil %s',
      (type) => {
        expect(() =>
          (service as any).validateStoreCanUpdateDeliveryStatus(
            { id: 'admin-1', type },
            assignedDelivery,
            StatusDelivery.CANCELED,
          ),
        ).not.toThrow();
      },
    );

    it('nega cancelamento por motoboy atribuído via PUT', async () => {
      userRepository.findOneBy.mockResolvedValue({ id: 'motoboy-1', type: UserType.MOTOBOY, cityId });
      await expect(
        service.updateDelivery(
          'delivery-1',
          { status: StatusDelivery.CANCELED },
          { id: 'motoboy-1', type: UserType.MOTOBOY } as any,
        ),
      ).rejects.toThrow('somente administradores podem cancelar');
      expect(deliveryRepository.updateOne).not.toHaveBeenCalled();
    });

    it('impede o lojista de alterar entrega de outro estabelecimento', async () => {
      userRepository.findOneBy.mockResolvedValue({ id: 'shop-2', type: UserType.SHOPKEEPER, cityId });
      await expect(
        service.updateDelivery(
          'delivery-1',
          { observation: 'alterada' },
          { id: 'shop-2', type: UserType.SHOPKEEPER } as any,
        ),
      ).rejects.toThrow('Você não é o dono dessa entrega.');
    });

    it.each([UserType.ADMIN, UserType.SUPERADMIN])(
      'permite reatribuição pelo perfil %s',
      async (type) => {
        const admin = { id: 'admin-1', type, cityId };
        const newMotoboy = { id: 'motoboy-2', type: UserType.MOTOBOY, cityId };
        userRepository.findOneBy.mockImplementation(async ({ id }) =>
          id === 'motoboy-2' ? newMotoboy : admin,
        );
        deliveryRepository.findOneByOrFail
          .mockResolvedValueOnce(assignedDelivery)
          .mockResolvedValue({ ...assignedDelivery, motoboy: newMotoboy });

        await expect(
          service.updateDelivery(
            'delivery-1',
            { motoboyId: 'motoboy-2' },
            { id: 'admin-1', type } as any,
          ),
        ).resolves.toEqual(expect.objectContaining({ motoboyId: 'motoboy-2' }));
        expect(deliveryRepository.updateOne).toHaveBeenCalled();
      },
    );

    it('protege o cancelamento contra atribuição concorrente no banco', async () => {
      const unassignedDelivery = {
        ...assignedDelivery,
        status: StatusDelivery.PENDING,
        motoboy: null,
      };
      userRepository.findOneBy.mockResolvedValue({ id: 'shop-1', type: UserType.SHOPKEEPER, cityId });
      deliveryRepository.findOneOrFail.mockResolvedValue(unassignedDelivery);
      deliveryRepository.findOneByOrFail.mockResolvedValue(unassignedDelivery);
      deliveryRepository.updateOne.mockResolvedValue({ matchedCount: 0 });

      await expect(
        service.updateDelivery(
          'delivery-1',
          { status: StatusDelivery.CANCELED },
          { id: 'shop-1', type: UserType.SHOPKEEPER } as any,
        ),
      ).rejects.toThrow('A entrega já foi atribuída ou alterada');
      const filter = deliveryRepository.updateOne.mock.calls[0][0];
      expect(filter).toEqual(expect.objectContaining({ id: 'delivery-1', motoboy: null }));
    });
  });

  it('permite motoboy atualizar status no fluxo normal dele', async () => {
    const motoboy = {
      id: 'motoboy-1',
      type: UserType.MOTOBOY,
      cityId: 'city-1',
    };
    const delivery = {
      id: 'delivery-1',
      status: StatusDelivery.ONCOURSE,
      motoboy,
      establishment: { id: 'shop-1', cityId: 'city-1' },
      isActive: true,
    };

    userRepository.findOneBy.mockResolvedValue(motoboy);
    deliveryRepository.findOneOrFail.mockResolvedValue(delivery);
    deliveryRepository.save.mockImplementation(async (data) => data);
    deliveryRepository.updateOne.mockResolvedValue({ matchedCount: 1 });
    deliveryRepository.findOneByOrFail
      .mockResolvedValueOnce(delivery)
      .mockResolvedValueOnce({ ...delivery, status: StatusDelivery.COLLECTED });
    ifoodOrderLinkService.findByDeliveryId.mockResolvedValue(null);

    await expect(
      service.updateDelivery(
        'delivery-1',
        { status: StatusDelivery.COLLECTED } as any,
        { id: 'motoboy-1', type: UserType.MOTOBOY } as any,
      ),
    ).resolves.toEqual(
      expect.objectContaining({ status: StatusDelivery.COLLECTED }),
    );
  });
});
