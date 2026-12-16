import { StatusDelivery } from '../shared/constants/enums.constants';

// Read-only audit. Never repairs a financial snapshot or advances an order.
export function auditCreditBalance(company: {ifoodOrdersReleased?:number; ifoodOrdersUsed?:number; ifoodOrdersAvailable?:number}) {
  const released=company.ifoodOrdersReleased ?? 0, used=company.ifoodOrdersUsed ?? 0, available=company.ifoodOrdersAvailable ?? 0;
  return {released,used,available,consistent:[released,used,available].every(n=>Number.isSafeInteger(n)&&n>=0)&&released===used+available};
}
export interface AuditDelivery {
  id:string; ifoodOrderId?:string; ifoodMerchantId?:string; ifoodDisplayId?:string; status:string;
  ifoodDriverHandoffReview?:boolean;
  ifoodLocalConfirmedAt?:Date;
  ifoodClosedWithoutDelivery?:boolean; ifoodLogisticsDetached?:boolean;
  ifoodStatus?:string; ifoodWorkflowAction?:string; ifoodWorkflowActionState?:string;
  ifoodCancellationPending?:boolean; ifoodFinalizationPending?:boolean; ifoodCancellationRefundPending?:boolean;
  ifoodOperationallyReleased?:boolean; ifoodCodeVerifiedAt?:Date; ifoodCodeVerificationState?:string; ifoodWorkflowLastHttpStatus?:number; ifoodWorkflowLastOutcome?:string;
  feeResolutionStatus?:string; establishmentDeliveryCharge?:number; motoboyDeliveryFee?:number;
  motoboy?:{id?:string}; manualFinishedAt?:Date; createdAt?:Date;
}
export interface AuditCredit {orderId?:string; operationType:string; amount:number;}
export interface AuditLink {ifoodOrderId:string; merchantId:string; deliveryId:string;}
const money=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&Math.abs(v*100-Math.round(v*100))<1e-6;
export function auditDelivery(row:AuditDelivery, credits:AuditCredit[], links:AuditLink[], consumed:Set<string>, refunded:Set<string>) {
  const issues:string[]=[];
  const orderId=row.ifoodOrderId||'';
  const records=credits.filter(c=>c.orderId===orderId);
  const consumes=records.filter(c=>c.operationType==='CONSUME');
  const refunds=records.filter(c=>c.operationType==='REFUND');
  const hasConsume=consumed.has(orderId)||consumes.length>0;
  const hasRefund=refunded.has(orderId)||refunds.length>0;
  const matching=links.filter(l=>l.ifoodOrderId===orderId&&l.merchantId===row.ifoodMerchantId);
  if (!matching.some(l=>l.deliveryId===row.id)) issues.push('Vínculo ausente ou divergente');
  if (matching.length>1) issues.push('Vínculos duplicados');
  if (row.ifoodDriverHandoffReview&&![StatusDelivery.FINISHED,StatusDelivery.CANCELED].includes(row.status as StatusDelivery)) issues.push('Troca local de entregador registrada — identidade no iFood requer conferência');
  if (row.ifoodWorkflowAction) issues.push(`Ação externa pendente: ${row.ifoodWorkflowActionState||'sem confirmação'}`);
  if (row.ifoodCancellationPending) issues.push('Cancelamento pendente');
  if (row.ifoodFinalizationPending) issues.push(row.status===StatusDelivery.FINISHED && row.ifoodCodeVerificationState==='VERIFIED' ? 'Código validado e entrega finalizada no Rappidex — confirmação externa pendente' : row.ifoodOperationallyReleased ? 'Código validado — motoboy liberado; confirmação financeira pendente' : 'Finalização pendente' + (row.ifoodCodeVerificationState ? ` (${row.ifoodCodeVerificationState})` : ''));
  if (row.ifoodOperationallyReleased && !row.ifoodFinalizationPending && ![StatusDelivery.FINISHED,StatusDelivery.CANCELED].includes(row.status as StatusDelivery)) issues.push('Motoboy liberado — conclusão local exige revisão administrativa');
  if (row.ifoodFinalizationPending && row.ifoodCodeVerifiedAt && Date.now()-new Date(row.ifoodCodeVerifiedAt).getTime()>300000) issues.push('Confirmação final pendente há mais de 5 minutos');
  if ((row.ifoodWorkflowAction || row.ifoodWorkflowLastOutcome==='ASYNC_SUBMITTED') && row.ifoodWorkflowLastOutcome && ![StatusDelivery.FINISHED,StatusDelivery.CANCELED].includes(row.status as StatusDelivery)) issues.push(`Última resposta: ${row.ifoodWorkflowLastOutcome}${row.ifoodWorkflowLastHttpStatus ? ` (HTTP ${row.ifoodWorkflowLastHttpStatus})` : ''}`);
  if (row.ifoodCancellationRefundPending) issues.push('Estorno pendente');
  const external=String(row.ifoodStatus||'').toUpperCase();
  const canceled=row.status===StatusDelivery.CANCELED;
  const finished=row.status===StatusDelivery.FINISHED;
  const closedOutside=canceled&&row.ifoodClosedWithoutDelivery===true&&['CON','CONCLUDED'].includes(external);
  if ((!closedOutside&&!row.ifoodLogisticsDetached&&canceled&&!['CAN','CANCELLED','CANCELED'].includes(external))||(!canceled&&['CAN','CANCELLED','CANCELED'].includes(external))) issues.push('Divergência de cancelamento');
  if ((finished&&!['CON','CONCLUDED'].includes(external)&&!row.manualFinishedAt)||(!finished&&!closedOutside&&['CON','CONCLUDED'].includes(external))) issues.push('Divergência de conclusão');
  if (finished&&!row.motoboy?.id) issues.push('Finalizado sem motoboy');
  if (!hasConsume) issues.push('Consumo de crédito não localizado');
  if (hasRefund&&!hasConsume) issues.push('Estorno sem consumo localizado');
  if (hasRefund&&(!canceled||closedOutside)) issues.push('Estorno em entrega sem cancelamento confirmado');
  if (consumes.length>1||refunds.length>1||[...consumes,...refunds].some(c=>c.amount!==1)) issues.push('Histórico de crédito divergente');
  if ((consumed.has(orderId)&&!consumes.length)||(refunded.has(orderId)&&!refunds.length)) issues.push('Marcador sem histórico de crédito');
  if (canceled&&!closedOutside&&!row.ifoodLogisticsDetached&&hasConsume&&!hasRefund) issues.push('Cancelado sem estorno localizado — conferir regra aplicável');
  const charge=row.establishmentDeliveryCharge, payout=row.motoboyDeliveryFee;
  const validFee=row.feeResolutionStatus!=='PENDING'&&money(charge)&&money(payout)&&payout<=charge;
  if (!validFee&&!closedOutside&&!row.ifoodLogisticsDetached) issues.push('Tarifa ou repasse pendente/inconsistente');
  return {id:row.id,orderId,displayId:row.ifoodDisplayId||orderId,merchantId:row.ifoodMerchantId||'',status:closedOutside?'CONCLUIDO_IFOOD_SEM_CORRIDA':row.status,externalStatus:external,action:row.ifoodWorkflowAction||'',createdAt:row.createdAt,issues,consumed:hasConsume,refunded:hasRefund,charge:validFee?charge:null,payout:validFee?payout:null,finished,manualFinished:!!row.manualFinishedAt,localConfirmation:!!row.ifoodLocalConfirmedAt};
}
