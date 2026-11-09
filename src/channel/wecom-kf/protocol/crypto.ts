/**
 * 微信客服 (WeCom Kefu) callback crypto.
 *
 * WeCom encrypts every callback body with the same scheme as the other WeCom
 * callback products (企业微信/企业号 消息加解密):
 *
 *  - AES-256-CBC, `key = base64decode(EncodingAESKey + "=")` (32 bytes),
 *    `iv = key[0..16]`.
 *  - PKCS#7 padding with a **32-byte** block size (not AES's native 16).
 *  - plaintext layout:
 *      random(16) | msg_len(4, big-endian) | msg(utf8) | receiveid(utf8)
 *    where `receiveid` is the corpid for a self-built app / KF callback.
 *  - `signature = sha1(sorted([Token, timestamp, nonce, encrypt]).join(""))`.
 *
 * Everything here is pure/synchronous; no secrets are logged and no value ever
 * leaves this module except the decrypted plaintext and the ciphertext.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** EncodingAESKey is 43 base64 characters; with the trailing `=` it decodes to 32 bytes. */
const ENCODING_AES_KEY_CHARS = 43;
/** AES-256 key length in bytes. */
const AES_KEY_BYTES = 32;
/** CBC initialisation vector length; the first 16 bytes of the key. */
const IV_BYTES = 16;
/** Random prefix length in the plaintext layout. */
const RANDOM_BYTES = 16;
/** `msg_len` field length in the plaintext layout. */
const MSG_LEN_BYTES = 4;
/** WeCom pads to 32-byte blocks even though AES itself encrypts 16-byte blocks. */
const BLOCK_SIZE = 32;

/** Callback verification material configured in the WeCom admin console. */
export interface WecomKfCallbackCryptoOptions {
  /** Callback Token (arbitrary string chosen when configuring the callback URL). */
  token: string;
  /** 43-character EncodingAESKey (a trailing `=` is tolerated). */
  encodingAesKey: string;
  /** 企业ID (corpid): expected `receiveid` inside every decrypted payload. */
  corpId: string;
}

/** Encrypt/decrypt/verify helper for the WeCom callback URL handshake. */
export interface WecomKfCallbackCrypto {
  /** Constant-time check of the `msg_signature` query parameter. */
  verifySignature(signature: string, timestamp: string, nonce: string, encrypt: string): boolean;
  /** Decrypt a base64 `encrypt` payload; throws on malformed/foreign input. */
  decrypt(encrypt: string): string;
  /** Encrypt a plaintext reply (also used by the console self-check). */
  encrypt(plain: string): string;
}

/**
 * Decode an EncodingAESKey into the 32-byte AES key.
 *
 * WeCom hands out 43 base64 characters (no padding). `base64url` keys (`-`/`_`)
 * are tolerated for robustness; anything that does not decode to 32 bytes is
 * rejected with a clear error instead of producing a silently wrong key.
 */
export function normalizeEncodingAesKey(raw: string): Buffer {
  if (typeof raw !== 'string') {
    throw new Error('EncodingAESKey must be a string');
  }
  const stripped = raw.trim().replace(/=+$/, '');
  if (stripped.length !== ENCODING_AES_KEY_CHARS) {
    throw new Error(
      `EncodingAESKey must be ${ENCODING_AES_KEY_CHARS} base64 characters (got ${stripped.length})`,
    );
  }
  if (!/^[A-Za-z0-9+/_-]+$/.test(stripped)) {
    throw new Error('EncodingAESKey contains characters outside the base64 alphabet');
  }
  const standard = stripped.replace(/-/g, '+').replace(/_/g, '/');
  const key = Buffer.from(`${standard}=`, 'base64');
  if (key.length !== AES_KEY_BYTES) {
    throw new Error(
      `EncodingAESKey decoded to ${key.length} bytes; expected ${AES_KEY_BYTES}`,
    );
  }
  return key;
}

/** SHA-1 of the concatenation of `parts`, as lowercase hex. */
function sha1Hex(parts: readonly string[]): string {
  return createHash('sha1').update(parts.join(''), 'utf8').digest('hex');
}

/** WeCom signature: sha1 of the four values sorted as plain strings. */
function computeSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypt: string,
): string {
  return sha1Hex([token, timestamp, nonce, encrypt].sort());
}

/** Hex comparison that does not short-circuit on the first differing byte. */
function signatureEquals(expected: string, actual: string): boolean {
  const actualBytes = Buffer.from(actual, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  if (actualBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(expectedBytes, actualBytes);
}

/** PKCS#7-pad `data` to a multiple of `blockSize` (1..blockSize trailing bytes). */
function padPkcs7(data: Buffer, blockSize: number): Buffer {
  const padLength = blockSize - (data.length % blockSize);
  return Buffer.concat([data, Buffer.alloc(padLength, padLength)]);
}

/** Strip and validate PKCS#7 padding; throws on a corrupt padding byte pattern. */
function stripPkcs7(data: Buffer, blockSize: number): Buffer {
  if (data.length === 0) {
    throw new Error('WeCom callback payload is empty');
  }
  const padLength = data[data.length - 1] as number;
  if (padLength < 1 || padLength > blockSize) {
    throw new Error(`WeCom callback payload has invalid PKCS#7 padding (${padLength})`);
  }
  if (padLength > data.length) {
    throw new Error('WeCom callback payload padding exceeds its length');
  }
  for (let index = data.length - padLength; index < data.length; index += 1) {
    if (data[index] !== padLength) {
      throw new Error('WeCom callback payload has corrupt PKCS#7 padding');
    }
  }
  return data.subarray(0, data.length - padLength);
}

/** Split the decrypted plaintext into `msg`, rejecting a foreign `receiveid`. */
function parsePlaintext(plain: Buffer, corpId: string): string {
  const headerBytes = RANDOM_BYTES + MSG_LEN_BYTES;
  if (plain.length < headerBytes) {
    throw new Error('WeCom callback plaintext is shorter than its header');
  }
  const msgLength = plain.readUInt32BE(RANDOM_BYTES);
  const msgEnd = headerBytes + msgLength;
  if (msgEnd > plain.length) {
    throw new Error('WeCom callback plaintext declares a message longer than the payload');
  }
  const msg = plain.subarray(headerBytes, msgEnd).toString('utf8');
  const receiveId = plain.subarray(msgEnd).toString('utf8');
  if (receiveId !== corpId) {
    throw new Error('WeCom callback receiveid does not match the configured corpId');
  }
  return msg;
}

/**
 * Create the callback crypto helper for one KF account.
 *
 * Throws at construction time when the Token/corpId are empty or the
 * EncodingAESKey is malformed, so a misconfigured profile fails fast instead of
 * rejecting every callback.
 */
export function createWecomCallbackCrypto(
  options: WecomKfCallbackCryptoOptions,
): WecomKfCallbackCrypto {
  const { token, corpId } = options;
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('WeCom callback Token must not be empty');
  }
  if (typeof corpId !== 'string' || corpId.length === 0) {
    throw new Error('WeCom corpId must not be empty');
  }
  const key = normalizeEncodingAesKey(options.encodingAesKey);
  const iv = key.subarray(0, IV_BYTES);

  const encryptPlainBytes = (data: Buffer): string => {
    const cipher = createCipheriv('aes-256-cbc', key, iv);
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(padPkcs7(data, BLOCK_SIZE)), cipher.final()]).toString(
      'base64',
    );
  };

  const decryptToPlainBytes = (encrypt: string): Buffer => {
    if (typeof encrypt !== 'string' || encrypt.length === 0) {
      throw new Error('WeCom callback payload is missing');
    }
    const payload = encrypt.trim();
    if (payload.length === 0) {
      throw new Error('WeCom callback payload is missing');
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
      throw new Error('WeCom callback payload is not valid base64');
    }
    const cipherText = Buffer.from(payload, 'base64');
    if (cipherText.length === 0 || cipherText.length % BLOCK_SIZE !== 0) {
      throw new Error(
        `WeCom callback payload ciphertext length (${cipherText.length}) is not a multiple of ${BLOCK_SIZE}`,
      );
    }
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    decipher.setAutoPadding(false);
    const padded = Buffer.concat([decipher.update(cipherText), decipher.final()]);
    return stripPkcs7(padded, BLOCK_SIZE);
  };

  return {
    verifySignature(signature, timestamp, nonce, encrypt): boolean {
      if (
        typeof signature !== 'string' ||
        typeof timestamp !== 'string' ||
        typeof nonce !== 'string' ||
        typeof encrypt !== 'string' ||
        signature.length === 0 ||
        timestamp.length === 0 ||
        nonce.length === 0 ||
        encrypt.length === 0
      ) {
        return false;
      }
      const expected = computeSignature(token, timestamp, nonce, encrypt);
      return signatureEquals(expected, signature.trim().toLowerCase());
    },

    decrypt(encrypt): string {
      return parsePlaintext(decryptToPlainBytes(encrypt), corpId);
    },

    encrypt(plain): string {
      if (typeof plain !== 'string') {
        throw new Error('WeCom callback plaintext must be a string');
      }
      const msg = Buffer.from(plain, 'utf8');
      if (msg.length > 0xffffffff) {
        throw new Error('WeCom callback plaintext is too large to encode');
      }
      const msgLength = Buffer.alloc(MSG_LEN_BYTES);
      msgLength.writeUInt32BE(msg.length, 0);
      const body = Buffer.concat([
        randomBytes(RANDOM_BYTES),
        msgLength,
        msg,
        Buffer.from(corpId, 'utf8'),
      ]);
      return encryptPlainBytes(body);
    },
  };
}
