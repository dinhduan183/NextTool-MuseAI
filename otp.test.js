const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mailboxApi, readMailbox, parseAccLine } = require('./autologin');

const API = 'https://tempmail.plus/api/mails?email=abc%40rover.info&limit=20&epin=';
const reply = (body, ok = true, status = 200) => ({ get: async () => ({ ok: () => ok, status: () => status, json: async () => body }) });
const mail = (mail_id, timestamp, subject, from_name = 'Meta', from_mail = 'notification@email.meta.com') => ({ mail_id, timestamp, subject, from_name, from_mail });

test('Nhận link tempmail.plus, giữ nguyên link Mailluna và link lạ', () => {
  for (const u of ['https://tempmail.plus/en/?abc@rover.info', 'https://tempmail.plus/?abc@rover.info', 'https://www.tempmail.plus/vi/?abc%40rover.info#!']) assert.equal(mailboxApi(u), API, u);
  assert.equal(mailboxApi('https://mailluna.io.vn/abc@x.com_read_mailbox_otp'), 'https://mailluna.io.vn/public/messages?email=abc%40x.com&limit=50');
  for (const u of ['', 'https://tempmail.plus/en/', 'https://otp.haiproxy.top/read?id=1', 'https://tempmail.plus.evil.com/?abc@rover.info']) assert.equal(mailboxApi(u), null, u);
});

test('Đọc dòng email | link không có mật khẩu', () => {
  assert.deepEqual(parseAccLine('abc@rover.info | https://tempmail.plus/en/?abc@rover.info'),
    { email: 'abc@rover.info', password: '', otpUrl: 'https://tempmail.plus/en/?abc@rover.info', proxy: '' });
});

test('Lấy mã mới nhất của Meta, bỏ qua thư không có mã và thư nơi khác', async () => {
  const r = await readMailbox(reply({ result: true, mail_list: [
    mail(5, 500, 'Code 999999', 'Shop', 'a@shop.com'), mail(4, 400, 'Important information about your Meta Account'),
    mail(2, 200, 'Use code 111111 to log in'), mail(3, 300, 'Use code 222222 to log in')] }), API);
  assert.equal(r.code, '222222');
  const again = await readMailbox(reply({ result: true, mail_list: [mail(6, 600, 'Use code 222222 to log in')] }), API);
  assert.notEqual(again.stamp, r.stamp);
});

test('Hộp thư trống thì chờ tiếp, hộp thư bị từ chối hoặc lỗi thì báo lý do', async () => {
  assert.equal((await readMailbox(reply({ result: true, mail_list: [] }), API)).code, null);
  await assert.rejects(readMailbox(reply({ result: false }), API), /mã PIN/);
  await assert.rejects(readMailbox(reply(null, false, 403), API), /403/);
});

test('Mailluna vẫn đọc như cũ', async () => {
  const r = await readMailbox(reply({ messages: [{ id: 1, received_at: 1, sender: 'Meta', subject: 'x', otp: '123456' }] }), 'x');
  assert.equal(r.code, '123456');
});
