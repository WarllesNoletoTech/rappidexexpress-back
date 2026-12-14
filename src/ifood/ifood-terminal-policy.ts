// Terminal order state and actual local courier work are different facts.
// Keep this policy independent of the transport and database.
export function terminalCode(value:unknown):'CONCLUDED'|'CANCELLED'|null {
  const s=String(value??'').trim().toUpperCase();
  return s==='CON'||s==='CONCLUDED'?'CONCLUDED':
    ['CAN','CANCELLED','CANCELED'].includes(s)?'CANCELLED':null;
}

const movementFields=['onCoursedAt','arrivedAtStoreAt','collectedAt','arrivedAtDestinationAt','finishedAt',
  'ifoodCodeVerifiedAt','ifoodAssignDriverSynced','ifoodGoingToOriginSynced','ifoodArrivedAtOriginSynced',
  'ifoodDispatchSynced','ifoodArrivedAtDestinationSynced','ifoodOperationallyReleased',
  'ifoodCancellationRefundPending','ifoodWorkflowAction','ifoodWorkflowActionState'] as const;
export function canArchiveExternallyConcluded(row:any,now:Date) {
  return row?.isActive===true && ['AGUARDANDO_LIBERACAO','PENDENTE'].includes(row.status) &&
    !!row.ifoodOrderId && !!row.ifoodMerchantId && !row.menuFlowOrderId && row.source!=='MENU_FLOW' &&
    !row.ifoodLogisticsDetached && !row.ifoodClosedWithoutDelivery &&
    !row.motoboy && !row.motoboyId && !row.deliveryManId && !row.assignedTo && !row.courierId &&
    !movementFields.some(field=>Boolean(row[field])) &&
    !row.ifoodFinalizationPending &&
    !['ADR','ASSIGN_DRIVER','GTO','GOING_TO_ORIGIN','AAO','ARRIVED_AT_ORIGIN','CLT','COLLECTED','AAD','ARRIVED_AT_DESTINATION',
      'DDCR','DELIVERY_DROP_CODE_REQUESTED'].includes(String(row.ifoodStatus??'').toUpperCase()) &&
    terminalCode(row.ifoodStatus)!=='CANCELLED' &&
    (!row.ifoodWorkflowLeaseUntil || new Date(row.ifoodWorkflowLeaseUntil).getTime()<=now.getTime());
}

export function verifiedTerminalEvidence(events:any[],merchantId:string,orderId:string) {
  const verified=events.filter(e=>e.orderId===orderId&&e.merchantId===merchantId&&
    ['POLLING','WEBHOOK_VERIFIED'].includes(e.verifiedSource)&&
    Number.isFinite(Date.parse(e.createdAt||''))&&terminalCode(e.fullCode||e.code));
  if(new Set(verified.map(e=>terminalCode(e.fullCode||e.code))).size>1)return {conflict:true,event:undefined};
  return {conflict:false,event:verified.sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt))[0]};
}
export function hasVerifiedCourierMovement(events:any[],merchantId:string,orderId:string) {
  return events.some(e=>e.orderId===orderId&&e.merchantId===merchantId&&
    ['POLLING','WEBHOOK_VERIFIED'].includes(e.verifiedSource)&&
    [e.code,e.fullCode].some(c=>['ADR','ASSIGN_DRIVER','GTO','GOING_TO_ORIGIN','AAO','ARRIVED_AT_ORIGIN',
      'CLT','COLLECTED','AAD','ARRIVED_AT_DESTINATION','DDCR','DELIVERY_DROP_CODE_REQUESTED'].includes(c)));
}
