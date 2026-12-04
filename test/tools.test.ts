import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseConfig,accountScopes} from '../src/config.js';
import {MailTools,Attachment,attachmentContent} from '../src/tools.js';

const config = {origin:'https://mcp.example.com', ownerEmail:'owner@example.com', accounts:{personal:'owner@example.com',work:'owner@example.org'},access:'full'};
test('configuration rejects unsafe origins and ambiguous account aliases',()=>{
  assert.throws(()=>parseConfig({...config,origin:'https://mcp.example.com/path'}));
  assert.throws(()=>parseConfig({...config,origin:'http://mcp.example.com'}));
  assert.throws(()=>parseConfig({...config,accounts:{'../work':'owner@example.org'}}));
});
test('tools require a known account and reject injected fields before any API operation',async()=>{
  let calls=0;const api={async request(){calls++;return {};}};
  const tools=new MailTools(parseConfig(config),api);
  await assert.rejects(()=>tools.execute('search_messages',{query:'is:unread'}));
  await assert.rejects(()=>tools.execute('search_messages',{account:'unknown',query:'x'}));
  await assert.rejects(()=>tools.execute('create_draft',{account:'personal',to:['person@example.com'],subject:'test',body:'test',attachments:['/etc/passwd']}));
  await assert.rejects(()=>tools.execute('create_draft',{account:'personal',to:['person@example.com'],subject:'test\r\nBcc: victim@example.com',body:'test'}));
  assert.equal(calls,0);
  assert.equal((await tools.execute('list_accounts',{account:'personal'}) as any[]).length,2);
});
test('draft mode removes sending and labeling tools; write failures are not retried',async()=>{
  let calls=0;
  const api={async request(){calls++;throw new Error('secret upstream response');}};
  const tools=new MailTools(parseConfig({...config,access:'drafts'}),api);
  assert.equal(tools.definitions.some(t=>t.name==='send_draft'),false);
  await assert.rejects(()=>tools.execute('send_draft',{account:'personal',draftId:'d1'}));
  assert.equal(calls,0);
  await assert.rejects(()=>tools.execute('create_draft',{account:'personal',to:['person@example.com'],subject:'Synthetic test',body:'Do not send'}),/Gmail operation failed/);
  assert.equal(calls,1);
});
test('draft MIME uses the selected account and routes exactly once',async()=>{
  const requests:any[]=[];
  const tools=new MailTools(parseConfig(config),{async request(...args:any[]){requests.push(args);return {id:'draft1'};}});
  await tools.execute('create_draft',{account:'work',to:['person@example.com'],subject:'Synthetic test',body:'Do not send'});
  assert.equal(requests.length,1);assert.equal(requests[0][0],'work');assert.equal(requests[0][2],'/drafts');
  const mime=Buffer.from(requests[0][3].message.raw,'base64url').toString();
  assert.match(mime,/From: owner@example.org/);assert.match(mime,/Do not send/);
});
test('drafts attach files from existing messages within a total size limit',async()=>{
  const requests:any[]=[];
  const tools=new MailTools(parseConfig(config),{async request(account,method,path,body){
    requests.push([account,method,path,body]);
    if(path==='/messages/m1/attachments/a1')return {data:Buffer.from('PDF bytes').toString('base64url')};
    if(path==='/messages/m1')return {id:'m1',payload:{mimeType:'multipart/mixed',parts:[{partId:'1',filename:'invoice.pdf',mimeType:'application/pdf',body:{attachmentId:'a1',size:9}},
      {partId:'2',filename:'big.bin',mimeType:'application/octet-stream',body:{data:Buffer.alloc(3_000_000).toString('base64url'),size:3_000_000}}]}};
    return {id:'draft1'};
  }});
  const draft:any=await tools.execute('create_draft',{account:'work',to:['person@example.com'],subject:'Fwd: invoice',body:'See attached',attachments:[{messageId:'m1',partId:'1'}]});
  assert.deepEqual(draft.attachments,[{filename:'invoice.pdf',size:9}]);
  const post=requests.find(r=>r[2]==='/drafts');assert.equal(post[0],'work');
  const mime=Buffer.from(post[3].message.raw,'base64url').toString();
  assert.match(mime,/Content-Type: application\/pdf; name=invoice.pdf/);assert.match(mime,new RegExp(Buffer.from('PDF bytes').toString('base64')));
  requests.length=0;
  await assert.rejects(()=>tools.execute('create_draft',{account:'work',to:['person@example.com'],subject:'x',body:'x',attachments:[{messageId:'m1',partId:'2'},{messageId:'m1',partId:'2'}]}),/safety limit/);
  await assert.rejects(()=>tools.execute('create_draft',{account:'work',to:['person@example.com'],subject:'x',body:'x',attachments:[{messageId:'m1',partId:'9'}]}),/not found/);
  assert.equal(requests.some(r=>r[2]==='/drafts'),false);
});
test('drafts can be listed and deleted in both access modes',async()=>{
  const requests:any[]=[];
  const tools=new MailTools(parseConfig({...config,access:'drafts'}),{async request(...args:any[]){requests.push(args);return {};}});
  await tools.execute('list_drafts',{account:'personal',query:'subject:test'});
  assert.deepEqual(await tools.execute('delete_draft',{account:'personal',draftId:'r123'}),{deleted:'r123'});
  assert.deepEqual(requests.map(r=>[r[1],r[2]]),[['GET','/drafts'],['DELETE','/drafts/r123']]);
  assert.equal(requests[0][4].q,'subject:test');
  await assert.rejects(()=>tools.execute('delete_draft',{account:'personal',draftId:'../messages/m1'}));
  assert.equal(requests.length,2);
});
test('Tasks tools exist only when enabled, route to the Tasks API and keep due dates date-only',async()=>{
  assert.equal(new MailTools(parseConfig(config),{async request(){return {};}}).definitions.some(t=>t.name==='create_task'),false);
  assert.throws(()=>parseConfig({...config,tasks:['unknown']}));
  const requests:any[]=[];
  const tools=new MailTools(parseConfig({...config,access:'drafts',tasks:['personal']}),{async request(...args:any[]){requests.push(args);return {id:'t1'};}});
  await tools.execute('create_task',{account:'personal',title:'Reply to Ana',due:'2026-12-10'});
  await tools.execute('update_task',{account:'personal',taskList:'abc_-1',taskId:'t1',completed:true});
  await tools.execute('list_tasks',{account:'personal',dueMax:'2026-12-31'});
  assert.deepEqual(await tools.execute('delete_task',{account:'personal',taskId:'t1'}),{deleted:'t1'});
  assert.deepEqual(requests.map(r=>[r[1],r[2],r[5]]),[['POST','/lists/@default/tasks','tasks'],['PATCH','/lists/abc_-1/tasks/t1','tasks'],['GET','/lists/@default/tasks','tasks'],['DELETE','/lists/@default/tasks/t1','tasks']]);
  assert.deepEqual(requests[0][3],{title:'Reply to Ana',due:'2026-12-10T00:00:00.000Z'});
  assert.deepEqual(requests[1][3],{status:'completed'});
  assert.equal(requests[2][4].dueMax,'2027-01-01T00:00:00.000Z');
  await assert.rejects(()=>tools.execute('create_task',{account:'personal',title:'x',due:'2026-12-10T15:00:00Z'}));
  await assert.rejects(()=>tools.execute('list_tasks',{account:'personal',taskList:'../users'}));
  assert.equal(requests.length,4);
});
test('Calendar tools exist only when enabled, are read-only and keep calendar IDs inside the path',async()=>{
  assert.equal(new MailTools(parseConfig(config),{async request(){return {};}}).definitions.some(t=>t.name==='list_events'),false);
  assert.throws(()=>parseConfig({...config,calendar:['unknown']}));
  const requests:any[]=[];
  const tools=new MailTools(parseConfig({...config,calendar:['personal']}),{async request(...args:any[]){requests.push(args);return {};}});
  assert.ok(tools.definitions.filter(t=>['list_calendars','list_events','get_event'].includes(t.name)).every(t=>!t.write));
  await tools.execute('list_events',{account:'personal',calendarId:'en.romanian#holiday@group.v.calendar.google.com',timeMin:'2026-12-04T00:00:00+02:00',query:'lunch'});
  await tools.execute('get_event',{account:'personal',eventId:'abc_20261204T100000Z'});
  assert.deepEqual(requests.map(r=>[r[1],r[2],r[5]]),[['GET','/calendars/en.romanian%23holiday%40group.v.calendar.google.com/events','calendar'],['GET','/calendars/primary/events/abc_20261204T100000Z','calendar']]);
  assert.equal(requests[0][4].q,'lunch');assert.equal(requests[0][4].singleEvents,'true');
  for(const calendarId of ['..','../users/me','a/b@c.com'])await assert.rejects(()=>tools.execute('list_events',{account:'personal',calendarId}));
  await assert.rejects(()=>tools.execute('list_events',{account:'personal',timeMin:'2026-12-04'}));
  assert.equal(requests.length,2);
});
test('Calendar writes exist only in full mode, need explicit sendUpdates and RSVP changes only your response',async()=>{
  assert.equal(new MailTools(parseConfig({...config,access:'drafts',calendar:['personal']}),{async request(){return {};}}).definitions.some(t=>t.name==='create_event'),false);
  assert.deepEqual(accountScopes(parseConfig({...config,access:'drafts',calendar:['personal']}),'personal').filter(s=>s.includes('calendar')),['https://www.googleapis.com/auth/calendar.readonly']);
  assert.deepEqual(accountScopes(parseConfig({...config,calendar:['personal']}),'personal').filter(s=>s.includes('calendar')),['https://www.googleapis.com/auth/calendar.readonly','https://www.googleapis.com/auth/calendar.events']);
  const requests:any[]=[];let attendees:any[]=[{email:'organizer@example.com'},{email:'owner@example.com',self:true}];
  const tools=new MailTools(parseConfig({...config,calendar:['personal']}),{async request(...args:any[]){requests.push(args);return args[1]==='GET'?{attendees}:{id:'e1'};}});
  await assert.rejects(()=>tools.execute('create_event',{account:'personal',summary:'Lunch',start:'2026-12-10',end:'2026-12-11'}));
  await tools.execute('create_event',{account:'personal',summary:'Lunch',start:'2026-12-10',end:'2026-12-11',sendUpdates:'none'});
  await tools.execute('create_event',{account:'personal',summary:'Call',start:'2026-12-10T15:00:00+02:00',end:'2026-12-10T15:30:00+02:00',attendees:['guest@example.com'],sendUpdates:'all'});
  assert.deepEqual(requests[0][3],{summary:'Lunch',start:{date:'2026-12-10'},end:{date:'2026-12-11'}});
  assert.deepEqual(requests[1][3].attendees,[{email:'guest@example.com'}]);assert.equal(requests[1][3].start.dateTime,'2026-12-10T15:00:00+02:00');
  assert.equal(requests[1][4].sendUpdates,'all');assert.equal(requests[1][5],'calendar_write');
  await tools.execute('respond_to_event',{account:'personal',eventId:'e1',response:'accepted',sendUpdates:'all'});
  assert.deepEqual(requests.slice(2).map(r=>[r[1],r[5]]),[['GET','calendar'],['PATCH','calendar_write']]);
  assert.deepEqual(requests[3][3],{attendeesOmitted:true,attendees:[{email:'owner@example.com',responseStatus:'accepted'}]});
  attendees=[{email:'organizer@example.com'}];requests.length=0;
  await assert.rejects(()=>tools.execute('respond_to_event',{account:'personal',eventId:'e1',response:'declined',sendUpdates:'none'}),/not found/);
  assert.equal(requests.length,1);
  assert.deepEqual(await tools.execute('delete_event',{account:'personal',eventId:'e1',sendUpdates:'none'}),{deleted:'e1'});
  assert.equal(requests[1][1],'DELETE');
});
test('HTML-only and attachment-backed message bodies are readable with explicit limits',async()=>{
  let message:any={id:'m1',payload:{mimeType:'text/html',body:{data:Buffer.from('<p>Readable HTML</p>').toString('base64url')}}};
  const tools=new MailTools(parseConfig(config),{async request(_account,_method,path){
    if(path==='/messages/m1/attachments/a1')return {data:Buffer.from('Attachment-backed body').toString('base64url')};
    return message;
  }});
  const html:any=await tools.execute('get_message',{account:'personal',messageId:'m1'});
  assert.equal(html.body,'<p>Readable HTML</p>');assert.equal(html.bodyMimeType,'text/html');
  message={id:'m1',payload:{mimeType:'text/plain',body:{attachmentId:'a1'}}};
  assert.equal((await tools.execute('get_message',{account:'personal',messageId:'m1'}) as any).body,'Attachment-backed body');
  message={id:'m1',payload:{mimeType:'text/plain',body:{data:Buffer.from('x'.repeat(60001)).toString('base64url')}}};
  const large:any=await tools.execute('get_message',{account:'personal',messageId:'m1'});
  assert.equal(large.body.length,60000);assert.equal(large.bodyTruncated,true);
});
test('messages list attachments by stable part ID and downloads resolve the current attachment ID',async()=>{
  const longId='A'.repeat(600);const requests:string[]=[];
  const pdf={partId:'1',filename:'invoice.pdf',mimeType:'application/pdf',body:{attachmentId:longId,size:3}};
  const tools=new MailTools(parseConfig(config),{async request(_account,_method,path){
    requests.push(path);
    if(path===`/messages/m1/attachments/${longId}`)return {data:Buffer.from('PDF').toString('base64url')};
    return {id:'m1',payload:{mimeType:'multipart/mixed',parts:[{partId:'0',mimeType:'text/plain',body:{data:Buffer.from('Body').toString('base64url')}},pdf,
      {partId:'2',filename:'huge.zip',mimeType:'application/zip',body:{attachmentId:'z',size:5_000_001}}]}};
  }});
  const message:any=await tools.execute('get_message',{account:'personal',messageId:'m1'});
  assert.equal(message.body,'Body');
  assert.deepEqual(message.attachments.map((a:any)=>a.partId),['1','2']);
  const file=await tools.execute('get_attachment',{account:'personal',messageId:'m1',partId:'1'}) as Attachment;
  assert.ok(file instanceof Attachment);assert.equal(file.mimeType,'application/pdf');assert.equal(Buffer.from(file.data,'base64').toString(),'PDF');
  requests.length=0;
  await assert.rejects(()=>tools.execute('get_attachment',{account:'personal',messageId:'m1',partId:'2'}),/safety limit/);
  assert.deepEqual(requests,['/messages/m1']);
  await assert.rejects(()=>tools.execute('get_attachment',{account:'personal',messageId:'m1',partId:'0'}),/not found/);
  await assert.rejects(()=>tools.execute('get_attachment',{account:'personal',messageId:'m1',partId:'../1'}),/partId/);
});
test('attachments map to image, text and binary MCP content',()=>{
  const data=Buffer.from('x').toString('base64');
  assert.equal(attachmentContent(new Attachment('u','a.png','image/png',1,data))[1]!.type,'image');
  assert.equal((attachmentContent(new Attachment('u','a.txt','text/plain',1,data))[1] as any).resource.text,'x');
  assert.equal((attachmentContent(new Attachment('u','a.pdf','application/pdf',1,data))[1] as any).resource.blob,data);
});
test('threads read every message within a shared body budget',async()=>{
  const big=Buffer.from('x'.repeat(60000)).toString('base64url');
  const messages=[1,2,3,4].map(n=>({id:'m'+n,threadId:'t1',payload:{mimeType:'text/plain',body:{data:big}}}));
  const tools=new MailTools(parseConfig(config),{async request(_account,_method,path){assert.equal(path,'/threads/t1');return {id:'t1',messages};}});
  const thread:any=await tools.execute('get_thread',{account:'personal',threadId:'t1'});
  assert.deepEqual(thread.messages.map((m:any)=>m.body.length),[60000,60000,60000,20000]);
  assert.equal(thread.messages[3].bodyTruncated,true);assert.equal(thread.messagesTruncated,false);
});
