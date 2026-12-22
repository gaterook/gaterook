/** The part of Electron's `safeStorage` that the stores of the main process need (async API; a fake in tests). */
export interface SafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  /** Linux only: the password store Chromium picked. */
  getSelectedStorageBackend?(): string;
}
