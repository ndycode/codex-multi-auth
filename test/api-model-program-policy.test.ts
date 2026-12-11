import {expect,it} from 'vitest';
import {ApiModelRuntime} from '../lib/runtime/api-model-runtime.js';
import type {ApiRouteCredential} from '../lib/api-route-store.js';
it.each(['fixture-model-a','fixture-model-b','other'])('scopes affirmative Daybreak policy for %s',async model=>{
 for(const incoming of ['daybreak_blue','daybreak_red','standard','none',undefined]) {
  let captured:Record<string,unknown>={};
  const runtime=new ApiModelRuntime(async(_url,init)=>{
   if(init?.method!=='POST')return Response.json({data:[{id:model}]});
   captured=JSON.parse(String(init.body));return Response.json({status:'completed',output:[]});
  });
  const route:ApiRouteCredential & {modelDaybreakPrograms:Record<string,string>}={id:'fixture',label:'fixture',kind:'psp',region:'us',apiKey:'fixture',enabled:true,priority:0,visibleModels:[model],modelDaybreakPrograms:{'fixture-model-a':'daybreak_red','fixture-model-b':'daybreak_red'}};
  const body={model:`psp/${model}`,input:'fixture',...(incoming===undefined?{}:{access_programs:{cyber:incoming,research:'keep'}})};
  const response=await runtime.request(body.model,body,[route]);
  expect(response.status).toBe(200);
  const expected=model!=='other'&&(incoming==='daybreak_blue'||incoming==='daybreak_red')?'daybreak_red':incoming;
  expect((captured.access_programs as Record<string,unknown>|undefined)?.cyber).toBe(expected);
  if(incoming!==undefined)expect((captured.access_programs as Record<string,unknown>).research).toBe('keep');
  expect(body.access_programs?.cyber).toBe(incoming);
  runtime.completeRequest(response,true);
 }
});

it('keeps the policy credential-local and absent-policy callers unchanged',async()=>{
 let captured:Record<string,unknown>={};
 const runtime=new ApiModelRuntime(async(_url,init)=>{
  if(init?.method!=='POST')return Response.json({data:[{id:'fixture-model-a'}]});
  captured=JSON.parse(String(init.body));return Response.json({status:'completed',output:[]});
 });
 const response=await runtime.request('api/fixture-model-a',{access_programs:{cyber:'daybreak_blue'}},[{id:'ordinary',label:'fixture',kind:'api',apiKey:'fixture',enabled:true,priority:0,visibleModels:['fixture-model-a']}]);
 expect(response.status).toBe(200);expect(captured.access_programs).toEqual({cyber:'daybreak_blue'});runtime.completeRequest(response,true);
});

it('re-evaluates the policy for each credential attempt',async()=>{
 const sent:Array<{auth:string;cyber:unknown}>=[];
 const runtime=new ApiModelRuntime(async(_url,init)=>{
  if(init?.method!=='POST')return Response.json({data:[{id:'fixture-model-a'}]});
  const auth=new Headers(init.headers).get('authorization')!;
  sent.push({auth,cyber:(JSON.parse(String(init.body)).access_programs as Record<string,unknown>).cyber});
  return auth==='Bearer mapped'?new Response('busy',{status:429}):Response.json({status:'completed',output:[]});
 });
 const base={label:'fixture',kind:'psp' as const,region:'us' as const,enabled:true,visibleModels:['fixture-model-a']};
 const routes:ApiRouteCredential[]=[
  {...base,id:'mapped',apiKey:'mapped',priority:0,modelDaybreakPrograms:{'fixture-model-a':'daybreak_red'}},
  {...base,id:'unmapped',apiKey:'unmapped',priority:1},
 ];
 const body={access_programs:{cyber:'daybreak_blue'}};
 const response=await runtime.request('psp/fixture-model-a',body,routes);
 expect(response.status).toBe(200);
 expect(body).toEqual({access_programs:{cyber:'daybreak_blue'}});
 expect(sent).toEqual([{auth:'Bearer mapped',cyber:'daybreak_red'},{auth:'Bearer unmapped',cyber:'daybreak_blue'}]);
 runtime.completeRequest(response,true);
});

it.each(['constructor','toString','hasOwnProperty'])('ignores inherited keys for model %s',async model=>{
 let captured:Record<string,unknown>={};
 const runtime=new ApiModelRuntime(async(_url,init)=>{
  if(init?.method!=='POST')return Response.json({data:[{id:model}]});
  captured=JSON.parse(String(init.body));return Response.json({status:'completed',output:[]});
 });
 const route:ApiRouteCredential={id:'fixture',label:'fixture',kind:'psp',region:'us',apiKey:'fixture',enabled:true,priority:0,visibleModels:[model],modelDaybreakPrograms:{}};
 const response=await runtime.request(`psp/${model}`,{access_programs:{cyber:'daybreak_blue'}},[route]);
 expect(response.status).toBe(200);
 expect(captured.access_programs).toEqual({cyber:'daybreak_blue'});
 runtime.completeRequest(response,true);
});
