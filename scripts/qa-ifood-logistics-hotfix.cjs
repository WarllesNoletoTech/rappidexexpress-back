// Executes real transpiled services with mocked dependencies. No DB or HTTP.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname,'../src');
const decorator = () => () => {};
class HttpError extends Error {}
const common = {Injectable:decorator,Inject:decorator,Optional:decorator,forwardRef:x=>x,Logger:class{log(){} warn(){} error(){}},BadRequestException:HttpError,ConflictException:HttpError,ForbiddenException:HttpError,InternalServerErrorException:HttpError,UnauthorizedException:HttpError};
const load = (file, deps={}) => {
  const source=fs.readFileSync(file,'utf8');
  const result=ts.transpileModule(source,{reportDiagnostics:true,compilerOptions:{target:ts.ScriptTarget.ES2021,module:ts.ModuleKind.CommonJS,experimentalDecorators:true,emitDecoratorMetadata:false}});
  assert.equal(result.diagnostics.filter(d=>d.category===ts.DiagnosticCategory.Error).length,0,file);
  const exports={};
  vm.runInNewContext(result.outputText,{exports,require:id=>deps[id]||{},console,setTimeout,clearTimeout,setInterval,clearInterval,Date,Number,String,Boolean,Map,Set,Object,Array,Promise,Error,Math},{filename:file});
  return exports;
};
const enums=load(path.join(root,'shared/constants/enums.constants.ts'));
const S=enums.StatusDelivery;
const commonDeps={'@nestjs/common':common,'@nestjs/typeorm':{InjectRepository:decorator},'../shared/constants/enums.constants':enums,'../../shared/constants/enums.constants':enums,'date-fns':{addHours:(d,n)=>new Date(d.getTime()+n*3600000)},'./dto':{DeliveryResult:{fromEntity:d=>d}},'uuid':{v4:()=> 'uuid'}};
const {DeliveryService}=load(path.join(root,'delivery/delivery.service.ts'),commonDeps);
const {IfoodWebhookService}=load(path.join(root,'ifood/ifood-webhook.service.ts'),commonDeps);
const {IfoodEventService}=load(path.join(root,'ifood/ifood-event.service.ts'),commonDeps);
const {RegionsService}=load(path.join(root,'regions/regions.service.ts'),commonDeps);
function fixture(status,fields={}){
 const row={id:'d',ifoodOrderId:'o',ifoodMerchantId:'m',isActive:true,status,establishment:{id:'store',cityId:'city'},...fields};
 let refunds=0, emitted=0;
 const repo={findOne:async()=>({...row}),findOneByOrFail:async()=>({...row}),updateOne:async(filter,op)=>{
   if(filter.status!==undefined&&row.status!==filter.status)return {matchedCount:0,modifiedCount:0};
   if(filter.isActive!==undefined&&row.isActive!==filter.isActive)return {matchedCount:0,modifiedCount:0};
   Object.assign(row,op.$set);return {matchedCount:1,modifiedCount:1};
 }};
 const service=new DeliveryService({},repo,{}, {}, {emitDeliveryUpdated:()=>emitted++}, {}, {}, {findByIfoodOrderId:async()=>({deliveryId:'d'})}, {refundCreditForOrder:async()=>refunds++}, {});
 return {row,service,stats:()=>({refunds,emitted})};
}
const valid={motoboy:{id:'driver'},onCoursedAt:new Date(),arrivedAtStoreAt:new Date(),collectedAt:new Date(),arrivedAtDestinationAt:new Date(),feeResolutionStatus:'FIXED',motoboyDeliveryFee:7,establishmentDeliveryCharge:10};
test('CON pendente não finaliza nem atribui',async()=>{const {row,service}=fixture(S.PENDING);await service.finishDeliveryFromIfood('o',{code:'CON'});assert.equal(row.status,S.PENDING);assert.equal(row.motoboy,undefined);assert.equal(row.ifoodStatus,'CON');});
test('CON após coleta mas antes do destino não finaliza',async()=>{const {row,service}=fixture(S.COLLECTED,valid);await service.finishDeliveryFromIfood('o',{code:'CON'});assert.equal(row.status,S.COLLECTED);});
test('CON no destino com etapas e repasse confirma sem mudar tarifa',async()=>{const {row,service}=fixture(S.AWAITING_CODE,valid);await service.finishDeliveryFromIfood('o',{code:'CON'});assert.equal(row.status,S.FINISHED);assert.equal(row.motoboyDeliveryFee,7);});
test('CON sem repasse ou acima da cobrança não finaliza',async()=>{for(const fee of [undefined,11]){const {row,service}=fixture(S.ARRIVED_AT_DESTINATION,{...valid,motoboyDeliveryFee:fee});await service.finishDeliveryFromIfood('o',{code:'CON'});assert.equal(row.status,S.ARRIVED_AT_DESTINATION);}});
test('CAN permanece cancelado e não estorna duas vezes em replay sequencial',async()=>{const {row,service,stats}=fixture(S.PENDING);await service.cancelDeliveryFromIfood('o',{code:'CAN'});await service.cancelDeliveryFromIfood('o',{code:'CAN'});await service.finishDeliveryFromIfood('o',{code:'CON'});assert.equal(row.status,S.CANCELED);assert.equal(row.isActive,false);assert.equal(stats().refunds,1);});
test('evento recebido é persistido via upsert antes de processamento',async()=>{let call;const events=new IfoodEventService({updateOne:async(...a)=>{call=a}});await events.receive({id:'evt',orderId:'o',code:'CAN'},'POLLING');assert.equal(call[0].eventId,'evt');assert.equal(call[1].$setOnInsert.processingPending,true);assert.equal(call[2].upsert,true);});
test('fila não marca evento com exceção como concluído e tenta novamente',async()=>{let done=[],count=0;const worker=new IfoodWebhookService({pendingProcessing:async()=>[{eventId:'e',orderId:'o',code:'CAN'}],completeProcessing:async id=>done.push(id)}, {importFromEvents:async()=>{},isEligibleImportEvent:()=>false}, {updateExternalIfoodStatus:async()=>{},cancelDeliveryFromIfood:async()=>{if(++count===1)throw new Error('DB')}});await worker.drain();assert.equal(done.length,0);await worker.drain();assert.equal(done[0],'e');});
test('tarifa fixa preserva valor líquido, inválida fica pendente',()=>{const svc=new RegionsService();const result=svc.calculate({feeMode:'fixed',deliveryValue:'7,00',deliveryFeeValue:10},{});assert.equal(result.motoboyDeliveryFee,7);assert.equal(result.establishmentDeliveryCharge,10);assert.equal(svc.calculate({feeMode:'fixed',deliveryValue:'11',deliveryFeeValue:10},{},undefined,true).feeResolutionStatus,'PENDING');});
