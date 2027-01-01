const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const source = file => readFileSync(require.resolve(file), 'utf8');

test('PrimeNet scopes both reports, preserves times and collects every group', async t => {
  const api = require('./mersenne');
  api.setUsername('test');
  const form = '<input name="user_name" value="test">';
  const table = '<table><tr><th>Exponent</th><th>User name</th><th>Computer name</th><th>Residue</th><th>Software</th><th>Date found</th></tr>' +
    '<tr><td>1 003</td><td>test</td><td>pc</td><td>ABC</td><td>prpll</td><td title="2026-01-01 12:34:56">2026-01-01</td></tr></table>';
  let mismatch = false;
  t.mock.method(global, 'fetch', async url => {
    if (url.includes('/assignments/')) return Response.json({results:[]});
    assert.equal(new URL(url).searchParams.get('user_name'), 'test');
    if (url.includes('report_ll')) return new Response(form + '</form></article>');
    if (mismatch) return new Response(form + table.replace('>test<','>other<'));
    return new Response(form + table + table.replace('1 003','1 007'));
  });
  const data = await api.getMersenne(true);
  assert.equal(data.ok, true, data.error);
  assert.deepEqual(data.results.map(r=>r.exponent), [1003,1007]);
  assert.equal(data.results[0].dateTs, '2026-01-01T12:34:56.000Z');
  mismatch = true;
  const fallback = await api.getMersenne(true);
  assert.equal(fallback.stale, true);
  assert.equal(fallback.results.length, 2);
});

test('local duplicates, repeated CERTs, remote computers and late status', () => {
  const js = source('./public/app');
  const history = new Function('mersenneData','statusData',
    js.slice(js.indexOf('function localComputerName'),js.indexOf('function getHistoryRows')) + 'return getAllHistoryRows()');
  const remote = {results:[{computer:'pc2',exponent:17,type:'PRP'}]};
  assert.equal(history(remote,null).total,1);
  const cert = {exponent:17,worktype:'Cert',timestamp:'2026-01-01 12:34:56'};
  const result = history(remote,{prime:{computerId:'pc'},elapsed:{17:999},historyLocal:[cert,cert,{...cert,timestamp:'2026-01-02 12:00:00'}]});
  assert.equal(result.total,3);
  assert.equal(result.rows[0].local,false);
  assert.ok(result.rows.every(r=>r.elapsedSec===null));
});

test('fixed deadlines survive polling and stopped container overrides fresh logs', () => {
  const js = source('./server');
  const fn = (start,end) => new Function('fmtDuration',js.slice(js.indexOf('function '+start), js.indexOf('function '+end))+'return '+start)(String);
  const worker = fn('finalizeWorker','parseGpuowlLog');
  const apn = fn('finalizeApn','parseDuration');
  const now = Date.now();
  const etaAt = now + 120000;
  const w = worker({lastLogAt:now,etaAt},'exited');
  assert.equal(w.status,'stopped');
  assert.equal(w.etaAt,etaAt);
  const q = apn({lastLogAt:now,assignments:[{doneTs:etaAt},{doneTs:now}],queueEtaSec:999});
  assert.equal(q.queueEtaAt,etaAt);
  assert.ok(q.queueEtaSec<=120);
});

test('UTC text and ISO timestamps sort by instant, not separator', () => {
  const js = source('./public/app');
  const history = new Function('mersenneData','statusData','$','histTypeFilter',
    js.slice(js.indexOf('function localComputerName'),js.indexOf('function renderHistoryTable'))+'return getHistoryRows()');
  const rows = history({results:[{type:'PRP',dateTs:'2026-12-29T04:19:58.000Z'}]},
    {historyLocal:[{worktype:'Cert',timestamp:'2026-12-29 04:48:14'}]},()=>({value:''}),'ALL');
  assert.equal(rows[0].type,'CERT');
});
