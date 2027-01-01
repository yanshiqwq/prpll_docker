'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { createHistoryDB } = require('./db');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gimps-test-'));
process.env.DATA_DIR = root;
process.env.PRPLL_PROJECT = 'unit';
process.env.PRPLL_CONTAINER = '';
process.env.DOCKER_SOCKET = path.join(root, 'absent.sock');
const tasks = require('./tasks');
const { buildStatus, historyDb } = require('./server');
const file = name => path.join(root,name);
const work = file('worktodo-0.txt');
const state = file('.monitor-queue.json');
const gpu = file('gpuowl-0.log');
const line = (id='A',exp=101) => 'PRP='+id.repeat(32)+',1,2,'+exp+',-1,79,0';
const progress = '20270102 02:57:00 161050313 116840000 123456789abcdef0 2679\n';
const queued = () => fs.readFileSync(work,'utf8').split('\n').filter(Boolean);
const paused = () => tasks.getTasksSummary().paused.map(p=>p.line);
test.beforeEach(() => {
  fs.writeFileSync(work, '');
  fs.writeFileSync(state, '{"paused":[]}');
});
test.after(() => {
  historyDb.close();
  fs.rmSync(root,{recursive:true,force:true});
});

test('duplicate batch, concurrent submissions, and paused assignments cannot collide', async () => {
  const batch = await tasks.addTasks([line(),line('B')]);
  assert.equal(batch.added.length,1);
  assert.equal(batch.invalid.length,1);
  assert.ok((await tasks.pauseTask(101)).ok);
  assert.equal((await tasks.addTasks(line('B'))).added.length,0);
  assert.ok((await tasks.resumeTask(101)).ok);
  await Promise.all([tasks.addTasks(line('C',103)),tasks.addTasks(line('D',103))]);
  assert.equal(queued().length,2);
  fs.appendFileSync(work,line('B')+'\n');
  assert.equal((await tasks.pauseTask(101)).ok,false);
  assert.equal((await tasks.cancelTask(101)).ok,false);
  assert.equal(queued().length,3);
});
for (const resuming of [false,true]) {
  for (const failAt of [1,2,3]) {
    test((resuming?'resume':'pause')+' interrupted at rename '+failAt,async t=>{
      await tasks.addTasks(line());
      if(resuming) await tasks.pauseTask(101);
      const rename=fs.renameSync;
      let calls=0;
      t.mock.method(fs,'renameSync',(...args)=>{
        if (++calls===failAt) throw Object.assign(new Error('simulated disk full'),{code:'ENOSPC'});
        return rename(...args);
      });
      const result=await (resuming?tasks.resumeTask(101):tasks.pauseTask(101));
      assert.equal(calls,failAt);
      assert.equal(result.ok,failAt===3);
      assert.deepEqual([...queued(),...paused()],[line()]);
      assert.equal(queued().length,Number(resuming === (failAt===3)));
    });
  }
}
test('corrupt pause state never silently clears the queue',async()=>{
  fs.writeFileSync(work,line()+'\n');
  fs.writeFileSync(state,'{');
  assert.equal((await tasks.pauseTask(101)).ok,false);
  assert.deepEqual(queued(),[line()]);
});

test('short read terminates without cursor loss, split lines and rescans are idempotent',t=>{
  const db=createHistoryDB(':memory:',root);
  t.after(()=>db.close());
  const name='gpuowl-1.log';
  fs.writeFileSync(file(name),progress.slice(0,30));
  assert.equal(db.importLog(name,1),0);
  assert.equal(db.getCursor(name).offset,0);
  fs.appendFileSync(file(name),progress.slice(30));
  const read = fs.readSync;
  let calls=0;
  const mock=t.mock.method(fs,'readSync',(...args)=>{
    if(++calls>1) throw Error('read loop did not terminate');
    return 0;
  });
  assert.equal(db.importLog(name,1),0);
  mock.mock.restore();
  assert.equal(db.importLog(name,1),1);
  db.importLog(name,1,true);
  assert.equal(db.stats().count,1);
  fs.writeFileSync(file(name),'');
  db.importLog(name,1);
  assert.equal(db.getCursor(name).offset,0);
});
test('chart includes both endpoints and applies worker, exponent and time filters before sampling',t=>{
  const db=createHistoryDB(':memory:',root);
  t.after(()=>db.close());
  db.insertPoints(Array.from({length:10000},(_,i)=>({worker:0,ts:i+1,exponent:i<9000?101:103,
    iteration:i+1,percent:i/100,usPerIter:1000,itersPerSec:1000})));
  const all=db.queryPoints({limit:600},'progress');
  assert.deepEqual([all[0][0],all.at(-1)[0],all.length],[1,10000,600]);
  const window=db.queryPoints({sinceMs:2500,limit:100},'progress');
  assert.deepEqual([window[0][0],window.at(-1)[0],window.length],[2500,10000,100]);
  assert.ok(window.every((p,i)=>!i || p[0]>window[i-1][0]));
  const early=db.queryPoints({exponent:101,sinceMs:25,untilMs:8500,limit:50},'speed');
  assert.deepEqual([early[0][0],early.at(-1)[0],early.length],[25,8500,50]);
  assert.equal(db.queryPoints({worker:2},'speed').length,0);
});
test('status recomputes ETA for queue-only changes, handles append and restart',async()=>{
  fs.writeFileSync(work,line()+'\n');
  fs.writeFileSync(file('autoprimenet.log'),'[MainThread 2027-01-02 01:00:00.001] INFO: Sending expected completion date for M101: 1d (2027-01-03 01:00:00)\n');
  fs.writeFileSync(gpu,progress);
  const initial=await buildStatus('all');
  assert.ok(initial.apn.queueEtaAt);
  fs.writeFileSync(work,'');
  fs.appendFileSync(gpu,progress.replace('02:57','02:58').replace('116840','116860'));
  const next=await buildStatus('cur');
  assert.equal(next.apn.queueEtaAt,null);
  assert.equal(next.apn.assignments.length,0);
  assert.equal(next.prpll.workers[0].iteration,116860000);
  assert.equal(next.prpll.workers[0].history.progress.length,2);
  fs.writeFileSync(work,line()+'\n');
  fs.appendFileSync(gpu,'20270102 02:59:00 PRPLL test starting\n');
  const restart=await buildStatus();
  assert.equal(restart.prpll.workers[0].iteration,null);
  assert.equal(restart.apn.queueEtaAt,initial.apn.queueEtaAt);
});

function dockerMock(t, count, changed) {
  const paths=[];
  let reads=0;
  t.mock.method(http,'request',(opts,cb)=>{
    paths.push(opts.path);
    const req=new EventEmitter();
    req.end=()=>{
      const res=new EventEmitter();
      res.statusCode=200;
      cb(res);
      const body=opts.path.startsWith('/containers/json') ?
        Array.from({length:count},(_,i)=>({Id:'worker'+i,State:'running',Names:['/gpu'+i]})):
        {State:{Running:true,StartedAt:++reads>2 && changed?'new':'old'}};
      res.emit('data',JSON.stringify(body));
      res.emit('end');
    };
    return req;
  });
  return paths;
}
test('ambiguous container cannot receive a signal',async t=>{
  const paths=dockerMock(t,2,false);
  await tasks.addTasks(line());
  const result=await tasks.pauseTask(101,true);
  assert.equal(result.prpll.ok,false);
  assert.match(decodeURIComponent(paths[0]),/com.docker.compose.project=unit/);
  assert.equal(paths.length,1);
});
test('old Bye alone cannot confirm a stop, require a new container session',async t=>{
  fs.writeFileSync(gpu,'Stopping, please wait\nBye\n');
  const paths=dockerMock(t,1,true);
  await tasks.addTasks(line());
  const r=await tasks.pauseTask(101,true);
  assert.equal(r.prpll.ok,true);
  assert.equal(paths.filter(p=>p.endsWith('/worker0/json')).length,2);
  assert.ok(paths.includes('/containers/worker0/kill?signal=SIGINT'));
});

test('task tab polls again and renders only live workers, including worker 1',async()=>{
  const src=fs.readFileSync(path.join(__dirname,'public/app.js'),'utf8');
  const part=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
  const fields={mainTabs:{value:'tasks'}};
  const $=id=>fields[id.slice(1)]??={};
  const data={prpll:{workers:[{running:false,exponent:101},{running:true,exponent:103}]}};
  let polls=0;
  const fetch=async url=>({ok:true,json:async()=>url.startsWith('/api/status')?data:
    {ok:true,files:[{file:'worktodo',lines:[{exponent:101},{exponent:103}]}],paused:[],tick:++polls}});
  const api=new Function('$','fetch','renderAll','esc','fmtNum','workTypeClass','workTypeLabel','aidHtml',
    'let statusData,tasksData,taskRequest=0,taskViewKey="",chartRange="cur";'+
    part('async function loadStatus','function renderAll')+
    part('async function loadTasks','function taskProgressHtml')+
    part('function taskRowHtml','async function apiTask')+
    ';return {loadStatus,runningWorker}')($,fetch,()=>{},String,String,String,String,()=> '');
  await api.loadStatus();
  await new Promise(setImmediate);
  assert.equal(api.runningWorker(101),undefined);
  assert.equal(api.runningWorker(103).exponent,103);
  assert.match(fields.taskFiles.innerHTML,/M103<span class="running-tag"/);
  data.prpll.workers[1].running=false;
  await api.loadStatus();
  await new Promise(setImmediate);
  assert.equal(polls,2);
  assert.doesNotMatch(fields.taskFiles.innerHTML,/running-tag/);
});

for (const consumed of [false,true]) {
  test('resume cleanup failure never resurrects a cancelled or consumed task '+consumed,async t=>{
    await tasks.addTasks(line());
    await tasks.pauseTask(101);
    const rename=fs.renameSync;
    let calls=0;
    const mock=t.mock.method(fs,'renameSync',(...args)=>{
      if (++calls===3) throw new Error('cleanup failed');
      return rename(...args);
    });
    assert.equal((await tasks.resumeTask(101)).ok,true);
    mock.mock.restore();
    assert.ok(JSON.parse(fs.readFileSync(state)).pending);
    if (consumed) {
      fs.writeFileSync(work+'.new','');
      fs.renameSync(work+'.new',work);
    } else {
      assert.equal((await tasks.cancelTask(101)).ok,true);
    }
    assert.deepEqual(paused(),[]);
    assert.deepEqual(queued(),[]);
    assert.equal((await tasks.resumeTask(101)).ok,false);
  });
}

test('same-size log replacement and in-place rewrite both reset the cursor',t=>{
  const db=createHistoryDB(':memory:',root);
  t.after(()=>db.close());
  fs.writeFileSync(gpu,progress);
  const scan=()=>db.importLog(path.basename(gpu),0);
  assert.equal(scan(),1);
  fs.writeFileSync(gpu+'.new',progress.replace('02:57','02:58'));
  fs.renameSync(gpu+'.new',gpu);
  assert.equal(scan(),1);
  fs.writeFileSync(gpu,progress.replace('02:57','02:59'));
  assert.equal(scan(),1);
  assert.equal(scan(),0);
  assert.equal(db.stats().count,3);
});

test('two-point CERT survives full-history sampling for both metrics',t=>{
  const db=createHistoryDB(':memory:',root);
  t.after(()=>db.close());
  db.insertPoints(Array.from({length:5000},(_,i)=>({worker:0,ts:i*60000,exponent:[2501,2502].includes(i)?103:101,
    iteration:i+1,percent:i/50,usPerIter:1000,itersPerSec:1000})));
  for(const metric of ['progress','speed']){
    const results=db.queryPoints({limit:600},metric);
    assert.equal(results.length,600);
    assert.deepEqual(results.filter(p=>p[2]===103).map(p=>p[0]),[2501*60000,2502*60000]);
    assert.equal(results[0][0],0);
    assert.equal(results.at(-1)[0],4999*60000);
  }
});

test('incremental parsing retains only eight warning messages, with the full count',async()=>{
  fs.writeFileSync(gpu,progress+'20270102 02:58:00 ERROR sample\n'.repeat(12));
  await buildStatus();
  fs.appendFileSync(gpu,'20270102 02:59:00 WARNING latest\n');
  const w=(await buildStatus()).prpll.workers[0];
  assert.equal(w.warningCount,13);
  assert.equal(w.warnings.length,8);
  assert.match(w.warnings.at(-1), /latest/);
});
test('log filtering, clear and incremental append stay in sync',()=>{
  const js=fs.readFileSync(path.join(__dirname,'public/app.js'),'utf8');
  const events={};
  const control=name=>({value:'',addEventListener:(type,fn)=>events[name+type]=fn});
  class Stream { addEventListener(type,fn){ events[type]=fn; } }
  const cfg={filterEl:control('filter'),autoEl:{...control('auto'),checked:true},
    preEl:{replaceChildren(){this.innerHTML='';},insertAdjacentHTML(_,s){this.innerHTML+=s;},querySelectorAll(){return [];}},
    statusEl:{},btnCopy:control('copy'),btnClear:control('clear'),buildUrl:()=>'/log/test'};
  const setup=new Function('EventSource','window','setInterval','esc','escapeRegExp','MAX_SNAPSHOT',
    js.slice(js.indexOf('function connectLogStream'),js.indexOf('function initLogs'))+'return connectLogStream');
  setup(Stream,{addEventListener(){}},()=>0,String,String,2000)(cfg);
  const send=(type,...lines)=>events[type]({data:JSON.stringify({lines:lines.map(text=>({level:'info',text}))})});
  send('snapshot','first','second');
  cfg.filterEl.value='FIRST';
  events.filterinput();
  assert.match(cfg.preEl.innerHTML,/<mark>first/);
  assert.doesNotMatch(cfg.preEl.innerHTML,/second/);
  events.clearclick();
  cfg.filterEl.value='';
  events.filterinput();
  send('lines','new message');
  assert.doesNotMatch(cfg.preEl.innerHTML,/first|second|无匹配/);
  assert.match(cfg.preEl.innerHTML,/new message/);
});

test('external queue replacement after failed resume keeps the original task paused',async t=>{
  await tasks.addTasks(line());
  await tasks.pauseTask(101);
  const rename=fs.renameSync;
  const mock=t.mock.method(fs,'renameSync',(from,to)=>{
    if (to===work) throw new Error('queue rename failed');
    return rename(from,to);
  });
  assert.equal((await tasks.resumeTask(101)).ok,false);
  mock.mock.restore();
  fs.writeFileSync(work+'.external',line('B',103)+'\n');
  fs.renameSync(work+'.external',work);
  assert.deepEqual(paused(),[line()]);
  assert.equal((await tasks.resumeTask(101)).ok,true);
  assert.deepEqual(queued(),[line('B',103),line()]);
  assert.deepEqual(paused(),[]);
});

test('zoom keeps the pointer time fixed, clamps at five minutes and restores full range',()=>{
  const js=fs.readFileSync(path.join(__dirname,'public/app.js'),'utf8');
  const zoom=new Function(js.slice(js.indexOf('function zoomWindow'),js.indexOf('function setWindow'))+'return zoomWindow')();
  const bounds=[1000000,4600000];
  const view=zoom(bounds,null,2,0.25);
  assert.deepEqual(view,[1450000,3250000]);
  assert.equal(zoom(bounds,view,0.5,0.25),null);
  assert.deepEqual(zoom(bounds,null,100,1),[4300000,4600000]);
  assert.deepEqual(zoom(bounds,view,0.75,0),[1450000,3850000]);
});

test('chart detail reads original points inside the selected worker, exponent and interval',async t=>{
  const {server}=require('./server');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  historyDb.insertPoints(Array.from({length:3000},(_,i)=>({worker:8,ts:10000+i,exponent:i===1150?103:101,
    iteration:i+1,percent:i/30,usPerIter:1000,itersPerSec:1000})));
  const query=params=>fetch('http://127.0.0.1:'+server.address().port+'/api/chart?worker=8&'+params);
  const detail=await (await query('from=11100&to=11200')).json();
  assert.equal(detail.progress.length,101);
  assert.equal(detail.speed[50][2],103);
  const narrowed=await (await query('from=11100&to=11200&exponent=101')).json();
  assert.equal(narrowed.speed.length,100);
  assert.equal((await query('from=200&to=100')).status,400);
  assert.equal((await query('from=1')).status,400);
});

test('left drag translates the shared window, preserves zoom, clamps and releases capture',()=>{
  const js=fs.readFileSync(path.join(__dirname,'public/app.js'),'utf8');
  const factory=new Function('timeline','window','setWindow','requestAnimationFrame','cancelAnimationFrame',
    js.slice(js.indexOf('function initChartDrag'),js.indexOf('function setWindow'))+'return initChartDrag');
  const timeline={bounds:[0,10000],view:null};
  const win=new EventTarget();
  const init=factory(timeline,win,view=>{timeline.view=view;},()=>1,()=>{});
  const chart=()=>{
    const el=new EventTarget();
    Object.assign(el,{clientWidth:560,style:{},setPointerCapture(id){this.id=id;},
      hasPointerCapture(id){return this.id===id;},releasePointerCapture(){this.id=null;}});
    init(el);
    return el;
  };
  const a=chart(),b=chart();
  const fire=(target,type,clientX,button=0)=>target.dispatchEvent(Object.assign(new Event(type),
    {clientX,button,pointerType:'mouse',buttons:type==='pointerup'?0:1,pointerId:1}));
  fire(a,'pointerdown',100);
  assert.equal(a.id,undefined);
  timeline.view=[2000,7000];
  fire(a,'pointerdown',100,2);
  assert.equal(a.id,undefined);
  fire(a,'pointerdown',250);
  fire(a,'pointermove',150);
  fire(a,'pointerup',150);
  assert.deepEqual(timeline.view,[3000,8000]);
  assert.equal(a.id,null);
  fire(b,'pointerdown',250);
  fire(b,'pointerup',350);
  assert.deepEqual(timeline.view,[2000,7000]);
  fire(a,'pointerdown',250);
  fire(a,'pointerup',999);
  assert.deepEqual(timeline.view,[0,5000]);
  fire(b,'pointerdown',250);
  fire(b,'pointerup',-999);
  assert.deepEqual(timeline.view,[5000,10000]);
  fire(a,'pointerdown',250);
  win.dispatchEvent(new Event('blur'));
  assert.equal(a.id,null);
  assert.equal(timeline.dragging,false);
  assert.ok(!js.includes('time-caption'));
});

test('chart color follows the exponent when preceding tasks leave the viewport',()=>{
  const js=fs.readFileSync(path.join(__dirname,'public/app.js'),'utf8');
  const color=new Function(js.slice(js.indexOf('const CHART_COLORS'),js.indexOf('function drawLineChart'))+'return chartColor')();
  const tasks=[149747537,166895219,161050313];
  assert.deepEqual(tasks.map(color),['#1e88e5','#43a047','#f4511e']);
  assert.equal(tasks.slice(2).map(color)[0],tasks.map(color)[2]);
  assert.equal(color('161050313'),color(161050313));
  assert.match(js,/segments\.push\(\{ exponent: exp, color: chartColor\(exp\)/);
});
