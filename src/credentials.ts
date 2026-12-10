import { promises as fs } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import * as crypto from 'crypto';

/**
 * Credential storage.
 *
 * Credentials live in one file, `credentials.v2.json`, in the store directory
 * (`~/.restaurant-mcp`, or `RESTAURANT_MCP_DIR`). The file is encrypted with
 * AES-256-GCM under a random 256-bit key that is kept in the operating
 * system's keychain (macOS Keychain, Windows Credential Manager, or the Linux
 * Secret Service). Only the key goes in the keychain, because some keychains
 * cap the size of an entry and browser cookie strings exceed it.
 *
 * Where no keychain is reachable (a headless Linux box, or
 * `RESTAURANT_MCP_KEYCHAIN=off`), the file is written unencrypted with mode
 * 0600 and says so in its `mode` field.
 *
 * A store that exists but cannot be unlocked is never treated as empty and is
 * never overwritten: every read and write throws a CredentialStoreError.
 */

const KEYCHAIN_SERVICE = 'restaurant-mcp';
const KEYCHAIN_ACCOUNT = 'credential-store-key';
const STORE_FILE = 'credentials.v2.json';
const LEGACY_FILE = 'credentials.enc';

export class CredentialStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialStoreError';
  }
}

/** Where the store's encryption key is kept. `get` resolves null when there is no key yet. */
export interface Keyring {
  get(): Promise<string | null>;
  set(value: string): Promise<void>;
}

export type StorageMode = 'os-keychain' | 'plaintext-file' | 'none';

export type CredentialKey =
  | 'resy-api-key'
  | 'resy-auth-token'
  | 'resy-email'
  | 'resy-password'
  | 'opentable-token'
  | 'opentable-auth-cookie'
  | 'opentable-phone'
  | 'opentable-cookies'
  | 'opentable-csrf'
  | 'opentable-hashes';

interface CredentialStore {
  [key: string]: string;
}

type StoreFile =
  | { version: 2; mode: 'os-keychain'; iv: string; tag: string; data: string }
  | { version: 2; mode: 'plaintext-file'; store: CredentialStore };

export function storeDir(): string {
  return process.env.RESTAURANT_MCP_DIR || join(homedir(), '.restaurant-mcp');
}

export function storePath(): string {
  return join(storeDir(), STORE_FILE);
}

// ---------------------------------------------------------------------------
// Keychain access
// ---------------------------------------------------------------------------

let keyringOverride: Keyring | null | undefined;
let warnedPlaintext = false;

/** Replace the OS keychain (tests). Pass null for "no keychain", undefined to restore the default. */
export function setKeyringForTests(keyring: Keyring | null | undefined): void {
  keyringOverride = keyring;
  warnedPlaintext = false;
}

async function getKeyring(): Promise<Keyring | null> {
  if (keyringOverride !== undefined) return keyringOverride;
  if (process.env.RESTAURANT_MCP_KEYCHAIN === 'off') return null;
  try {
    const { AsyncEntry } = await import('@napi-rs/keyring');
    // On Linux, require the Secret Service. The package's default falls back to
    // the kernel keyring, which is cleared on reboot and would strand the store.
    const entry = new AsyncEntry(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, { linux: { store: 'secret-service' } });
    return {
      get: () => entry.getPassword(),
      set: (value: string) => entry.setPassword(value),
    };
  } catch (error) {
    // Not installed at all: the checkout was updated without `npm install`.
    // Say so, rather than quietly storing credentials unencrypted.
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === 'ERR_MODULE_NOT_FOUND' && message.includes("'@napi-rs/keyring'")) {
      throw new CredentialStoreError(
        'The @napi-rs/keyring package is missing. Run `npm install` in the restaurant-mcp directory.'
      );
    }
    // Installed, but with no native build for this platform.
    return null;
  }
}

/** The existing key, or null when there is no keychain or it cannot be read. */
async function readKey(): Promise<Buffer | null> {
  const keyring = await getKeyring();
  if (!keyring) return null;
  let encoded: string | null;
  try {
    encoded = await keyring.get();
  } catch {
    return null;
  }
  if (!encoded) return null;
  const key = Buffer.from(encoded, 'base64');
  return key.length === 32 ? key : null;
}

/** The existing key, or a new one saved to the keychain. Null when no keychain is usable. */
async function readOrCreateKey(): Promise<Buffer | null> {
  const keyring = await getKeyring();
  if (!keyring) return null;
  try {
    const existing = await keyring.get();
    if (existing) {
      const key = Buffer.from(existing, 'base64');
      if (key.length === 32) return key;
      throw new CredentialStoreError(
        `The "${KEYCHAIN_SERVICE}" keychain entry does not hold a valid key. Remove it and re-run setup.`
      );
    }
    await keyring.set(crypto.randomBytes(32).toString('base64'));
    // Use what the keychain hands back, so two processes starting at once agree.
    const stored = await keyring.get();
    const key = stored ? Buffer.from(stored, 'base64') : null;
    return key && key.length === 32 ? key : null;
  } catch (error) {
    if (error instanceof CredentialStoreError) throw error;
    return null;
  }
}

// ---------------------------------------------------------------------------
// File format
// ---------------------------------------------------------------------------

function encrypt(store: CredentialStore, key: Buffer): StoreFile {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(store), 'utf8'), cipher.final()]);
  return {
    version: 2,
    mode: 'os-keychain',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decrypt(file: Extract<StoreFile, { mode: 'os-keychain' }>, key: Buffer): CredentialStore {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(file.data, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

/**
 * Stores written before version 2 were AES-256-GCM under a key derived from
 * the home directory path. That key is reproducible by anyone who can read the
 * file, so it is read once here and replaced.
 */
function decryptLegacy(encrypted: Buffer): CredentialStore | null {
  try {
    const key = crypto.scryptSync(`${homedir()}-restaurant-mcp-v1`, 'restaurant-mcp-salt', 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 16));
    decipher.setAuthTag(encrypted.subarray(16, 32));
    const plain = Buffer.concat([decipher.update(encrypted.subarray(32)), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch {
    return null;
  }
}

async function readIfExists(path: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new CredentialStoreError(`Cannot read ${path}: ${(error as Error).message}`);
  }
}

const LOCKED_HELP =
  'It has not been changed. Unlock or allow access to the OS keychain and try again, ' +
  'or delete the file and re-run `npm run setup` in a terminal.';

/** Read the current store. Null when there is none; throws when it cannot be unlocked. */
async function readStore(): Promise<CredentialStore | null> {
  const path = storePath();
  const raw = await readIfExists(path);
  if (!raw) return null;

  let file: StoreFile;
  try {
    file = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new CredentialStoreError(`${path} is not a valid credential store. ${LOCKED_HELP}`);
  }
  if (file.version !== 2) {
    throw new CredentialStoreError(`${path} has an unsupported version. ${LOCKED_HELP}`);
  }
  if (file.mode === 'plaintext-file') return file.store;
  const key = await readKey();
  if (!key) {
    throw new CredentialStoreError(
      `${path} is encrypted, and its key could not be read from the OS keychain. ${LOCKED_HELP}`
    );
  }
  try {
    return decrypt(file, key);
  } catch {
    throw new CredentialStoreError(
      `${path} could not be decrypted with the key in the OS keychain. ${LOCKED_HELP}`
    );
  }
}

/**
 * Load the store, migrating one from before version 2 if that is all there is.
 * Must run under the write lock, because migration writes.
 */
async function loadLocked(): Promise<CredentialStore> {
  const current = await readStore();
  if (current) return current;

  const legacyPath = join(storeDir(), LEGACY_FILE);
  const legacyRaw = await readIfExists(legacyPath);
  if (legacyRaw) {
    const legacy = decryptLegacy(legacyRaw);
    if (legacy) {
      await saveCredentials(legacy);
      await fs.rm(legacyPath, { force: true });
      return legacy;
    }
  }
  return {};
}

async function loadCredentials(): Promise<CredentialStore> {
  // The common case needs no lock. Only a first run after upgrading migrates.
  return (await readStore()) ?? withWriteLock(loadLocked);
}

async function saveCredentials(store: CredentialStore): Promise<void> {
  const dir = storeDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const key = await readOrCreateKey();
  let file: StoreFile;
  if (key) {
    file = encrypt(store, key);
  } else {
    file = { version: 2, mode: 'plaintext-file', store };
    if (!warnedPlaintext) {
      warnedPlaintext = true;
      console.error(
        `restaurant-mcp: no OS keychain is available, so ${storePath()} is stored unencrypted (file mode 0600).`
      );
    }
  }

  // Write to a temp file and rename, so a crash cannot leave a half-written store.
  const tmp = join(dir, `${STORE_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(file), { mode: 0o600 });
  await fs.rename(tmp, storePath());
}

// Serialise read-modify-write cycles within this process.
let writeQueue: Promise<unknown> = Promise.resolve();
function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.catch(() => undefined);
  return run;
}

/** How the store on disk is protected right now. */
export async function getStorageMode(): Promise<StorageMode> {
  const raw = await readIfExists(storePath());
  if (!raw) return 'none';
  try {
    const file = JSON.parse(raw.toString('utf8')) as StoreFile;
    return file.mode === 'plaintext-file' ? 'plaintext-file' : 'os-keychain';
  } catch {
    return 'none';
  }
}

// Map credential keys to environment variable names
const ENV_VAR_MAP: Record<CredentialKey, string> = {
  'resy-api-key': 'API_KEY',
  'resy-auth-token': 'RESY_AUTH_TOKEN',
  'resy-email': 'RESY_EMAIL',
  'resy-password': 'RESY_PASSWORD',
  'opentable-token': 'OPENTABLE_TOKEN',
  'opentable-auth-cookie': 'OPENTABLE_AUTH_COOKIE',
  'opentable-phone': 'OPENTABLE_PHONE',
  'opentable-cookies': 'OPENTABLE_COOKIES',
  'opentable-csrf': 'OPENTABLE_CSRF',
  'opentable-hashes': 'OPENTABLE_HASHES',
};

export async function getCredential(key: CredentialKey): Promise<string | null> {
  // First check environment variables (for cloud deployments)
  const envVar = ENV_VAR_MAP[key];
  if (envVar && process.env[envVar]) {
    return process.env[envVar] as string;
  }

  // Fall back to the local credential store
  const store = await loadCredentials();
  return store[key] || null;
}

/**
 * Read a credential from the local store only, ignoring environment variables.
 * Used for values the server itself refreshes (e.g. Resy auth tokens), where a
 * stale env var must not shadow the newer stored value.
 */
export async function getStoredCredential(key: CredentialKey): Promise<string | null> {
  const store = await loadCredentials();
  return store[key] || null;
}

export async function setCredential(key: CredentialKey, value: string): Promise<void> {
  await setCredentials({ [key]: value });
}

/** Store several credentials in one write. */
export async function setCredentials(values: Partial<Record<CredentialKey, string>>): Promise<void> {
  await withWriteLock(async () => {
    const store = await loadLocked();
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) store[key] = value;
    }
    await saveCredentials(store);
  });
}

export async function deleteCredential(key: CredentialKey): Promise<boolean> {
  return withWriteLock(async () => {
    const store = await loadLocked();
    if (key in store) {
      delete store[key];
      await saveCredentials(store);
      return true;
    }
    return false;
  });
}

export async function getAllCredentialKeys(): Promise<CredentialKey[]> {
  const store = await loadCredentials();
  return Object.keys(store) as CredentialKey[];
}

export function maskCredential(value: string): string {
  if (value.length <= 4) {
    return '*'.repeat(value.length);
  }
  return value.slice(0, 2) + '*'.repeat(value.length - 4) + value.slice(-2);
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return maskCredential(email);
  const maskedLocal = local.length <= 2
    ? '*'.repeat(local.length)
    : local[0] + '*'.repeat(local.length - 2) + local[local.length - 1];
  return `${maskedLocal}@${domain}`;
}

export interface AuthStatus {
  platform: 'resy' | 'opentable';
  hasApiKey: boolean;
  hasAuthToken: boolean;
  hasLogin: boolean;
  email?: string;
  phone?: string;
}

export async function getResyAuthStatus(): Promise<AuthStatus> {
  const [apiKey, authToken, email, password] = await Promise.all([
    getCredential('resy-api-key'),
    getCredential('resy-auth-token'),
    getCredential('resy-email'),
    getCredential('resy-password'),
  ]);

  return {
    platform: 'resy',
    hasApiKey: !!apiKey,
    hasAuthToken: !!authToken,
    hasLogin: !!email && !!password,
    email: email ? maskEmail(email) : undefined,
  };
}

export async function getOpenTableAuthStatus(): Promise<AuthStatus> {
  const [authCookie, phone] = await Promise.all([
    getCredential('opentable-auth-cookie'),
    getCredential('opentable-phone'),
  ]);

  return {
    platform: 'opentable',
    hasApiKey: false,
    hasAuthToken: !!authCookie,
    hasLogin: !!phone,
    phone: phone ? maskCredential(phone) : undefined,
  };
}
