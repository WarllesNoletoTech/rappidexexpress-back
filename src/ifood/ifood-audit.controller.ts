import { Controller, Get, Param, Query, UseGuards, ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { JwtAuthGuard } from '../authenticator/guards/jwt-auth.guard';
import { User } from '../shared/decorators';
import { UserRequest } from '../shared/interfaces';
import { UserType, StatusDelivery } from '../shared/constants/enums.constants';
import { DeliveryEntity, UserEntity, IfoodEventEntity, IfoodCreditHistoryEntity, IfoodOrderLinkEntity } from '../database/entities';
import { auditCreditBalance, auditDelivery } from './ifood-audit';

const LIMIT=100;
function pageNumber(value?:string) {
  const n=Number(value??1);
  if (!Number.isSafeInteger(n)||n<1||n>10000) throw new BadRequestException('Página inválida.');
  return n;
}
@UseGuards(JwtAuthGuard)
@Controller('ifood/audit')
export class IfoodAuditController {
  constructor(
    @InjectRepository(UserEntity) private readonly users:MongoRepository<UserEntity>,
    @InjectRepository(DeliveryEntity) private readonly deliveries:MongoRepository<DeliveryEntity>,
    @InjectRepository(IfoodEventEntity) private readonly events:MongoRepository<IfoodEventEntity>,
    @InjectRepository(IfoodCreditHistoryEntity) private readonly credits:MongoRepository<IfoodCreditHistoryEntity>,
    @InjectRepository(IfoodOrderLinkEntity) private readonly links:MongoRepository<IfoodOrderLinkEntity>,
  ) {}
  private authorize(user:UserRequest) {
    if (user?.type!==UserType.SUPERADMIN) throw new ForbiddenException('Exclusivo do Super Admin.');
  }
  @Get('companies')
  async companies(@User() user:UserRequest,@Query('page') page?:string) {
    this.authorize(user);const p=pageNumber(page);
    const rows=await this.users.find({where:{type:{$in:[UserType.SHOPKEEPER,UserType.SHOPKEEPERADMIN]},$or:[{useIfoodIntegration:true},{ifoodMerchantId:{$exists:true,$nin:['',null]}},{'ifoodMerchants.0':{$exists:true}},{ifoodOrdersUsed:{$gt:0}},{ifoodOrdersReleased:{$gt:0}}]} as any,order:{name:'ASC',id:'ASC'},skip:(p-1)*LIMIT,take:LIMIT+1});
    return {page:p,hasMore:rows.length>LIMIT,companies:rows.slice(0,LIMIT).map(c=>({id:c.id,name:c.name,active:c.isActive,enabled:c.useIfoodIntegration,...auditCreditBalance(c)}))};
  }
  @Get('pending-events')
  async pendingEvents(@User() user:UserRequest,@Query('page') page?:string) {
    this.authorize(user);const p=pageNumber(page);
    const rows=await this.events.find({where:{$or:[{processingPending:true},{acknowledged:false},{importResolved:{$ne:true},$or:[{code:{$in:['CFM','CONFIRMED','DSP','RTP']}},{fullCode:{$in:['CONFIRMED','DISPATCHED','READY_TO_PICKUP']}}]}]} as any,order:{processedAt:'ASC',eventId:'ASC'},skip:(p-1)*LIMIT,take:LIMIT+1});
    return {page:p,hasMore:rows.length>LIMIT,events:rows.slice(0,LIMIT).map(e=>({eventId:e.eventId,orderId:e.orderId,merchantId:e.merchantId,code:e.fullCode||e.code,processedAt:e.processedAt,pending:!!e.processingPending,acknowledged:!!e.acknowledged,importUnresolved:e.importResolved!==true&&(['CFM','CONFIRMED','DSP','RTP'].includes(e.code)||['CONFIRMED','DISPATCHED','READY_TO_PICKUP'].includes(e.fullCode))}))};
  }
  @Get('company/:id/credits')
  async creditHistory(@User() user:UserRequest,@Param('id') id:string,@Query('page') page?:string) {
    this.authorize(user);const p=pageNumber(page);
    const c=await this.users.findOneBy({id});
    if(!c||![UserType.SHOPKEEPER,UserType.SHOPKEEPERADMIN].includes(c.type))throw new NotFoundException('Empresa não encontrada.');
    const rows=await this.credits.find({where:{companyId:id},order:{createdAt:'DESC',id:'ASC'},skip:(p-1)*LIMIT,take:LIMIT+1});
    return {page:p,hasMore:rows.length>LIMIT,rows:rows.slice(0,LIMIT).map(h=>({id:h.id,orderId:h.orderId,operation:h.operationType,amount:h.amount,released:h.releasedAfterOperation,used:h.usedAfterOperation,available:h.availableAfterOperation,createdAt:h.createdAt}))};
  }
  @Get('company/:id')
  async company(@User() user:UserRequest,@Param('id') id:string,@Query('page') page?:string,@Query('mode') mode?:string) {
    this.authorize(user);const p=pageNumber(page);
    if (mode&&mode!=='pending'&&mode!=='all') throw new BadRequestException('Filtro inválido.');
    const c=await this.users.findOneBy({id});
    if(!c||![UserType.SHOPKEEPER,UserType.SHOPKEEPERADMIN].includes(c.type))throw new NotFoundException('Empresa não encontrada.');
    const where:any={'establishment.id':id,ifoodOrderId:{$exists:true,$nin:['',null]}};
    if(mode==='pending')where.$or=[{ifoodDriverHandoffReview:true,status:{$nin:[StatusDelivery.FINISHED,StatusDelivery.CANCELED]}},{ifoodWorkflowAction:{$exists:true,$nin:['',null]}},{ifoodCancellationPending:true},{ifoodFinalizationPending:true},{ifoodCancellationRefundPending:true},{feeResolutionStatus:'PENDING',ifoodClosedWithoutDelivery:{$ne:true},ifoodLogisticsDetached:{$ne:true}},
      {status:StatusDelivery.FINISHED,manualFinishedAt:null,ifoodStatus:{$nin:['CON','CONCLUDED']}},
      {status:StatusDelivery.CANCELED,ifoodStatus:{$nin:['CAN','CANCELLED','CANCELED']},ifoodClosedWithoutDelivery:{$ne:true},ifoodLogisticsDetached:{$ne:true}},
      {status:{$ne:StatusDelivery.FINISHED},ifoodStatus:{$in:['CON','CONCLUDED']},ifoodClosedWithoutDelivery:{$ne:true}},
      {status:{$ne:StatusDelivery.CANCELED},ifoodStatus:{$in:['CAN','CANCELLED','CANCELED']}}];
    const deliveries=await this.deliveries.find({where,order:{createdAt:'DESC',id:'ASC'},skip:(p-1)*LIMIT,take:LIMIT+1});
    const rows=deliveries.slice(0,LIMIT);
    const orderIds=[...new Set(rows.map(d=>d.ifoodOrderId).filter((v):v is string=>!!v))];
    const consumed=new Set(c.ifoodCreditConsumedOrderIds||[]),refunded=new Set(c.ifoodCreditRefundedOrderIds||[]);
    // Bound marker inspection to the current page; do not pretend it covers all historical credits.
    const markers=[...new Set([...consumed,...refunded])].sort().slice((p-1)*LIMIT,p*LIMIT);
    const ids=[...new Set([...orderIds,...markers])];
    const [history,links,markerDeliveries]=ids.length?await Promise.all([
      this.credits.find({where:{companyId:id,orderId:{$in:ids}} as any,take:2001}),
      this.links.find({where:{shopkeeperId:id,ifoodOrderId:{$in:ids}} as any,take:1001}),
      this.deliveries.find({where:{'establishment.id':id,ifoodOrderId:{$in:markers}} as any,take:1001}),
    ]):[[],[],[]];
    const incomplete=history.length>2000||links.length>1000||markerDeliveries.length>1000;
    const audited=incomplete?[]:rows.map(d=>auditDelivery(d,history,links,consumed,refunded));
    const markerIssues=incomplete?[]:markers.flatMap(orderId=>{
      const issues:string[]=[];
      if(consumed.has(orderId)&&!history.some(h=>h.orderId===orderId&&h.operationType==='CONSUME'))issues.push('Consumo sem histórico');
      if(refunded.has(orderId)&&!history.some(h=>h.orderId===orderId&&h.operationType==='REFUND'))issues.push('Estorno sem histórico');
      if(!markerDeliveries.some(d=>d.ifoodOrderId===orderId)&&!refunded.has(orderId))issues.push('Crédito consumido sem entrega localizada');
      return issues.length?[{orderId,issues}]:[];
    });
    const completed=audited.filter(d=>d.finished&&d.charge!==null&&d.payout!==null);
    const total=(field:'charge'|'payout')=>completed.reduce((sum,d)=>sum+Math.round((d[field]??0)*100),0)/100;
    return {company:{id:c.id,name:c.name,...auditCreditBalance(c)},page:p,hasMore:deliveries.length>LIMIT||new Set([...consumed,...refunded]).size>p*LIMIT,incomplete,rows:audited,markerIssues,totals:{completed:completed.length,charge:total('charge'),payout:total('payout'),excluded:audited.filter(d=>d.finished).length-completed.length},generatedAt:new Date()};
  }
}
