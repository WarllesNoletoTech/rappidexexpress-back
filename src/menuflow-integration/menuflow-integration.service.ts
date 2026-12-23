import { ConflictException, forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { addHours } from 'date-fns';
import { MongoRepository } from 'typeorm';
import { DeliveryEntity, UserEntity } from '../database/entities';
import { DeliveryService } from '../delivery/delivery.service';
import { DeliveryResult } from '../delivery/dto';
import {
  PaymentType,
  StatusDelivery,
  UserType,
} from '../shared/constants/enums.constants';
import { MenuFlowDeliveryDto, MenuFlowIfoodDto } from './menuflow-integration.dto';
import { MenuFlowStatusSyncService } from './menuflow-status-sync.service';
import { MenuFlowRouteService,routingKey } from './menuflow-route.service';
import { companyIdQuery,sameCompanyId } from './company-id';

@Injectable()
export class MenuFlowIntegrationService {
  private readonly logger = new Logger(MenuFlowIntegrationService.name);

  constructor(
    @InjectRepository(UserEntity)
    private readonly users: MongoRepository<UserEntity>,
    @InjectRepository(DeliveryEntity)
    private readonly deliveries: MongoRepository<DeliveryEntity>,
    @Inject(forwardRef(() => DeliveryService))
    private readonly deliveryService: DeliveryService,
    private readonly statusSync: MenuFlowStatusSyncService,
    private readonly routes?: MenuFlowRouteService,
  ) {}

  private async binding(restaurantId:string){
    const query=companyIdQuery(restaurantId);
    if(!query)return {state:'UNKNOWN' as const};
    const rows=await this.users.find({where:{menuFlowCompanyId:query} as any,take:2});
    if(!rows.length)return {state:'NOT_LINKED' as const};
    if(rows.length!==1)return {state:'UNKNOWN' as const};
    const company=rows[0];
    if(![UserType.SHOPKEEPER,UserType.SHOPKEEPERADMIN].includes(company.type))return {state:'UNKNOWN' as const};
    if(company.menuFlowEnabled!==true)return {state:'DISABLED' as const,company};
    if(!company.isActive||company.blocked||!company.cityId)return {state:'UNKNOWN' as const,company};
    return {state:'ENABLED' as const,company};
  }
  async bindings(stores:{restaurantId:string;merchantId?:string}[]){
    const results=[];
    // Bounded queries, no customer data, credentials or company details returned.
    for(let i=0;i<stores.length;i+=5){
      results.push(...await Promise.all(stores.slice(i,i+5).map(async s=>{
        // Channels are independent. An unavailable merchant or one corrupt
        // company must not turn all other confirmed bindings into "disabled".
        const [menuFlow,iFood]=await Promise.all([
          this.binding(s.restaurantId).then(b=>b.state).catch(()=> 'UNKNOWN' as const),
          s.merchantId?this.deliveryService.ifoodMerchantRouting(s.merchantId).then(b=>b.state).catch(()=> 'UNKNOWN' as const):Promise.resolve('NOT_LINKED' as const),
        ]);
        return {restaurantId:s.restaurantId,merchantId:s.merchantId,menuFlow,ifood:iFood};
      })));
    }
    return {version:1,stores:results};
  }
  private localReceipt(restaurantId:string,orderId:string,reason:string){
    return {accepted:false,created:false,reason:reason==='DISABLED'?'INTEGRATION_DISABLED':'NOT_LINKED',
      localOwner:true,restaurantId,orderId};
  }

  // Only reconcile an existing Logistics delivery. Never create a Menu Flow
  // delivery, change its source or consume another credit for the same order.
  async syncIfood(data: MenuFlowIfoodDto) {
    const company = this.routes?(await this.binding(data.restaurantId)).company:await this.users.findOneBy({ menuFlowCompanyId: data.restaurantId });
    const eligible=company?.menuFlowEnabled&&company.useIfoodIntegration&&company.isActive&&!company.blocked&&
      [UserType.SHOPKEEPER,UserType.SHOPKEEPERADMIN].includes(company.type);
    let result=eligible?await this.deliveryService.syncMenuFlowIfood(company!,data):
      await this.deliveryService.syncUnlinkedMenuFlowIfood(data);
    if(eligible&&result.found===false&&!('isolated' in result)&&(result.linked===false||data.action==='ISOLATE_TEST')){
      const historical=await this.deliveryService.syncUnlinkedMenuFlowIfood(data);
      if(historical.found||'isolated' in historical)result=historical;
    }
    if(result.found||data.action==='ISOLATE_TEST'||!this.routes||data.reserveLocal!==true)return result;
    // An enabled Logistics merchant remains remote even when import has not run
    // yet, and an orphaned or foreign order never authorizes local dispatch.
    if(await this.deliveryService.hasAnyIfoodDelivery(data.orderId,data.merchantId))return {found:false,linked:true};
    const key=routingKey('IFOOD',data.orderId,data.merchantId);
    let claim=await this.routes.read(key);
    if(!claim){
      const route=await this.deliveryService.ifoodMerchantRouting(data.merchantId);
      if(route.state!=='NOT_LINKED'&&route.state!=='DISABLED')return {found:false,linked:true};
      claim=await this.routes.claim(key,'OWN',data.restaurantId,route.state);
    }
    if(claim.owner!=='OWN'||!sameCompanyId(claim.restaurantId,data.restaurantId)||
       await this.deliveryService.hasAnyIfoodDelivery(data.orderId,data.merchantId))return {found:false,linked:true};
    return {found:false,linked:false,localOwner:true,restaurantId:data.restaurantId,
      merchantId:data.merchantId,orderId:data.orderId};
  }

  async createDelivery(data: MenuFlowDeliveryDto) {
    const existing = await this.deliveries.findOneBy({
      menuFlowOrderId: data.orderId,
    } as any);
    if (existing) {
      if(!sameCompanyId(existing.menuFlowCompanyId,data.restaurantId))throw new ConflictException('Pedido vinculado a outro estabelecimento.');
      return {
        accepted: true,
        created: false,
        delivery: DeliveryResult.fromEntity(existing),
      };
    }

    let establishment:UserEntity|null|undefined;
    if(this.routes){
      const key=routingKey('MENU_FLOW',data.orderId);
      let claim=await this.routes.read(key);
      if(claim&&!sameCompanyId(claim.restaurantId,data.restaurantId))throw new ConflictException('Reserva vinculada a outra loja.');
      if(claim?.owner==='OWN')return this.localReceipt(data.restaurantId,data.orderId,claim.reason);
      const b=await this.binding(data.restaurantId);
      if(b.state==='UNKNOWN')throw new ConflictException('Vínculo Rappidex indisponível ou divergente. Não transfira o pedido.');
      if(!claim){
        claim=await this.routes.claim(key,b.state==='ENABLED'?'RAPPIDEX':'OWN',data.restaurantId,b.state);
      }
      if(!sameCompanyId(claim.restaurantId,data.restaurantId))throw new ConflictException('Reserva vinculada a outra loja.');
      if(claim.owner==='OWN')return this.localReceipt(data.restaurantId,data.orderId,claim.reason);
      if(b.state!=='ENABLED')throw new ConflictException('Pedido reservado à Rappidex. Regularize o vínculo antes de transferir.');
      establishment=b.company;
    }else establishment=await this.users.findOne({
      where:{menuFlowCompanyId:data.restaurantId} as any,
    });

    if (!establishment) {
      return {
        accepted: false,
        created: false,
        reason: 'NOT_LINKED',
        message: 'Nenhuma empresa Rappidex está vinculada a este ID do Menu Flow.',
      };
    }

    if (!establishment.menuFlowEnabled) {
      return {
        accepted: false,
        created: false,
        reason: 'INTEGRATION_DISABLED',
        message: 'A integração Menu Flow está desativada para esta empresa na Rappidex.',
      };
    }

    if (!establishment.isActive || establishment.blocked) {
      return {
        accepted: false,
        created: false,
        reason: 'COMPANY_INACTIVE',
        message: 'A empresa vinculada está inativa ou bloqueada na Rappidex.',
      };
    }

    if (
      ![UserType.SHOPKEEPER, UserType.SHOPKEEPERADMIN].includes(
        establishment.type,
      )
    ) {
      return {
        accepted: false,
        created: false,
        reason: 'INVALID_COMPANY',
        message: 'O ID Menu Flow foi vinculado a um usuário que não é estabelecimento.',
      };
    }

    if (!establishment.cityId) {
      return {
        accepted: false,
        created: false,
        reason: 'COMPANY_WITHOUT_CITY',
        message: 'A empresa Rappidex vinculada precisa ter uma cidade configurada.',
      };
    }

    const address = data.address || {};
    const streetLine = [address.street, address.number].filter(Boolean).join(', ');
    const fullAddress = [
      streetLine,
      address.complement ? `Complemento: ${address.complement}` : null,
      address.neighborhood ? `Bairro: ${address.neighborhood}` : null,
      [address.city, address.state].filter(Boolean).join(' - ') || null,
      address.zipCode ? `CEP ${address.zipCode}` : null,
      address.reference ? `Referência: ${address.reference}` : null,
    ]
      .filter(Boolean)
      .join(' · ');

    const itemObservation = (data.items || [])
      .filter((item) => item.observation)
      .map((item) => `${item.productName}: ${item.observation}`)
      .join(' | ');

    const observation = [
      `Pedido do Menu Flow #${data.orderNumber}`,
      itemObservation || null,
      data.needsChange && data.changeForCents
        ? `Troco para R$ ${(data.changeForCents / 100).toFixed(2).replace('.', ',')}`
        : data.paymentMethod === 'CASH'
          ? 'Troco: não precisa'
          : null,
    ]
      .filter(Boolean)
      .join(' | ');

    try {
      const created = await this.deliveryService.createDelivery(
        {
          clientName: data.customerName,
          clientPhone: this.normalizeClientPhone(data.customerPhone),
          clientLocation: fullAddress || streetLine || undefined,
          clientAddress: fullAddress || streetLine || undefined,
          addressComplement: address.complement || undefined,
          addressReference: address.reference || undefined,
          addressNeighborhood: address.neighborhood || undefined,
          addressCity: address.city || undefined,
          addressState: address.state || undefined,
          addressZipCode: address.zipCode || undefined,
          addressLatitude: this.optionalNumber(address.latitude),
          addressLongitude: this.optionalNumber(address.longitude),
          addressMapsUrl: address.mapUrl || address.mapsUrl || undefined,
          status: StatusDelivery.AWAITING_RELEASE,
          value: (data.totalCents / 100).toFixed(2),
          payment: this.mapPayment(data.paymentMethod),
          soda: 'NÃO',
          observation,
        },
        {
          id: establishment.id,
          phone: establishment.phone || '',
          user: establishment.user,
          type: establishment.type,
          permission: establishment.permission,
          cityId: establishment.cityId,
        },
        {
          skipCreditConsumption: true,
          menuFlow: {
            orderId: data.orderId,
            orderNumber: data.orderNumber,
            companyId: data.restaurantId,
            restaurantName: data.restaurantName,
            subtotalCents: data.subtotalCents,
            deliveryFeeCents: data.deliveryFeeCents,
            serviceFeeCents: data.customerServiceFeeCents,
            discountCents: data.discountCents,
            totalCents: data.totalCents,
            paymentMethod: data.paymentMethod,
            needsChange: data.needsChange,
            changeForCents: data.changeForCents,
            expectedChangeCents: data.expectedChangeCents,
            items: data.items,
          },
        },
      );

      this.logger.log(
        `Menu Flow -> Rappidex criado orderId=${data.orderId} orderNumber=${data.orderNumber} deliveryId=${created.id} companyId=${establishment.id} status=${StatusDelivery.AWAITING_RELEASE}`,
      );

      return { accepted: true, created: true, delivery: created };
    } catch (error: any) {
      if (error?.code === 11000 || error?.codeName === 'DuplicateKey') {
        const duplicated = await this.deliveries.findOneBy({
          menuFlowOrderId: data.orderId,
        } as any);
        if (duplicated) {
          if(!sameCompanyId(duplicated.menuFlowCompanyId,data.restaurantId))throw new ConflictException('Pedido vinculado a outro estabelecimento.');
          return {
            accepted: true,
            created: false,
            delivery: DeliveryResult.fromEntity(duplicated),
          };
        }
      }
      throw error;
    }
  }

  private async findMenuFlowDelivery(identifier: string) {
    return await this.deliveries.findOneBy({ source: 'MENU_FLOW', id: identifier } as any)
      || await this.deliveries.findOneBy({ source: 'MENU_FLOW', menuFlowOrderId: identifier } as any);
  }

  async releaseDelivery(identifier: string) {
    const delivery = await this.findMenuFlowDelivery(identifier);
    if (!delivery) return { found: false, released: false };
    if (delivery.status !== StatusDelivery.AWAITING_RELEASE) return { found: true, released: false, delivery: DeliveryResult.fromEntity(delivery) };
    const company = await this.users.findOneBy({ id: delivery.establishment?.id } as any);
    if (!company || !company.isActive || company.blocked || !company.menuFlowEnabled || !sameCompanyId(company.menuFlowCompanyId,delivery.menuFlowCompanyId)) throw new ConflictException('Vínculo Menu Flow inativo ou inválido.');
    try {
      const updated = await this.deliveryService.releaseDelivery(delivery.id, { id: company.id, phone: company.phone || '', user: company.user, type: company.type, permission: company.permission, cityId: company.cityId });
      return { found: true, released: true, delivery: updated };
    } catch (error) {
      const current = await this.findMenuFlowDelivery(identifier);
      if (current && current.status !== StatusDelivery.AWAITING_RELEASE) return { found: true, released: false, delivery: DeliveryResult.fromEntity(current) };
      throw error;
    }
  }

  async cancelDelivery(menuFlowOrderId: string) {
    const delivery = await this.findMenuFlowDelivery(menuFlowOrderId);
    if (!delivery) return { found: false, cancelled: false };
    if (delivery.status === StatusDelivery.CANCELED) {
      return { found: true, cancelled: true, deliveryId: delivery.id };
    }
    if (delivery.status === StatusDelivery.FINISHED) {
      return {
        found: true,
        cancelled: false,
        finished: true,
        deliveryId: delivery.id,
      };
    }

    if (delivery.motoboy?.id || ![StatusDelivery.AWAITING_RELEASE, StatusDelivery.PENDING].includes(delivery.status)) return { found: true, cancelled: false, locked: true, status: delivery.status };
    const now = addHours(new Date(), -3);
    const result = await this.deliveries.updateOne({ id: delivery.id, source: 'MENU_FLOW', status: delivery.status, isActive: true, motoboy: null, motoboyId: null, deliveryManId: null, assignedTo: null, courierId: null } as any, { $set: { status: StatusDelivery.CANCELED, isActive: false, finishedAt: now, canceledAt: now, updatedAt: now, menuFlowSyncPending: true } } as any);
    if (!result.matchedCount) {
      const current = await this.findMenuFlowDelivery(menuFlowOrderId);
      if (current?.status === StatusDelivery.CANCELED) return { found: true, cancelled: true, deliveryId: current.id };
      return { found: Boolean(current), cancelled: false, locked: true, status: current?.status };
    }
    const updated = await this.deliveries.findOneByOrFail({ id: delivery.id });
    this.statusSync.queueDelivery(updated.id);
    this.logger.log(
      `Menu Flow -> Rappidex cancelado orderId=${menuFlowOrderId} deliveryId=${updated.id}`,
    );
    return { found: true, cancelled: true, deliveryId: updated.id };
  }

  private normalizeClientPhone(value: string) {
    let digits = String(value || '').replace(/\D/g, '');
    if (digits.startsWith('0')) digits = digits.slice(1);
    if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
      digits = digits.slice(2);
    }
    return digits;
  }

  private mapPayment(method: string): PaymentType {
    if (method === 'PIX') return PaymentType.PIX;
    if (method === 'CASH') return PaymentType.DINHEIRO;
    return PaymentType.CARTAO;
  }

  private optionalNumber(value?: string) {
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
}
