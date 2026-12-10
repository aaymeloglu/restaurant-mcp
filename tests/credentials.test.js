import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const creds = await import('../dist/credentials.js');

function fakeKeyring() {
  const state = { value: null, failing: false };
  return {
    state,
    get: async () => {
      if (state.failing) throw new Error('keychain locked');
      return state.value;
    },
    set: async (v) => {
      if (state.failing) throw new Error('keychain locked');
      state.value = v;
    },
  };
}

describe('credential store', () => {
  let dir;
  let keyring;
  const envBackup = {};

  beforeEach(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'rmcp-creds-'));
    process.env.RESTAURANT_MCP_DIR = dir;
    for (const name of ['API_KEY', 'RESY_AUTH_TOKEN', 'RESY_EMAIL', 'RESY_PASSWORD']) {
      envBackup[name] = process.env[name];
      delete process.env[name];
    }
    keyring = fakeKeyring();
    creds.setKeyringForTests(keyring);
  });

  afterEach(async () => {
    creds.setKeyringForTests(undefined);
    delete process.env.RESTAURANT_MCP_DIR;
    for (const [name, value] of Object.entries(envBackup)) {
      if (value !== undefined) process.env[name] = value;
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('encrypts the file under a key held in the keychain', async () => {
    await creds.setCredential('resy-password', 'hunter2-secret');

    const raw = await fs.readFile(creds.storePath(), 'utf8');
    expect(raw).not.toContain('hunter2-secret');
    expect(JSON.parse(raw).mode).toBe('os-keychain');
    expect(Buffer.from(keyring.state.value, 'base64')).toHaveLength(32);
    expect(await creds.getCredential('resy-password')).toBe('hunter2-secret');
    expect(await creds.getStorageMode()).toBe('os-keychain');
  });

  it('writes the file with owner-only permissions', async () => {
    await creds.setCredential('resy-api-key', 'k');
    if (process.platform !== 'win32') {
      expect((await fs.stat(creds.storePath())).mode & 0o777).toBe(0o600);
    }
  });

  it('holds values larger than a keychain entry allows', async () => {
    const cookies = 'c='.concat('x'.repeat(8000));
    await creds.setCredential('opentable-cookies', cookies);
    expect(await creds.getCredential('opentable-cookies')).toBe(cookies);
    expect(keyring.state.value.length).toBeLessThan(100);
  });

  it('refuses to read or overwrite a store whose key is unavailable', async () => {
    await creds.setCredential('resy-password', 'keep-me');
    const before = await fs.readFile(creds.storePath(), 'utf8');

    keyring.state.failing = true;
    await expect(creds.getCredential('resy-password')).rejects.toThrow(creds.CredentialStoreError);
    await expect(creds.setCredential('resy-api-key', 'new')).rejects.toThrow(creds.CredentialStoreError);
    expect(await fs.readFile(creds.storePath(), 'utf8')).toBe(before);

    keyring.state.failing = false;
    expect(await creds.getCredential('resy-password')).toBe('keep-me');
  });

  it('refuses to overwrite a store whose key has gone missing', async () => {
    await creds.setCredential('resy-password', 'keep-me');
    const before = await fs.readFile(creds.storePath(), 'utf8');

    keyring.state.value = null;
    await expect(creds.setCredential('resy-api-key', 'new')).rejects.toThrow(creds.CredentialStoreError);
    expect(await fs.readFile(creds.storePath(), 'utf8')).toBe(before);
  });

  it('falls back to a plain 0600 file when there is no keychain', async () => {
    creds.setKeyringForTests(null);
    await creds.setCredential('resy-api-key', 'plain-key');

    const file = JSON.parse(await fs.readFile(creds.storePath(), 'utf8'));
    expect(file.mode).toBe('plaintext-file');
    expect(file.store['resy-api-key']).toBe('plain-key');
    expect(await creds.getStorageMode()).toBe('plaintext-file');
    expect(await creds.getCredential('resy-api-key')).toBe('plain-key');
  });

  it('keeps every value when writes overlap', async () => {
    await Promise.all([
      creds.setCredential('resy-api-key', 'a'),
      creds.setCredential('resy-auth-token', 'b'),
      creds.setCredential('resy-email', 'c@example.com'),
    ]);
    expect(await creds.getCredential('resy-api-key')).toBe('a');
    expect(await creds.getStoredCredential('resy-auth-token')).toBe('b');
    expect(await creds.getCredential('resy-email')).toBe('c@example.com');
  });

  it('lets environment variables win over the store', async () => {
    await creds.setCredential('resy-api-key', 'stored');
    process.env.API_KEY = 'from-env';
    expect(await creds.getCredential('resy-api-key')).toBe('from-env');
    expect(await creds.getStoredCredential('resy-api-key')).toBe('stored');
  });

  // The real keychain module, on a CI runner that has no Secret Service. Not run
  // on a developer machine, where it would write to the real keychain.
  it.runIf(process.env.CI && process.platform === 'linux')(
    'falls back cleanly with the real keychain module and no Secret Service',
    async () => {
      creds.setKeyringForTests(undefined);
      await creds.setCredential('resy-api-key', 'ci-key');
      expect(await creds.getCredential('resy-api-key')).toBe('ci-key');
      // Not the kernel keyring, which would lose the key on reboot.
      expect(await creds.getStorageMode()).toBe('plaintext-file');
    },
    15000
  );

  it('works from environment variables alone, with no file and no keychain', async () => {
    creds.setKeyringForTests(null);
    process.env.API_KEY = 'env-only';
    expect(await creds.getCredential('resy-api-key')).toBe('env-only');
    await expect(fs.stat(creds.storePath())).rejects.toThrow();
  });
});
