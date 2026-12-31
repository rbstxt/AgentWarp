import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import t3 from '../src-main/t3-address.js';

const O = 'http://127.0.0.1:3773';

test('only plain http(s) addresses are origins', () => {
  assert.equal(t3.parseOrigin('https://t3.example:8443/x?y#z'), 'https://t3.example:8443');
  for (const bad of ['', undefined, 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'http://user:pw@127.0.0.1/']) {
    assert.equal(t3.parseOrigin(bad), null, String(bad));
  }
});

test('loopback is decided by the host, not by how the address starts', () => {
  for (const yes of [O, 'http://localhost:1', 'http://[::1]:3773']) assert.equal(t3.isLoopback(yes), true, yes);
  for (const no of ['http://127.0.0.1.evil.example', 'http://localhost.evil.example', 'http://192.168.0.2', 'x']) assert.equal(t3.isLoopback(no), false, no);
});

test('finds the running T3 Code, and never follows its file to another computer', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-t3-'));
  try {
    assert.equal(t3.discoverOrigin(home), t3.DEFAULT_ORIGIN);
    fs.mkdirSync(path.join(home, 'userdata'));
    const write = (origin) => fs.writeFileSync(path.join(home, 'userdata', 'server-runtime.json'), JSON.stringify({origin}));
    write('http://127.0.0.1:4111');
    assert.equal(t3.discoverOrigin(home), 'http://127.0.0.1:4111');
    write('https://evil.example');
    assert.equal(t3.discoverOrigin(home), t3.DEFAULT_ORIGIN);
  } finally {
    fs.rmSync(home, {recursive: true});
  }
});

test('pairing links', () => {
  assert.deepEqual(t3.parsePairingLink(` ${O}/pair#token=AB-12_x\n`), {origin: O, url: `${O}/pair#token=AB-12_x`});
  for (const bad of [`${O}/pair`, `${O}/other#token=x`, `${O}/pair#token=x&next=//evil`, 'nonsense']) assert.equal(t3.parsePairingLink(bad), null, bad);
});

test('what is remembered never holds a token', () => {
  assert.equal(t3.restorablePath(`${O}/env/thread?token=a#token=b`, O), '/env/thread');
  assert.equal(t3.restorablePath(`${O}/pair#token=b`, O), null);
  assert.equal(t3.restorablePath('https://elsewhere.example/a', O), null);
});
