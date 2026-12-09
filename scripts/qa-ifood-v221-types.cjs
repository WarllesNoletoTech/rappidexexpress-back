// Isolated semantic TypeScript regression for the exact TS2339 in Heroku.
// Extracts return expressions and checks the actual workflow condition, not just syntax.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const ts=require('typescript');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
test('movement response contract compiles without nonexistent accepted field',()=>{
  const base=path.resolve(__dirname,'../src');
  const ast=rel=>{const file=path.join(base,rel);return ts.createSourceFile(file,fs.readFileSync(file,'utf8'),ts.ScriptTarget.ES2021,true)};
  const methods=(tree,name)=>{let found;function walk(n){if(ts.isMethodDeclaration(n)&&n.name.getText(tree)===name)found=n;ts.forEachChild(n,walk)}walk(tree);assert.ok(found,name);return found};
  const orderTree=ast('ifood/ifood-orders.service.ts');
  const returns=name=>{let expr;function walk(n){if(ts.isReturnStatement(n)&&n.expression&&ts.isObjectLiteralExpression(n.expression))expr=n.expression.getText(orderTree);ts.forEachChild(n,walk)}walk(methods(orderTree,name));assert.ok(expr,name);return expr};
  const deliveryTree=ast('delivery/delivery.service.ts');
  let condition;function walk(n){if(ts.isIfStatement(n)&&n.expression.getText(deliveryTree).includes('includes(response?.httpStatus)'))condition=n.expression.getText(deliveryTree);ts.forEachChild(n,walk)}walk(methods(deliveryTree,'advanceIfoodWorkflow'));assert.ok(condition);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ifood-ts-'));const file=path.join(dir,'contract.ts');
  try{
    fs.writeFileSync(file,`function assignDriver(orderId:string,response:{status:number}) {return ${returns('assignDriver')};}\nfunction movement(orderId:string,response:{status:number}) {return ${returns('postLogisticsWithoutBody')};}\nfunction acknowledge(response:ReturnType<typeof assignDriver>|ReturnType<typeof movement>){return ${condition};}\n`);
    const program=ts.createProgram([file],{target:ts.ScriptTarget.ES2021,noEmit:true,strict:true,types:[],skipLibCheck:true});
    const diagnostics=ts.getPreEmitDiagnostics(program);assert.deepEqual(diagnostics.map(d=>ts.flattenDiagnosticMessageText(d.messageText,'\n')),[]);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
