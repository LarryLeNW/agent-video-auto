/** Encrypts account secrets at rest. The Electron build uses OS-level encryption (DPAPI on Windows). */
export interface SecretBox {
  encrypt(plain: string): string;
  decrypt(stored: string): string;
}

/** No encryption: for tests, or when the OS keychain is unavailable. */
export const plainSecretBox: SecretBox = {
  encrypt: (plain) => `raw:${plain}`,
  decrypt: (stored) => (stored.startsWith('raw:') ? stored.slice(4) : stored),
};
