import { describe, expect, it } from 'vitest';
import { describeDevice, parseHints } from '../src/lib/deviceModel.js';
import { getApp, newTenant } from './helpers.js';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const IPAD_AS_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15';
const CHROME_ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const SAMSUNG_INTERNET = 'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36';
const FIREFOX_ANDROID = 'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0';

describe('describeDevice: the phone as its browser describes it, never guessed', () => {
  it('iPhone: Apple iPhone with its iOS version, the model is never invented', () => {
    expect(describeDevice(IPHONE)).toMatchObject({ brand: 'Apple', model: 'iPhone', exact: false, os: 'iOS', osVersion: '17.5.1', label: 'Apple iPhone' });
  });
  it('iPad presenting itself as a Mac: an iPad only when the app says the screen is a touch screen', () => {
    expect(describeDevice(IPAD_AS_MAC, { touch: true })).toMatchObject({ model: 'iPad', os: 'iPadOS', osVersion: '18.2', exact: false });
    expect(describeDevice(IPAD_AS_MAC, { touch: false })).toMatchObject({ model: 'Mac', os: 'macOS' });
  });
  it('Android Chrome: the client hints give the model and the real version; the frozen "Android 10; K" is never shown', () => {
    expect(describeDevice(CHROME_ANDROID)).toMatchObject({ brand: null, model: null, os: 'Android', osVersion: null, label: 'Android' });
    expect(describeDevice(CHROME_ANDROID, { model: 'SM-S928B', platformVersion: '14.0.0' })).toMatchObject({
      brand: 'Samsung', model: 'Galaxy S24 Ultra', modelCode: 'SM-S928B', exact: true, osVersion: '14', label: 'Samsung Galaxy S24 Ultra',
    });
    expect(describeDevice(CHROME_ANDROID, { model: 'Pixel 8 Pro', platformVersion: '15.0.0' }).label).toBe('Google Pixel 8 Pro');
    expect(describeDevice(CHROME_ANDROID, { model: 'Redmi Note 13 Pro', platformVersion: '13' }).label).toBe('Xiaomi Redmi Note 13 Pro');
  });
  it('an unknown code is shown as it is, without a brand it does not spell; an unknown Samsung code stays a code', () => {
    expect(describeDevice(CHROME_ANDROID, { model: '23090RA98G', platformVersion: '14.0.0' })).toMatchObject({ brand: null, model: '23090RA98G', label: 'Android · 23090RA98G' });
    expect(describeDevice(CHROME_ANDROID, { model: 'SM-X999Z' }).label).toBe('Samsung SM-X999Z');
  });
  it('a model already in the User-Agent (Samsung Internet) is used; Firefox gives none', () => {
    expect(describeDevice(SAMSUNG_INTERNET)).toMatchObject({ label: 'Samsung Galaxy S24 Ultra', osVersion: '14' });
    expect(describeDevice(FIREFOX_ANDROID)).toMatchObject({ model: null, os: 'Android', osVersion: '14', label: 'Android' });
  });
  it('hints from the phone are checked', () => {
    expect(parseHints('{"model":"SM-A556E<script>","platformVersion":"14.0.0","touch":true}')).toEqual({ model: 'SM-A556Escript', platformVersion: '14', touch: true });
    expect(parseHints('not json')).toBeNull();
    expect(parseHints('x'.repeat(400))).toBeNull();
  });
});

describe('Authorized phones: model kept at pairing, refreshed on connection', () => {
  it('names the phone after its model, keeps two identical phones apart, and updates a phone paired before', async () => {
    const { api } = await newTenant();
    const app = await getApp();
    const claim = async (ua: string, hints?: object) => {
      const code = (await api.post('/scanner/pairings', {})).body.data.token;
      const res = await app.inject({ method: 'POST', url: '/api/v1/scanner/device/claim', headers: { 'user-agent': ua, ...(hints ? { 'x-scanner-hints': JSON.stringify(hints) } : {}) }, payload: { code } });
      return res.json().data;
    };
    const a = await claim(CHROME_ANDROID, { model: 'SM-S928B', platformVersion: '14.0.0' });
    const b = await claim(CHROME_ANDROID, { model: 'SM-S928B', platformVersion: '14.0.0' });
    expect([a.device.name, b.device.name]).toEqual(['Samsung Galaxy S24 Ultra', 'Samsung Galaxy S24 Ultra 2']);
    expect(a.device.id).not.toBe(b.device.id);
    expect(a.device.info).toMatchObject({ label: 'Samsung Galaxy S24 Ultra', os: 'Android', osVersion: '14' });

    // A phone paired with no hints (an older app): its next connection fills them in; its name is left as it is.
    const old = await claim(CHROME_ANDROID);
    expect(old.device.info.model).toBeNull();
    const session = await app.inject({ method: 'GET', url: '/api/v1/scanner/device/session', headers: { 'x-scanner-device': old.token, 'user-agent': CHROME_ANDROID, 'x-scanner-hints': JSON.stringify({ model: 'Pixel 8 Pro', platformVersion: '15' }) } });
    expect(session.json().data.device).toMatchObject({ name: 'Android', info: { label: 'Google Pixel 8 Pro', osVersion: '15' }, online: true });
    const list = (await api.get('/scanner/devices')).body.data.devices;
    expect(list.find((d: any) => d.id === old.device.id).info.label).toBe('Google Pixel 8 Pro');
  });
});
