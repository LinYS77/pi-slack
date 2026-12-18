// Black-box probes of Pi itself, including counterexamples. Run: node test/run.mjs --native
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pkg } from '../src/rpc.mjs';

assert.equal(process.cwd(), '/source');
assert.equal(process.execPath, '/node/bin/node');
process.chdir('/lab');
const cli = `${pkg}/dist/bundle/cli.js`;
assert.equal(execFileSync('node', [cli, '--version'], {encoding:'utf8'}).trim(), '1.10.0');
for (const dir of ['agent', 'sessions', 'work']) mkdirSync(dir);
const save = (file, data) => writeFileSync(file, JSON.stringify(data));
const calls = [], plan = [];
const server = createServer(async (req, res) => {
  const buffers = [];
  for await (const b of req) buffers.push(b);
  calls.push(JSON.parse(Buffer.concat(buffers).toString('utf8')));
  const step = plan.shift() ?? {text:'OK'};
  if (step.hold) { step.hold(); return; }
  if (step.status) {
    res.writeHead(step.status, {'content-type':'application/json'});
    res.end(JSON.stringify({error:{type:'api_error',code:'server_error',message:'Service Unavailable'}}));
    return;
  }
  res.writeHead(200, {'content-type':'text/event-stream'});
  const chunk = (delta, finish_reason=null, extra={}) => res.write('data: ' + JSON.stringify({
    id:'chatcmpl-'+calls.length, model:'lab-a', object:'chat.completion.chunk', created:1700000000,
    choices:[{index:0,delta,finish_reason}], ...extra,
  }) + '\n\n');
  chunk({role:'assistant'});
  if (step.bash) chunk({tool_calls:[{index:0,id:'call_'+calls.length,type:'function',
    function:{name:'bash',arguments:JSON.stringify({command:step.bash})}}]});
  else chunk({content:step.text});
  chunk({}, step.bash ? 'tool_calls' : step.reason ?? 'stop', {
    usage:{prompt_tokens:46,completion_tokens:4,total_tokens:50},
  });
  res.end('data: [DONE]\n\n');
});
server.listen(0, '127.0.0.1');
await once(server,'listening');
save('agent/models.json', {providers:{lab:{api:'openai-completions',apiKey:'dummy',
  baseUrl:`http://127.0.0.1:${server.address().port}/v1`,
  models:[{id:'lab-a',input:['text','image'],contextWindow:8192,maxTokens:1024},
          {id:'lab-b',input:['text'],contextWindow:8192,maxTokens:1024}],
}}});
save('agent/settings.json', {defaultProvider:'lab',defaultModel:'lab-a',cacheWarming:'off',
  retry:{enabled:true,maxRetries:2,baseDelayMs:15,provider:{maxRetries:0}},
  compaction:{enabled:true,keepRecentTokens:125,reserveTokens:512}});
writeFileSync('intercept.ts', `export default function(pi){
  pi.registerCommand('local',{description:'fixture',handler(){}});
  pi.on('input',async(e,ctx)=>{if(e.text==='preflight')await ctx.ui.confirm('Probe','Hold input')});
}`);
const children = new Set();
function start(...args) {
  const p = spawn('node', [cli,'--mode','rpc','--offline','--agent-dir','/lab/agent',
    '--session-dir','/lab/sessions','--no-approve','-ne','--no-mcp','-ns','-np','-nc','--no-themes',...args],
    {cwd:'/lab/work',stdio:['pipe','pipe','pipe']});
  children.add(p);
  const events = [], signal = new EventEmitter();
  let buf='', id=0, closed=false, stderr='';
  p.stderr.setEncoding('utf8').on('data',x=>{stderr=(stderr+x).slice(-800)});
  p.stdout.setEncoding('utf8').on('data',s=>{
    const lines=(buf+s).split('\n'); buf=lines.pop();
    for (const line of lines) { events.push(JSON.parse(line)); signal.emit('change'); }
  });
  const exit = once(p,'close').then(()=>{closed=true;children.delete(p);signal.emit('change')});
  async function until(from,predicate) {
    for (;;) {
      while (from<events.length) {const e=events[from++]; if(predicate(e)) return e;}
      if(closed) throw Error('Pi exited early: '+stderr);
      await once(signal,'change');
    }
  }
  const send = data => p.stdin.write(JSON.stringify(data)+'\n');
  async function cmd(type,data={}) {
    const k=String(++id), from=events.length;
    send({id:k,type,...data});
    const r=await until(from,e=>e.type==='response'&&e.id===k);
    assert(r.success, `${type}: ${r.error}`); return r.data;
  }
  async function run(message,options={}) {
    const index=events.length;
    const result=await cmd('prompt',{message,...options});
    assert.equal(result.disposition,'started');
    await until(index,e=>e.type==='agent_settled');
    return events.slice(index);
  }
  return {events,send,until,cmd,run,state:()=>cmd('get_state'),
    close:()=>{p.stdin.end();return exit}, kill:()=>{p.kill('SIGKILL');return exit}};
}
const watchdog=setTimeout(()=>{console.error('Lab probe stalled');process.exit(1)},120000);
const users=ev=>ev.filter(e=>e.type==='message_end'&&e.message.role==='user').map(e=>e.message.content[0].text);
const ok=name=>console.log('PASS:',name);
try {
  const p=start('--session-id','fixture-one','--models','lab/lab-a','-e','/lab/intercept.ts');
  const initial=await p.state();
  await p.cmd('set_session_name',{name:'demo'});
  assert(!existsSync(initial.sessionFile));
  const handled=await p.cmd('prompt',{message:'/local',expandPromptTemplates:false});
  assert.equal(handled.disposition,'handled');assert.equal(calls.length,0);
  const msg='[r1]\n/local\n中文\u2028\u2029';
  const png={type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='};
  const first=await p.run(msg,{images:[png]});
  assert.equal(users(first)[0],msg);assert(existsSync(initial.sessionFile));
  assert(calls.at(-1).messages.at(-1).content.some(x=>x.type==='image_url'));
  assert(first.filter(e=>e.type!=='response').every(e=>!e.id&&!e.sessionId));
  ok('lazy session file, literal prefix, handled command, UTF-8, PNG, untagged agent events');

  const ix=p.events.length;
  const req=p.cmd('prompt',{message:'preflight'});
  const dialog=await p.until(ix,e=>e.type==='extension_ui_request'&&e.method==='confirm');
  await p.cmd('abort');
  p.send({type:'extension_ui_response',id:dialog.id,confirmed:true});
  assert.equal((await req).disposition,'started');
  assert.equal((await p.until(ix,e=>e.type==='agent_settled')).aborted,false);
  ok('an abort before prompt acceptance does not fence the prompt');

  async function hold(client, name) {
    const entered=Promise.withResolvers(),from=client.events.length;
    plan.push({hold:entered.resolve});
    await client.cmd('prompt',{message:name});await entered.promise;return from;
  }
  const before=await hold(p,'cancel-A');
  await p.cmd('steer',{message:'S'});await p.cmd('follow_up',{message:'F'});
  await p.cmd('abort');
  assert((await p.until(before,e=>e.type==='agent_settled')).aborted);
  assert.equal((await p.state()).pendingMessageCount,2);
  assert.deepEqual(users(await p.run('B')),['B','S','F']);
  await hold(p,'cancel-C');await p.cmd('follow_up',{message:'not-D'});
  await p.cmd('clear_queue');await p.cmd('abort');
  assert.deepEqual(users(await p.run('D')),['D']);
  await p.cmd('steer',{message:'idle'});
  assert.equal((await p.state()).pendingMessageCount,1);await p.cmd('clear_queue');
  ok('residual steering/follow-up, clear before abort, idle steer is queued');

  const action={bash:'printf x >> counter'};
  plan.push(action,{status:503},action,{text:'recovered'});
  const retried=await p.run('one initiating request');
  assert.equal(users(retried).length,1);
  assert.equal(readFileSync('work/counter','utf8'),'xx');
  assert.equal(retried.filter(e=>e.type==='agent_end').length,2);
  assert.equal(retried.filter(e=>e.type==='agent_settled').length,1);
  ok('one request + provider retry + repeated tool proposal = two real scratch writes');

  await p.cmd('new_session');
  plan.push({text:'OLD'});await p.run('first');
  const cursor=(await p.cmd('get_entries')).leafId;
  plan.push({reason:'length',text:'CUT'});
  const cut=await p.run('short');
  assert.equal(cut.at(-1).aborted,false);
  assert.equal((await p.cmd('get_last_assistant_text')).text,'OLD');
  const delta=await p.cmd('get_entries',{since:cursor});
  assert(delta.entries.some(e=>e.type==='context_edit'));
  const prev=await p.state();await p.cmd('clone');
  assert.notEqual((await p.state()).sessionId,prev.sessionId);
  assert.deepEqual(await p.cmd('get_entries',{since:cursor}),delta);
  assert(!JSON.stringify(await p.cmd('get_messages')).includes('CUT'));
  assert(readFileSync((await p.state()).sessionFile,'utf8').includes('CUT'));
  ok('stale last answer, cloned cursor collision, omitted content survives on disk');

  for(let n=0;n<5;n++)await p.run('history'.repeat(165));
  plan.push({reason:'length',text:'TRUNC'},{text:'SUMMARY'},{text:'AFTER'});
  const recovered=await p.run('compress');
  assert(recovered.some(e=>e.type==='compaction_end'&&e.willRetry));
  assert.equal((await p.cmd('get_last_assistant_text')).text,'AFTER');
  const forkPoints=(await p.cmd('get_fork_messages')).messages;
  assert.equal((await p.cmd('fork',{entryId:forkPoints.at(-1).entryId})).text,'compress');
  await p.cmd('switch_session',{sessionPath:prev.sessionFile});
  assert.equal((await p.state()).sessionId,prev.sessionId);
  ok('overflow compaction, retry, native fork and switch');

  await p.cmd('set_model',{provider:'lab',modelId:'lab-b'});
  assert.equal((await p.state()).model.id,'lab-b');
  await p.cmd('switch_session',{sessionPath:'/lab/sessions/absent.jsonl'});
  assert.equal((await p.state()).messageCount,0);
  await p.close();
  const q=start('--session',initial.sessionFile,'--no-tools');
  assert.equal((await q.cmd('bash',{command:'printf isolated',excludeFromContext:true})).output,'isolated');
  ok('model scope is not an ACL; nonexistent path creates a session; raw bash bypasses tool selection');

  await hold(q,'interrupted');await q.cmd('follow_up',{message:'lost'});await q.kill();
  const r=start('--session',initial.sessionFile,'--no-tools');
  const s=await r.state();assert(!s.isStreaming);assert.equal(s.pendingMessageCount,0);
  const persisted=(await r.cmd('get_fork_messages')).messages.map(m=>m.text);
  assert(persisted.includes('interrupted'));assert(!persisted.includes('lost'));
  await r.close();ok('SIGKILL: durable current input, no native queue recovery');
} finally {
  clearTimeout(watchdog);for(const p of children)p.kill('SIGKILL');
  server.closeAllConnections();server.close();
}
