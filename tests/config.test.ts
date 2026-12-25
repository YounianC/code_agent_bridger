import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig } from '../src/config.js';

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
