const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const filename = path.join(__dirname, '..', 'olevod-ad-guard.user.js');
const core = fs.existsSync(filename) ? require(filename) : {};
const base = 'https://www.olevod.com/player/vod/4-46680-188.html';

test('blocks the reported Trip affiliate link on a trusted click', () => {
  const anchor = {
    href: 'https://sg.trip.com/?Allianceid=5769226&SID=149282477&utm_campaign=campaign&trip_sub1=example&trip_sub3=D11161229&locale=en-sg',
    closest: () => null,
  };
  assert.equal(core.blockLink({target:{closest:()=>anchor},isTrusted:true},base), true);
});

test('blocks changing Trip affiliate campaigns rather than fixed identifiers', () => {
  for (const href of [
    'https://sg.trip.com/?Allianceid=4456481&SID=290044532&trip_sub1=example&locale=en-sg',
    'https://sg.trip.com/?Allianceid=123&SID=456',
    'https://www.trip.com/?allianceid=789&sid=123',
  ]) {
    const anchor = {href,closest:()=>null};
    assert.equal(core.blockLink({target:{closest:()=>anchor},isTrusted:true},base),true);
  }
});

test('leaves ordinary Trip links and lookalike domains alone', () => {
  for (const href of ['https://sg.trip.com/', 'https://sg.trip.com/hotels/?locale=en-sg',
    'https://sg.trip.com/?Allianceid=',
    'https://sg.trip.com/?Allianceid=123',
    'https://sg.trip.com/?SID=456',
    'https://nottrip.com/?Allianceid=5769226&SID=149282477']) {
    assert.equal(core.isAdUrl(href,base),false);
  }
});

test('permits same-origin episodes and detail pages', () => {
  for (const url of ['/details-4-46680.html', '/player/vod/4-46680-189.html', base]) {
    assert.equal(core.allowPopup(url, base), true);
  }
});
test('rejects external, blank and script popup destinations', () => {
  for (const url of [undefined, '', 'about:blank', 'javascript:alert(1)', 'https://ads.example/', 'https://www.olevod.com.evil.example/', '//ads.example/']) {
    assert.equal(core.allowPopup(url, base), false);
  }
});
test('matches observed ad hosts without blocking similar legitimate domains', () => {
  assert.equal(core.isAdUrl('https://stats.54ads.com/tracking/click.gif', base), true);
  assert.equal(core.isAdUrl('https://sofwq9.ladyoffices.com/tag13/', base), true);
  assert.equal(core.isAdUrl('https://ju.bionomysolera.com/x', base), true);
  assert.equal(core.isAdUrl('https://not54ads.com/', base), false);
  assert.equal(core.isAdUrl('/player/vod/1.html', base), false);
});
test('window hook blocks popup calls and preserves native argument forwarding', () => {
  const calls = [];
  const result = {};
  const win = {location:{href:base}, open(...args) { calls.push([this,...args]); return result; }};
  const stats = {blockedPopups:0};
  core.protectOpen(win, stats);
  assert.equal(win.open('https://ads.example/','_blank'), null);
  assert.equal(stats.blockedPopups,1);
  assert.equal(calls.length,0);
  assert.equal(win.open('/details-4-46680.html','_blank','noopener'),result);
  assert.deepEqual(calls[0],[win,'/details-4-46680.html','_blank','noopener']);
  // Advertisers assigning a new open function must not remove protection.
  win.open = () => 'bypass';
  assert.equal(win.open('https://ads.example/'),null);
  assert.equal(stats.blockedPopups,2);
});

test('reprotecting a frame window after document replacement is harmless', () => {
  const win = {location:{href:base},open(){ throw new Error('popup escaped'); }};
  const stats = {blockedPopups:0};
  core.protectOpen(win,stats);
  assert.doesNotThrow(() => core.protectOpen(win,stats));
  assert.equal(win.open('https://sg.trip.com/'),null);
  assert.equal(stats.blockedPopups,1);
});

test('player pause clicks and ordinary site links are not swallowed', () => {
  assert.equal(core.blockLink({target:{closest:()=>null},isTrusted:true},base),false);
  const anchor = {href:base,closest:()=>null};
  assert.equal(core.blockLink({target:{closest:()=>anchor},isTrusted:true},base),false);
  anchor.href = 'https://example.org/legitimate-help';
  assert.equal(core.blockLink({target:{closest:()=>anchor},isTrusted:true},base),false);
});
test('blocks ad anchors and synthetic external links, including same-origin ad containers', () => {
  const anchor = {href:'https://sofwq9.ladyoffices.com/tag13/',closest:()=>null};
  const event = {target:{closest:()=>anchor},isTrusted:true};
  assert.equal(core.blockLink(event,base),true);
  anchor.href = 'https://unknown-ad.example/';
  event.isTrusted = false;
  assert.equal(core.blockLink(event,base),true);
  anchor.href = base;
  anchor.closest = () => ({});
  event.isTrusted = true;
  assert.equal(core.blockLink(event,base),true);
});

test('blocks detached synthetic anchor popups while preserving internal anchor clicks', () => {
  const followed = [];
  class Anchor {
    constructor(href) { this.href = href; }
    closest(selector) { return selector === 'a[href],area[href]' ? this : null; }
    click() { followed.push(this.href); }
  }
  const win = {HTMLAnchorElement:Anchor,location:{href:base}};
  const stats = {blockedLinks:0};
  core.protectAnchorClicks(win,stats);
  new Anchor('https://ads.example/').click();
  assert.equal(stats.blockedLinks,1);
  assert.equal(followed.length,0);
  new Anchor('/details-4-46680.html').click();
  assert.deepEqual(followed,['/details-4-46680.html']);
});
