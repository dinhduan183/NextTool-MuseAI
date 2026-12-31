const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { MuseSession } = require('./muse');

function box(type, bytes) {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + bytes.length);
  h.write(type, 4);
  return Buffer.concat([h, bytes]);
}
const mp4 = Buffer.concat([box('ftyp', Buffer.from('isom')), box('mdat', Buffer.alloc(12000)),
  box('moov', Buffer.from('vide'))]);

test('Tải nhanh hợp lệ không mở trình phát', async () => {
  const s = Object.create(MuseSession.prototype);
  s.grabPreview = async () => ({ buf: mp4 });
  s.saveVideo = () => assert.fail('Không được tải lần hai');
  assert.equal((await s.grabVideo('1')).buf, mp4);
});

test('Lưu dự phòng bằng Chromium ngầm', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const mode of ['missing', 'error', 'truncated', 'invalid', 'halt', 'disabled', 'unavailable']) {
    await t.test(mode, async t => {
      const s = Object.create(MuseSession.prototype);
      const page = s.page = await browser.newPage();
      t.after(() => page.close());
      s.grabPreview = async () => {
        if (mode === 'error') throw new Error('fetch failed');
        if (mode === 'truncated') return { buf: mp4.subarray(0, 11000) };
        return null;
      };
      const data = mode === 'invalid' ? Buffer.alloc(20000) : mp4;
      await page.setContent(`
        <button aria-label="Lựa chọn khác" onclick="window.wrong=true">...</button>
        <button data-tm-v="1" onclick="window.wrong=true">Video cũ</button>
        <button data-tm-v="2" onclick="viewer.showModal()">Video đã ghép</button>
        <dialog id="viewer"><video width="640" height="360"></video>
        <button aria-label="Lựa chọn khác" onclick="document.querySelector('a').hidden=false">...</button>
        <a hidden download="movie.mp4" href="data:video/mp4;base64,${data.toString('base64')}">Lưu</a></dialog>
        <script>Object.defineProperties(document.querySelector('video'),{readyState:{value:2},duration:{value:10}})</script>`);
      if (mode === 'disabled' || mode === 'unavailable') await page.evaluate(mode => {
        const btn = document.querySelector('dialog button');
        btn.setAttribute('aria-disabled','true');
        if (mode === 'disabled') setTimeout(() => btn.removeAttribute('aria-disabled'),700);
        else document.querySelector('dialog').insertAdjacentHTML('beforeend','<p>Không thể hiển thị file phương tiện</p>');
      }, mode);
      const got = await s.grabVideo('2', () => {}, () => mode === 'halt');
      if (['invalid','halt','unavailable'].includes(mode)) assert.equal(got, null);
      else assert.deepEqual(got.buf, mp4);
      assert.equal(await page.evaluate(() => !!window.wrong), false);
      await page.locator('dialog').waitFor({state:'hidden',timeout:2000});
    });
  }
});
