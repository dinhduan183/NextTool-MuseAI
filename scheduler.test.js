const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { createPool } = require('./pool');

// Chỉ chạy các hàm điều phối, không khởi động server hay mở dữ liệu thật.
const source = fs.readFileSync(require.resolve('./server'), 'utf8');
function section(start, end) {
  const i = source.indexOf(start), j = source.indexOf(end, i);
  assert.ok(i >= 0 && j > i);
  return source.slice(i, j);
}
const schedule = new vm.Script(section('function nextReset(', 'const byReset =') +
  source.match(/const byReset = .*;/)[0] + '\n' +
  section('const canResume =', 'setInterval(() => { reopen(); tick();') + '\ntick');
function setup(keys, maxThreads, count = keys.length) {
  const accounts = keys.map((proxy, id) => ({id: id+1, enabled:true, proxy}));
  const jobs = Array.from({length:count}, () => ({status:'queued'}));
  const working = new Set(), busy = new Set(), order = [];
  const pool = createPool({items:[], getAccounts:()=>accounts});
  const tick = schedule.runInNewContext({
    accounts, jobs, working, busy, pool, resetting:new Set(), settings:{maxThreads},
    stopping:false, holders:new Set(), resetTime:x=>x, diskFault:()=>false,
    saveJobs(){}, notifyBatch(){},
    runJob(a,j) {
      assert.ok(!busy.has(a.id) && j.status === 'queued');
      assert.ok(!j.at || j.at === a.id);
      working.add(a.id);
      busy.add(a.id);
      order.push(a.id);
      j.status = 'running';
    }
  });
  return {accounts,jobs,working,busy,order,tick};
}
const A='a.test:80', B='b.test:80', C='c.test:80';
test('15 tài khoản, mọi giới hạn từ 0 đến 16', () => {
  for(let max=0;max<=16;max++){
    const s=setup([A,B,C].flatMap(k=>Array(5).fill(k)),max);
    s.tick();
    assert.deepEqual(s.order,[1,6,11,2,7,12,3,8,13,4,9,14,5,10,15].slice(0,max||15));
  }
});
test('bù tải khi luồng trống và khi quay lại prompt cũ',()=>{
  const s=setup([A,A,B,B,C,C],4,8);
  s.jobs[0].at=2;
  s.jobs[1].at=1;
  s.tick();
  assert.deepEqual(s.order,[2,1,3,5]);
  s.working.delete(5);
  s.busy.delete(5);
  s.tick();
  assert.deepEqual(s.order,[2,1,3,5,5]);
});
test('mạng máy chung nhóm, cùng proxy khác mật khẩu, khác user',()=>{
  const s=setup(['',undefined,A+':x:p',A+':x:q',A+':y:p'],0);
  s.tick();
  assert.deepEqual(s.order,[1,3,5,2,4]);
});
test('ưu tiên reset khi bằng tải, bỏ qua tài khoản bị chặn',()=>{
  const s=setup([A,A,B,C,C,C,C],0);
  s.accounts[1].usage=Date.now()+60000;
  s.accounts[2].usage=Date.now()+120000;
  s.accounts[3].block={reason:'proxy'};
  s.accounts[4].checkpoint=true;
  s.accounts[5].enabled=false;
  s.accounts[6].status='login';
  s.tick();
  assert.deepEqual(s.order,[2,3,1]);
});
test('không tăng tải khi không giao được, tránh tài khoản vừa quá tải',()=>{
  const s=setup([A,B,A],0,1);
  s.jobs[0].tried=[1];
  s.jobs[0].busyAt=2;
  s.tick();
  assert.deepEqual(s.order,[3]);
});
test('prompt chờ proxy hồi phục không chuyển tài khoản',()=>{
  const s=setup([A,B],0);
  s.accounts[0].block={reason:'proxy'};
  s.jobs[0].at=1;
  s.tick();
  assert.deepEqual(s.order,[2]);
  assert.equal(s.jobs[0].status,'queued');
});
test('đã thử hết tài khoản thì báo lỗi',()=>{
  const s=setup([A,B],0,1);
  s.jobs[0].tried=[1,2];
  s.tick();
  assert.equal(s.jobs[0].status,'error');
});
test('1.000 lượt thay luồng với nhóm lệch kích thước và thứ tự hoàn tất thay đổi',()=>{
  const keys=[A,B,C,''].flatMap((k,i)=>Array(2+i*3).fill(k));
  const s=setup(keys,13,1013);
  let seed=42;
  for(let round=0;round<=1000;round++){
    const active=new Set(s.working);
    const start=s.order.length;
    s.tick();
    assert.equal(s.working.size,13);
    for(const id of s.order.slice(start)){
      const load=k=>[...active].filter(x=>keys[x-1]===k).length;
      const free=keys.filter((_,i)=>!active.has(i+1));
      assert.equal(load(keys[id-1]),Math.min(...free.map(load)));
      active.add(id);
    }
    seed=seed*16807%2147483647;
    const done=[...s.working][seed%13];
    s.working.delete(done);
    s.busy.delete(done);
  }
  assert.equal(s.order.length,1013);
});
