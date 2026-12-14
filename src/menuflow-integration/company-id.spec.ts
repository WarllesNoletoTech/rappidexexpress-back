import {canonicalCompanyId,companyIdQuery,sameCompanyId} from './company-id';
describe('Menu Flow company ID',()=>{
  it('normalizes valid ids and rejects other data and regex metacharacters',()=>{
    expect(canonicalCompanyId(' AAAAAAAAAAAAAAAAAAAAAAAA ')).toBe('a'.repeat(24));
    for(const value of [undefined,null,{},'a.*','a'.repeat(23),'g'.repeat(24)])expect(companyIdQuery(value)).toBeNull();
    expect(companyIdQuery('A'.repeat(24))).toEqual({$regex:'^'+'a'.repeat(24)+'
  });
});
,$options:'i'});
    expect(sameCompanyId('A'.repeat(24),'a'.repeat(24))).toBe(true);
    expect(sameCompanyId('a'.repeat(24),'b'.repeat(24))).toBe(false);
    expect(sameCompanyId(null,null)).toBe(false);
  });
});
