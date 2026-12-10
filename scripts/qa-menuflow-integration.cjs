// Testes offline: dependências externas simuladas, código TS de produção executado.
const {test}=require('node:test');const assert=require('node:assert/strict');const path=require('node:path');const fs=require('node:fs');const Module=require('node:module');const ts=require('typescript');
const deco=()=>()=>{};class HttpError extends Error{};const common={Injectable:deco,Inject:deco,forwardRef:fn=>fn,Logger:class{log(){}warn(){}error(){}},ConflictException:HttpError,BadRequestException:HttpError,UnauthorizedException:HttpError,InternalServerErrorException:HttpError};
const base=path.resolve(__dirname,'../src');const old=Module._load;
Module._load=function(id,parent,isMain){
 if(id==='@nestjs/common')return common;if(id==='@nestjs/typeorm')return {InjectRepository:deco};if(id==='date-fns')return {addHours:(d,h)=>new Date(+d+h*3600000)};
 if(id==='mongodb')return {ObjectId:class {static isValid(v){return /^[a-f0-9]{24}$/i.test(v)} constructor(v){this.value=v} toString(){return this.value}}};
 if(id==='typeorm'||id==='bcryptjs'||id==='uuid')return {};
 if(id.endsWith('/database/entities'))return {UserEntity:class{},DeliveryEntity:class{}};
 if(id.endsWith('/delivery/delivery.service'))return {DeliveryService:class{}};
 if(id.endsWith('/delivery/dto'))return {DeliveryResult:{fromEntity:x=>x}};
 if(id==='./dto')return {UserResult:{fromEntity:x=>x}};
 if(id.endsWith('/ifood/ifood-import.service'))return {IfoodImportService:class{}};
 return old.call(this,id,parent,isMain);
};
Module._extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,experimentalDecorators:true,emitDecoratorMetadata:false}}).outputText,f);
const {MenuFlowIntegrationService}=require(base+'/menuflow-integration/menuflow-integration.service.ts');
const {MenuFlowStatusSyncService}=require(base+'/menuflow-integration/menuflow-status-sync.service.ts');
const {UserService}=require(base+'/user/user.service.ts');
const {StatusDelivery:S,UserType:U}=require(base+'/shared/constants/enums.constants.ts');
const {menuFlowMapLink}=require(path.resolve(__dirname,'../../rappidexexpress-front/src/shared/utils/menuFlowCard.ts'));
const id='a'.repeat(24), orderId='b'.repeat(24), map='https://www.google.com/maps/search/?api=1&query=-8.1,-50.2';
const store={id:'store',type:U.SHOPKEEPER,isActive:true,menuFlowEnabled:true,menuFlowCompanyId:id,cityId:'city',phone:'55',user:'store',permission:'none'};
function fixture(status=S.AWAITING_RELEASE){const row={id:'delivery',source:'MENU_FLOW',menuFlowCompanyId:id,menuFlowOrderId:orderId,status,isActive:true,establishment:{id:'store'}};let current=row;const calls=[];const users={findOne:async()=>store,findOneBy:async()=>store};const deliveries={findOneBy:async f=>current&&Object.entries(f).every(([k,v])=>current[k]===v)?current:null,findOneByOrFail:async()=>current,updateOne:async(f,u)=>{calls.push({f,u});if(current.status!==f.status||current.motoboy)return {matchedCount:0};Object.assign(current,u.$set);return {matchedCount:1}}};const service=new MenuFlowIntegrationService(users,deliveries,{createDelivery:async(...args)=>{calls.push(args);return row},releaseDelivery:async(deliveryId,actor)=>{calls.push({deliveryId,actor});row.status=S.PENDING;return row}}, {queueDelivery:x=>calls.push(x)});return {service,row,calls,remove:()=>{current=null}};}
test('create forwards address and actual GPS map, number and separate Menu Flow origin',async()=>{const f=fixture();f.remove();const result=await f.service.createDelivery({orderId,orderNumber:'Menu-0001',restaurantId:id,restaurantName:'Loja',customerName:'Cliente',customerPhone:'5594999999999',address:{street:'Rua A',number:'12',neighborhood:'Centro',city:'Redenção',state:'PA',mapUrl:map},totalCents:5000,paymentMethod:'PIX',items:[]});assert.equal(result.created,true);const [body,actor,options]=f.calls[0];assert.match(body.clientAddress,/Rua A, 12/);assert.equal(body.addressMapsUrl,map);assert.equal(body.status,S.AWAITING_RELEASE);assert.equal(options.menuFlow.orderNumber,'Menu-0001');assert.equal(options.skipCreditConsumption,true);assert.equal(actor.id,store.id)});
test('duplicate import is idempotent',async()=>{const f=fixture();const result=await f.service.createDelivery({orderId});assert.equal(result.created,false);assert.equal(f.calls.length,0)});
test('release by delivery ID and repeat by original order ID',async()=>{const f=fixture();assert.equal((await f.service.releaseDelivery('delivery')).released,true);assert.equal(f.row.status,S.PENDING);assert.equal((await f.service.releaseDelivery(orderId)).released,false);assert.equal(f.calls.filter(x=>x.deliveryId).length,1)});
test('non-Menu Flow delivery cannot be released or cancelled',async()=>{const f=fixture();f.row.source='IFOOD';assert.equal((await f.service.releaseDelivery('delivery')).found,false);assert.equal((await f.service.cancelDelivery(orderId)).found,false);assert.equal(f.calls.length,0)});
test('cancel accepts delivery ID and does not overwrite an assigned delivery',async()=>{const f=fixture();assert.equal((await f.service.cancelDelivery('delivery')).cancelled,true);assert.equal(f.row.status,S.CANCELED);assert.equal((await f.service.cancelDelivery(orderId)).cancelled,true);const assigned=fixture(S.ONCOURSE);assert.equal((await assigned.service.cancelDelivery(orderId)).locked,true);assert.equal(assigned.calls.length,0)});
test('callback converts Rappidex shifted time to UTC',async()=>{let body;const row={id:'delivery',source:'MENU_FLOW',menuFlowOrderId:orderId,status:S.ONCOURSE,updatedAt:new Date('2026-12-08T20:00:00Z')};const svc=new MenuFlowStatusSyncService({findOne:async()=>row,updateOne:async()=>{}},{get:()=>''});svc.request=async(_path,init)=>{body=JSON.parse(init.body)};await svc.syncDelivery('delivery');assert.equal(body.updatedAt,'2026-12-08T23:00:00.000Z');assert.equal(body.status,S.ONCOURSE)});
test('Menu Flow maps: valid URL, coordinates, missing GPS and unsafe URL',()=>{assert.equal(menuFlowMapLink(map),map);assert.equal(menuFlowMapLink(undefined,0,-50), 'https://www.google.com/maps/search/?api=1&query=0,-50');assert.equal(menuFlowMapLink('Rua A, 12'),null);assert.equal(menuFlowMapLink('javascript:alert(1)'),null);assert.equal(menuFlowMapLink('https://maps.app.goo.gl.evil.test/x'),null);assert.equal(menuFlowMapLink('https://www.google.com/maps?url=https://evil.test'),null);assert.equal(menuFlowMapLink(undefined,100,0),null)});
function linkFixture(){const admin={id:'admin',type:U.ADMIN,cityId:'city'}, company={...store,ifoodMerchantId:'KEEP',ifoodOrdersAvailable:12};const other={...store,id:'other',menuFlowCompanyId:'c'.repeat(24)};const rows=[admin,company,other];const repo={findOneBy:async f=>rows.find(x=>Object.entries(f).every(([k,v])=>x[k]===v)),updateOne:async(f,u)=>{const x=rows.find(x=>x.id===f.id);Object.assign(x,u.$set);for(const k of Object.keys(u.$unset||{}))delete x[k];return {matchedCount:1}}};return {admin,company,svc:new UserService(repo,{}, {}, {}, {})};}
test('saving Menu Flow link preserves iFood fields; disable and unlink',async()=>{const f=linkFixture();await f.svc.updateMenuFlowIntegration('store',{menuFlowEnabled:true,menuFlowCompanyId:'d'.repeat(24)},f.admin);assert.equal(f.company.menuFlowCompanyId,'d'.repeat(24));assert.equal(f.company.ifoodMerchantId,'KEEP');assert.equal(f.company.ifoodOrdersAvailable,12);await f.svc.updateMenuFlowIntegration('store',{menuFlowEnabled:false,menuFlowCompanyId:''},f.admin);assert.equal(f.company.menuFlowCompanyId,undefined);assert.equal(f.company.menuFlowEnabled,false)});
test('reject duplicate link, invalid ID and cross-city changes',async()=>{const f=linkFixture();await assert.rejects(f.svc.updateMenuFlowIntegration('store',{menuFlowEnabled:true,menuFlowCompanyId:'c'.repeat(24)},f.admin),/já está vinculado/);await assert.rejects(f.svc.updateMenuFlowIntegration('store',{menuFlowEnabled:true,menuFlowCompanyId:'abc'},f.admin),/ID válido/);f.admin.cityId='other-city';await assert.rejects(f.svc.updateMenuFlowIntegration('store',{menuFlowEnabled:false},f.admin),/outra cidade/)});

test('2.4.1: selector marks current blocks, not historical ones, and keeps other city users out',async()=>{
 const admin={id:'admin',type:U.ADMIN,cityId:'city'};
 const base={type:U.MOTOBOY,cityId:'city',isActive:true};
 const rows=[{...base,id:'unblocked',name:'A',blocked:false,blockedBySystem:true},{...base,id:'blocked',name:'B',blocked:true,blockedBySystem:true},{...base,id:'inactive',name:'C',isActive:false},{...base,id:'other',name:'D',cityId:'other'}];
 const svc=new UserService({findOneBy:async()=>admin,find:async()=>rows},{aggregate:()=>({toArray:async()=>[]}),find:async()=>[]},{},{},{});
 const result=await svc.findMotoboys(admin);
 assert.deepEqual(result.map(x=>[x.id,x.assignmentIssue,x.cityId]),[['unblocked','','city'],['blocked','Bloqueado','city'],['inactive','Cadastro inativo','city']]);
});
test('2.4.1: admin unblock keeps historical marker and selector immediately accepts rider',async()=>{
 const admin={id:'admin',type:U.ADMIN,cityId:'city'};
 const rider={id:'rider',name:'R',type:U.MOTOBOY,cityId:'city',isActive:true,blocked:true,blockedBySystem:true};
 const svc=new UserService({findOneBy:async q=>q.id==='admin'?admin:rider,find:async()=>[rider],updateOne:async(q,u)=>{Object.assign(rider,u.$set);return {matchedCount:1}}},{aggregate:()=>({toArray:async()=>[]}),find:async()=>[]},{},{},{});
 await svc.unblockUser('rider',admin);assert.equal(rider.blocked,false);assert.equal(rider.blockedBySystem,true);assert.equal((await svc.findMotoboys(admin))[0].assignmentIssue,'');
});
