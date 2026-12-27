import {
  createEncryptionKeyring,
  type EncryptionKeyring,
} from "../../src/secret.js";

/**
 * 测试用拆分密钥字段：四把密钥互不相同，遗留 APP_SECRET 仅作
 * v1 历史密文解密。各测试构造 ApiConfig 字面量时展开本对象，
 * 避免每处重复填写且保证与生产拆分口径一致。
 */
export const TEST_LEGACY_SECRET = "12345678901234567890123456789012";
export const TEST_WORKER_INTERNAL_SECRET =
  "test-worker-internal-secret-0123456789";
export const TEST_DATA_ENCRYPTION_KEY = "test-data-encryption-key-0123456789";
export const TEST_STORAGE_SIGNING_KEY = "test-storage-signing-key-0123456789";
export const TEST_AUTH_HASH_KEY = "test-auth-hash-key-0123456789012345";

export function testKeyring(legacySecret: string = TEST_LEGACY_SECRET): EncryptionKeyring {
  return createEncryptionKeyring({
    currentKeyId: "k1",
    currentKey: TEST_DATA_ENCRYPTION_KEY,
    legacySecret,
  });
}

export function testSecretFields(legacySecret: string = TEST_LEGACY_SECRET) {
  return {
    workerInternalSecret: TEST_WORKER_INTERNAL_SECRET,
    dataEncryptionKeyring: testKeyring(legacySecret),
    storageSigningKey: TEST_STORAGE_SIGNING_KEY,
    authHashKey: TEST_AUTH_HASH_KEY,
    legacyAppSecret: legacySecret,
    secretsDerivedFromLegacy: false,
    oidcAllowedIssuers: [] as string[],
    webhookAllowPrivateTargets: false,
  };
}
