import { canArchiveExternallyConcluded,hasVerifiedCourierMovement,terminalCode,verifiedTerminalEvidence } from './ifood-terminal-policy';
const now=new Date('2026-12-14T12:00:00Z');
const row={ifoodOrderId:'o',ifoodMerchantId:'m',isActive:true,status:'AGUARDANDO_LIBERACAO',motoboy:null};
const event={orderId:'o',merchantId:'m',verifiedSource:'POLLING',createdAt:now.toISOString(),code:'CON'};
describe('terminal iFood evidence',()=>{
  it('closes only waiting or free unassigned native orders',()=>{
    expect(canArchiveExternallyConcluded(row,now)).toBe(true);
    expect(canArchiveExternallyConcluded({...row,status:'PENDENTE'},now)).toBe(true);
    for(const patch of [{isActive:false},{source:'MENU_FLOW'},{menuFlowOrderId:'x'},{status:'ACAMINHO'},{motoboy:{id:'x'}},
      {motoboyId:'x'},{ifoodStatus:'CANCELLED'},{ifoodAssignDriverSynced:true},{ifoodWorkflowAction:'assignDriver'},
      {ifoodWorkflowActionState:'UNCERTAIN'},{ifoodFinalizationPending:true},{ifoodCancellationRefundPending:true},
      {collectedAt:now},{ifoodWorkflowLeaseUntil:new Date(now.getTime()+1000)}])
      expect(canArchiveExternallyConcluded({...row,...patch},now)).toBe(false);
  });
  it('recognizes event codes but does not trust other stores, unverified events, or invalid dates',()=>{
    expect(terminalCode('CON')).toBe('CONCLUDED');
    expect(terminalCode('CAN')).toBe('CANCELLED');
    expect(terminalCode('DSP')).toBeNull();
    for(const patch of [{merchantId:'other'},{orderId:'other'},{verifiedSource:'legacy'},{createdAt:'invalid'}])
      expect(verifiedTerminalEvidence([{...event,...patch}],'m','o').event).toBeUndefined();
    expect(verifiedTerminalEvidence([event],'m','o').event).toEqual(event);
  });
  it('does not guess when conclusion and cancellation conflict',()=>{
    expect(verifiedTerminalEvidence([event,{...event,code:'CAN'}],'m','o').conflict).toBe(true);
  });
  it('does not treat generic dispatch as proof of courier movement',()=>{
    expect(hasVerifiedCourierMovement([{...event,code:'DSP'}],'m','o')).toBe(false);
    expect(hasVerifiedCourierMovement([{...event,code:'ADR'}],'m','o')).toBe(true);
    expect(hasVerifiedCourierMovement([{...event,code:'ADR',merchantId:'other'}],'m','o')).toBe(false);
  });
});