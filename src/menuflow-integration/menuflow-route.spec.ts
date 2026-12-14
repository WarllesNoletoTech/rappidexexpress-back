import { MenuFlowIntegrationService } from './menuflow-integration.service';
import { MenuFlowRouteService,routingKey } from './menuflow-route.service';
import { UserType } from '../shared/constants/enums.constants';

describe('authoritative Menu Flow binding and routing',()=>{
  const restaurantId='a'.repeat(24),orderId='b'.repeat(24),merchantId='aa5ee6d5-a254-40dc-8aba-e02ec87d1ae1';
  function setup(){
    const reservations=new Map<string,any>();
    const repository={updateOne:jest.fn(async (key,update)=>{
      const id=String(key._id);if(!reservations.has(id))reservations.set(id,update.$setOnInsert);
      return {matchedCount:1};
    }),findOne:jest.fn(async ({where})=>reservations.get(String(where._id))??null)};
    const routes=new MenuFlowRouteService(repository as any);
    const company={id:'company',type:UserType.SHOPKEEPER,isActive:true,menuFlowEnabled:true,cityId:'city'};
    const users={find:jest.fn(async()=>[] as any[]),findOneBy:jest.fn(async()=>null)};
    const deliveries={findOneBy:jest.fn(async()=>null)};
    const delivery={syncUnlinkedMenuFlowIfood:jest.fn(async()=>({found:false,linked:false})),
      hasAnyIfoodDelivery:jest.fn(async()=>false),
      ifoodMerchantRouting:jest.fn(async()=>({state:'NOT_LINKED'}))};
    const service=new MenuFlowIntegrationService(users as any,deliveries as any,delivery as any,{} as any,routes);
    return {routes,company,users,deliveries,delivery,service};
  }
  it('only one owner wins the atomic reservation, including concurrent imports',async()=>{
    const {routes}=setup(),key=routingKey('IFOOD',orderId,merchantId);
    const [a,b]=await Promise.all([routes.claim(key,'OWN',restaurantId,'NOT_LINKED'),routes.claim(key,'RAPPIDEX',restaurantId,'IFOOD_INTEGRATION')]);
    expect(a.owner).toBe(b.owner);
    expect((await routes.read(key))?.owner).toBe(a.owner);
  });
  it('remote status is authoritative and duplicate bindings are unknown',async()=>{
    const {service,users,company}=setup();
    expect((await service.bindings([{restaurantId}])).stores[0].menuFlow).toBe('NOT_LINKED');
    users.find.mockResolvedValue([company]);
    expect((await service.bindings([{restaurantId}])).stores[0].menuFlow).toBe('ENABLED');
    users.find.mockResolvedValue([{...company,menuFlowEnabled:false}]);
    expect((await service.bindings([{restaurantId}])).stores[0].menuFlow).toBe('DISABLED');
    users.find.mockResolvedValue([company,company]);
    expect((await service.bindings([{restaurantId}])).stores[0].menuFlow).toBe('UNKNOWN');
  });
  it('one unavailable lookup does not hide a confirmed independent integration',async()=>{
    const {service,users,company,delivery}=setup();
    users.find.mockResolvedValue([company]);
    delivery.ifoodMerchantRouting.mockRejectedValueOnce(new Error('offline'));
    const result=await service.bindings([{restaurantId,merchantId}]);
    expect(result.stores[0]).toMatchObject({restaurantId,menuFlow:'ENABLED',ifood:'UNKNOWN'});
    users.find.mockRejectedValueOnce(new Error('offline'));
    delivery.ifoodMerchantRouting.mockResolvedValueOnce({state:'ENABLED'});
    expect((await service.bindings([{restaurantId,merchantId}])).stores[0]).toMatchObject({menuFlow:'UNKNOWN',ifood:'ENABLED'});
  });
  it('reads legacy uppercase IDs and treats duplicate links as unknown',async()=>{
    const {service,users,company}=setup();
    users.find.mockResolvedValue([company]);
    await service.bindings([{restaurantId:restaurantId.toUpperCase()}]);
    expect(users.find).toHaveBeenCalledWith({where:{menuFlowCompanyId:{$regex:'^'+restaurantId+'
    const {service,users,company}=setup();
    const data={restaurantId,orderId} as any;
    const receipt=await service.createDelivery(data);
    expect(receipt).toMatchObject({accepted:false,localOwner:true,restaurantId,orderId,reason:'NOT_LINKED'});
    users.find.mockResolvedValue([company]);
    expect(await service.createDelivery(data)).toEqual(receipt);
  });
  it('iFood absence is only accepted with a durable claim and never for an enabled or historical delivery',async()=>{
    const {service,delivery,routes}=setup();
    const data={restaurantId,orderId,merchantId,action:'STATUS',reserveLocal:true} as const;
    expect(await service.syncIfood({...data,reserveLocal:false})).toEqual({found:false,linked:false});
    expect(await routes.read(routingKey('IFOOD',orderId,merchantId))).toBeNull();
    delivery.ifoodMerchantRouting.mockResolvedValueOnce({state:'ENABLED'});
    expect(await service.syncIfood(data)).toMatchObject({found:false,linked:true});
    expect(await service.syncIfood(data)).toMatchObject({found:false,linked:false,localOwner:true,restaurantId,orderId,merchantId});
    expect((await routes.claim(routingKey('IFOOD',orderId,merchantId),'RAPPIDEX',restaurantId,'IFOOD_INTEGRATION')).owner).toBe('OWN');
    delivery.hasAnyIfoodDelivery.mockResolvedValueOnce(true);
    expect(await service.syncIfood(data)).toMatchObject({found:false,linked:true});
  });
});
,$options:'i'}},take:2});
    users.find.mockResolvedValue([company,company]);
    expect((await service.bindings([{restaurantId}])).stores[0].menuFlow).toBe('UNKNOWN');
  });
  it('a confirmed absence reserves local delivery even if integration is later enabled',async()=>{
    const {service,users,company}=setup();
    const data={restaurantId,orderId} as any;
    const receipt=await service.createDelivery(data);
    expect(receipt).toMatchObject({accepted:false,localOwner:true,restaurantId,orderId,reason:'NOT_LINKED'});
    users.find.mockResolvedValue([company]);
    expect(await service.createDelivery(data)).toEqual(receipt);
  });
  it('iFood absence is only accepted with a durable claim and never for an enabled or historical delivery',async()=>{
    const {service,delivery,routes}=setup();
    const data={restaurantId,orderId,merchantId,action:'STATUS',reserveLocal:true} as const;
    expect(await service.syncIfood({...data,reserveLocal:false})).toEqual({found:false,linked:false});
    expect(await routes.read(routingKey('IFOOD',orderId,merchantId))).toBeNull();
    delivery.ifoodMerchantRouting.mockResolvedValueOnce({state:'ENABLED'});
    expect(await service.syncIfood(data)).toMatchObject({found:false,linked:true});
    expect(await service.syncIfood(data)).toMatchObject({found:false,linked:false,localOwner:true,restaurantId,orderId,merchantId});
    expect((await routes.claim(routingKey('IFOOD',orderId,merchantId),'RAPPIDEX',restaurantId,'IFOOD_INTEGRATION')).owner).toBe('OWN');
    delivery.hasAnyIfoodDelivery.mockResolvedValueOnce(true);
    expect(await service.syncIfood(data)).toMatchObject({found:false,linked:true});
  });
});
