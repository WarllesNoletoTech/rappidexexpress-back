import { IfoodEventService } from './ifood-event.service';
describe('IfoodEventService replay',()=>{
  const event={id:'evt',orderId:'o',merchantId:'m',code:'CON',fullCode:'CONCLUDED',createdAt:'2026-12-14T12:00:00Z'};
  it('persiste a identidade e requalifica apenas registros antigos sem origem verificada',async()=>{
    const repo={updateOne:jest.fn().mockResolvedValueOnce({matchedCount:1}).mockResolvedValueOnce({matchedCount:1})};
    const service=new IfoodEventService(repo as any);
    await service.receive(event,'POLLING');
    expect(repo.updateOne.mock.calls[0][0]).toMatchObject({eventId:'evt',merchantId:'m',orderId:'o'});
    expect(repo.updateOne.mock.calls[1][0]).toMatchObject({eventId:'evt',merchantId:'m',orderId:'o',
      verifiedSource:{$nin:['POLLING','WEBHOOK_VERIFIED']}});
    expect(repo.updateOne.mock.calls[1][1].$set).toMatchObject({verifiedSource:'POLLING',processingPending:true,processingRetryAt:null});
  });
  it('não autoriza colisão de eventId entre pedidos',async()=>{
    const collision=Object.assign(new Error('duplicate'),{code:11000});
    const repo={updateOne:jest.fn().mockRejectedValue(collision),findOneBy:jest.fn().mockResolvedValue({...event,merchantId:'foreign'})};
    await expect(new IfoodEventService(repo as any).receive(event,'WEBHOOK_VERIFIED')).rejects.toThrow('duplicate');
  });
});