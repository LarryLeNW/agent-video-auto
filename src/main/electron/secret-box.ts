import { safeStorage } from 'electron';
import { plainSecretBox, type SecretBox } from '../secrets';

/** OS-level encryption (DPAPI on Windows). Falls back to plain text where the OS offers none. */
export const electronSecretBox: SecretBox = {
  encrypt(plain) {
    if (!safeStorage.isEncryptionAvailable()) return plainSecretBox.encrypt(plain);
    return `enc:${safeStorage.encryptString(plain).toString('base64')}`;
  },
  decrypt(stored) {
    if (!stored.startsWith('enc:')) return plainSecretBox.decrypt(stored);
    return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
  },
};
