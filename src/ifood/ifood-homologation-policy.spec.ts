import {isOfficialTestOrder} from './ifood-homologation-policy';
describe('official iFood test flags',()=>{
  it('supports PDV and Logistics flag names without inferring from customer data',()=>{
    expect(isOfficialTestOrder({test:true})).toBe(true);
    expect(isOfficialTestOrder({isTest:true})).toBe(true);
    expect(isOfficialTestOrder({test:false,isTest:false,customer:{name:'PEDIDO DE TESTE'}})).toBe(false);
  });
});
