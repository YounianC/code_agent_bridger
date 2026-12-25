import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, parsePublicUrl, saveConfig } from '../src/config.js';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-')); }

test('save then load roundtrip, defaults filled', () => {
  const dir = tmpDir();
  saveConfig({ appId: 'a', appSecret: 's', ownerOpenId: 'ou_x' }, dir);
  const cfg = loadConfig(dir);
  expect(cfg.appId).toBe('a');
  expect(cfg.ownerOpenId).toBe('ou_x');
  expect(cfg.port).toBe(8747);
  expect(cfg.maxConcurrent).toBe(4);
  expect(cfg.claudeBin).toBe('claude');
});

test('config file has 600 permission', () => {
  const dir = tmpDir();
  saveConfig({ appId: 'a', appSecret: 's', ownerOpenId: 'ou_x' }, dir);
  const mode = fs.statSync(path.join(dir, 'config.json')).mode & 0o777;
  expect(mode).toBe(0o600);
});

test('load without file throws helpful error', () => {
  expect(() => loadConfig(tmpDir())).toThrow(/bridge setup/);
});

test('web defaults: webPort 8748 and empty publicUrl', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cfg-web-'));
  saveConfig({ appId: 'a', appSecret: 's', ownerOpenId: 'ou' }, dir);
  const cfg = loadConfig(dir);
  expect(cfg.webPort).toBe(8748);
  expect(cfg.publicUrl).toBe('');
});

test('parsePublicUrl: empty is unset, a good address is normalized, a bad one says what is wrong', () => {
  expect(parsePublicUrl('')).toBeNull();
  expect(parsePublicUrl(undefined)).toBeNull();
  expect(parsePublicUrl(' https://Bridge.example.com/ ')).toEqual({ base: 'https://bridge.example.com', host: 'bridge.example.com' });
  expect(parsePublicUrl('http://127.0.0.1:8748')).toEqual({ base: 'http://127.0.0.1:8748', host: '127.0.0.1:8748' });
  const err = (v: unknown) => (parsePublicUrl(v) as { error: string }).error;
  for (const v of ['bridge.example.com', 'bridge.example.com:443', 'ftp://x.example.com', 'https://', 'not a url']) {
    expect(err(v)).toContain('https://');
    expect(err(v)).toContain(v);
  }
  expect(err('https://b.example.com/app')).toContain('路径');
  expect(err('https://b.example.com/?a=1')).toContain('路径');
  expect(err('https://b.example.com/#/')).toContain('路径');
  expect(err(8748)).toContain('字符串');
});
