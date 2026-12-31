const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { MuseSession } = require('./muse');

test('Đọc Cài đặt bằng Playwright trên Muse giả lập', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const mode of ['vi', 'en', 'slow', 'menu', 'reload', 'missing', 'extra', 'chat', 'covered', 'disabled', 'absent', 'lateButton', 'inert', 'connecting', 'popup']) {
    await t.test(mode, async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      const session = Object.create(MuseSession.prototype);
      session.page = page;
      session.open = async () => {};
      let visits = 0;
      await page.route('**/*', route => {
        visits++;
        const absent = mode === 'missing' || mode === 'chat' || (mode === 'reload' && visits === 1);
        const section = absent ? 'Language' : mode === 'en' ? '<div>Usage</div>Free plan<br>17% used' :
          '<div>Mức sử dụng</div>Gói miễn phí<br>Giới hạn hàng tuần sẽ đặt lại vào 7 tháng 1<br>' +
          (mode === 'extra' ? '' : 'Đã dùng 0%') + '<div>Token bổ sung</div>Đã dùng 32% (còn 2 tỷ token)';
        return route.fulfill({contentType:'text/html; charset=utf-8', body:
          '<textarea placeholder="chat"></textarea><div role="dialog" hidden>Usage<br>99% used</div>' +
          '<button aria-label="Settings" aria-haspopup="menu">Open</button><button role="menuitem" hidden>Settings</button>' +
          '<div role="dialog" id="dlg" hidden>Loading</div><script>' +
          'let attempts=0;const [btn,item]=document.querySelectorAll("button");' +
          'btn.onclick=e=>{if(e.isTrusted && ++attempts>'+ (mode === 'menu' ? 1 : 0) +')item.hidden=false};' +
          'item.onclick=()=>{item.hidden=true;dlg.hidden=false;setTimeout(()=>dlg.innerHTML=' +
          JSON.stringify('<div>90% used</div>'+section+'<div>Ngôn ngữ</div>98% used')+','+(mode==='slow'?9100:20)+')};' +
          'document.onkeydown=e=>{if(e.key==="Escape")dlg.hidden=true};</script>'});
      });
      // Rút ngắn riêng timeout của trang giả khi thiếu số liệu.
      if (['reload','missing','extra','chat'].includes(mode)) await page.addInitScript(() => {
        const real = window.setTimeout;
        window.setTimeout = (fn,ms) => real(fn,ms===20000?250:ms);
      });
      await page.goto('http://mock.invalid/');
      const diagnostics = [];
      if (['covered','disabled','absent'].includes(mode)) {
        await page.evaluate(mode => {
          const btn = document.querySelector('button');
          if (mode === 'covered') document.body.insertAdjacentHTML('beforeend',
            '<div role="dialog" style="position:fixed;inset:0">Notifications SECRET_MARKER</div>');
          if (mode === 'disabled') btn.disabled = true;
          if (mode === 'absent') btn.remove();
        },mode);
        await assert.rejects(session.waitSettings(page.locator('button').first(),diagnostics,400), e=>e.usageMenu);
        assert.equal(diagnostics.length,1);
        assert.equal(diagnostics[0].button,mode==='absent'?'missing':mode);
        if(mode==='covered') {
          assert.equal(diagnostics[0].modal,true);
          assert.ok(!JSON.stringify(diagnostics).includes('SECRET_MARKER'));
        }
        return;
      }
      const gated = ['lateButton','inert','connecting','popup'].includes(mode);
      if (gated) await page.evaluate(mode => {
        const btn = document.querySelector('button');
        const notice = document.createElement('div');
        document.body.append(notice);
        if(mode==='lateButton') btn.hidden=true;
        if(mode==='inert') btn.inert=true;
        if(mode==='connecting') notice.textContent='Đang kết nối…';
        if(mode==='popup') notice.setAttribute('role','dialog');
        window.early=false;
        btn.addEventListener('click',()=>{if(notice.isConnected)window.early=true});
        setTimeout(()=>{btn.hidden=false;btn.inert=false;notice.remove()},mode==='lateButton'?5300:500);
      },mode);
      const read = session.readUsage({checkOnly:mode!=='chat',diagnostics});
      if (['missing','extra','chat'].includes(mode)) {
        await assert.rejects(read, e=>e.usageMenu && /Mức sử dụng/.test(e.message));
      } else {
        const usage = await read;
        if(gated) {
          assert.equal(await page.evaluate(()=>window.early),false);
          assert.deepEqual(diagnostics,[]);
        }
        assert.equal(usage.planUsed, mode==='en'?17:0);
        if(mode!=='en') {
          assert.equal(usage.extraUsed,32);
          assert.match(usage.reset,/7 tháng 1/);
        }
      }
      assert.equal(visits,['missing','extra','reload'].includes(mode)?2:1);
    });
  }
});

test('Lượt kiểm tra sau 5 phút không lặp và bỏ qua trạng thái đã thay đổi',async()=>{
  const src=require('fs').readFileSync(require.resolve('./server'),'utf8');
  const part=(start,end)=>src.slice(src.indexOf(start),src.indexOf(end,src.indexOf(start)));
  for(const mode of ['normal','off','busy','updated','blocked','checkpoint','holding','newCheck']){
    const a={enabled:true,cookie:'mock',id:1,status:'new'}, timers=[];
    let calls=0;
    const noop=()=>{};
    const env={accounts:[a], busy:new Set(),resetting:new Set(),holders:new Set(),askLogin:new Set(),
      stopping:false,MIN:60000,checkSlots:()=>1,geoOf:()=>null,findGeo:noop,dropSession:noop,tick:noop,saveAcc:noop,
      setTimeout(fn,ms){assert.equal(ms,300000);timers.push(fn);return {unref:noop}},
      readUsage:async()=>{calls++;throw Object.assign(new Error('Không thấy mục Mức sử dụng'),{usageMenu:true})}};
    const check=require('vm').runInNewContext(part('const usageRetries =','const working =')+
      part('const checkQueue =','setTimeout(reopen')+part('function queueCheck(', '// Nút Kiểm tra:')+'checkAccount',env);
    await check(a);
    assert.equal(a.lastCheck.reason,'Không thấy mục Mức sử dụng');
    if(mode==='off')a.enabled=false;
    if(mode==='busy')env.busy.add(1);
    if(mode==='updated')a.usage={checkedAt:a.lastCheck.at+1};
    if(mode==='blocked')a.block={reason:'proxy'};
    if(mode==='checkpoint')a.checkpoint=true;
    if(mode==='holding')env.holders.add(1);
    if(mode==='newCheck')a.lastCheck={result:'ok'};
    timers.shift()();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls,mode==='normal'?2:1);
    assert.equal(timers.length,0);
  }
});
