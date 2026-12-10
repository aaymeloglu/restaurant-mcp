export declare class CredentialStoreError extends Error {
    constructor(message: string);
}
/** Where the store's encryption key is kept. `get` resolves null when there is no key yet. */
export interface Keyring {
    get(): Promise<string | null>;
    set(value: string): Promise<void>;
}
export type StorageMode = 'os-keychain' | 'plaintext-file' | 'none';
export type CredentialKey = 'resy-api-key' | 'resy-auth-token' | 'resy-email' | 'resy-password' | 'opentable-token' | 'opentable-auth-cookie' | 'opentable-phone' | 'opentable-cookies' | 'opentable-csrf' | 'opentable-user-agent' | 'opentable-hashes';
export declare function storeDir(): string;
export declare function storePath(): string;
/** Replace the OS keychain (tests). Pass null for "no keychain", undefined to restore the default. */
export declare function setKeyringForTests(keyring: Keyring | null | undefined): void;
/** How the store on disk is protected right now. */
export declare function getStorageMode(): Promise<StorageMode>;
export declare function getCredential(key: CredentialKey): Promise<string | null>;
/**
 * Read a credential from the local store only, ignoring environment variables.
 * Used for values the server itself refreshes (e.g. Resy auth tokens), where a
 * stale env var must not shadow the newer stored value.
 */
export declare function getStoredCredential(key: CredentialKey): Promise<string | null>;
export declare function setCredential(key: CredentialKey, value: string): Promise<void>;
/** Store several credentials in one write. */
export declare function setCredentials(values: Partial<Record<CredentialKey, string>>): Promise<void>;
export declare function deleteCredential(key: CredentialKey): Promise<boolean>;
export declare function getAllCredentialKeys(): Promise<CredentialKey[]>;
export declare function maskCredential(value: string): string;
export declare function maskEmail(email: string): string;
export interface AuthStatus {
    platform: 'resy' | 'opentable';
    hasApiKey: boolean;
    hasAuthToken: boolean;
    hasLogin: boolean;
    email?: string;
    phone?: string;
}
export declare function getResyAuthStatus(): Promise<AuthStatus>;
export declare function getOpenTableAuthStatus(): Promise<AuthStatus>;
