/**
 * Unit tests for the 微信客服 callback crypto (AES-256-CBC + SHA-1 signature).
 *
 * Every value here is a placeholder: the EncodingAESKey is a dummy 43-character
 * base64 string, never a real console credential. No network or filesystem
 * access happens in this suite.
 */
import { createCipheriv, createDecipheriv } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  createWecomCallbackCrypto,
  normalizeEncodingAesKey,
  type WecomKfCallbackCrypto,
} from '../../../src/channel/wecom-kf/protocol/crypto';

/** Dummy 43-char EncodingAESKey (base64 of 32 zero bytes); never a real secret. */
const TEST_ENCODING_AES_KEY = 'A'.repeat(43);
/** Dummy corpid used as the callback `receiveid`. */
const TEST_CORP_ID = 'test-corp-id';
/** Dummy callback Token. */
const TEST_TOKEN = 'test-token';

const KEY = normalizeEncodingAesKey(TEST_ENCODING_AES_KEY);
const IV = KEY.subarray(0, 16);

/** Build the plaintext layout with an arbitrary receiveid. */
function buildPlaintext(msg: string, receiveId: string): Buffer {
  const msgBytes = Buffer.from(msg, 'utf8');
  const msgLength = Buffer.alloc(4);
  msgLength.writeUInt32BE(msgBytes.length, 0);
  return Buffer.concat([
    Buffer.alloc(16, 0xab),
    msgLength,
    msgBytes,
    Buffer.from(receiveId, 'utf8'),
  ]);
}

/** PKCS#7-pad to 32-byte blocks (independent from the production helper). */
function pad32(data: Buffer): Buffer {
  const padLength = 32 - (data.length % 32);
  return Buffer.concat([data, Buffer.alloc(padLength, padLength)]);
}

/** Encrypt an already-prepared plaintext buffer with the test key. */
function rawEncrypt(padded: Buffer): string {
  const cipher = createCipheriv('aes-256-cbc', KEY, IV);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

/** Decrypt one ciphertext into the un-padded plaintext bytes. */
function rawDecrypt(encrypt: string): Buffer {
  const decipher = createDecipheriv('aes-256-cbc', KEY, IV);
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([
    decipher.update(Buffer.from(encrypt, 'base64')),
    decipher.final(),
  ]);
  const padLength = padded[padded.length - 1] as number;
  return padded.subarray(0, padded.length - padLength);
}

function createCrypto(overrides: { token?: string; corpId?: string } = {}): WecomKfCallbackCrypto {
  return createWecomCallbackCrypto({
    token: overrides.token ?? TEST_TOKEN,
    encodingAesKey: TEST_ENCODING_AES_KEY,
    corpId: overrides.corpId ?? TEST_CORP_ID,
  });
}

// ---------------------------------------------------------------------------
// EncodingAESKey normalisation
// ---------------------------------------------------------------------------

describe('normalizeEncodingAesKey', () => {
  it('decodes a 43-character key into 32 AES-256 key bytes', () => {
    expect(KEY).toHaveLength(32);
    expect(KEY.equals(Buffer.alloc(32))).toBe(true);
  });

  it('tolerates surrounding whitespace and a trailing "="', () => {
    expect(normalizeEncodingAesKey(`${TEST_ENCODING_AES_KEY}=`).equals(KEY)).toBe(true);
    expect(normalizeEncodingAesKey(`  ${TEST_ENCODING_AES_KEY}  `).equals(KEY)).toBe(true);
  });

  it('tolerates base64url alphabet characters', () => {
    const urlSafe = `${'A'.repeat(20)}-${'B'.repeat(10)}_${'C'.repeat(11)}`;
    expect(urlSafe).toHaveLength(43);
    expect(normalizeEncodingAesKey(urlSafe)).toHaveLength(32);
  });

  it('rejects keys that are not exactly 43 base64 characters', () => {
    expect(() => normalizeEncodingAesKey('')).toThrow(/43 base64 characters/);
    expect(() => normalizeEncodingAesKey('A'.repeat(42))).toThrow(/43 base64 characters/);
    expect(() => normalizeEncodingAesKey('A'.repeat(44))).toThrow(/43 base64 characters/);
    expect(() => normalizeEncodingAesKey('A'.repeat(64))).toThrow(/43 base64 characters/);
  });

  it('rejects characters outside the base64 alphabet', () => {
    expect(() => normalizeEncodingAesKey('!'.repeat(43))).toThrow(/base64 alphabet/);
    expect(() =>
      normalizeEncodingAesKey(`${'A'.repeat(42)}*`),
    ).toThrow(/base64 alphabet/);
  });
});

// ---------------------------------------------------------------------------
// construction
// ---------------------------------------------------------------------------

describe('createWecomCallbackCrypto', () => {
  it('fails fast when the callback Token or corpid is empty', () => {
    expect(() => createCrypto({ token: '' })).toThrow(/Token/);
    expect(() => createCrypto({ corpId: '' })).toThrow(/corpId/);
  });

  it('fails fast on a malformed EncodingAESKey', () => {
    expect(() =>
      createWecomCallbackCrypto({
        token: TEST_TOKEN,
        encodingAesKey: 'too-short',
        corpId: TEST_CORP_ID,
      }),
    ).toThrow(/EncodingAESKey/);
  });
});

// ---------------------------------------------------------------------------
// signature
// ---------------------------------------------------------------------------

describe('verifySignature', () => {
  // sha1('1700000000' + 'ENCRYPTEDDATA' + 'test-nonce' + 'test-token'), i.e. the
  // four values sorted as strings and concatenated (fixed known vector).
  const KNOWN_SIGNATURE = 'e49fb860bcab89b1481a409260c44c9cda9fb3dd';
  const KNOWN_TIMESTAMP = '1700000000';
  const KNOWN_NONCE = 'test-nonce';
  const KNOWN_ENCRYPT = 'ENCRYPTEDDATA';

  it('accepts the known signature vector', () => {
    expect(
      createCrypto().verifySignature(
        KNOWN_SIGNATURE,
        KNOWN_TIMESTAMP,
        KNOWN_NONCE,
        KNOWN_ENCRYPT,
      ),
    ).toBe(true);
  });

  it('accepts an upper-case signature hex digest', () => {
    expect(
      createCrypto().verifySignature(
        KNOWN_SIGNATURE.toUpperCase(),
        KNOWN_TIMESTAMP,
        KNOWN_NONCE,
        KNOWN_ENCRYPT,
      ),
    ).toBe(true);
  });

  it('rejects tampered timestamp, nonce or ciphertext', () => {
    const crypto = createCrypto();
    expect(
      crypto.verifySignature(KNOWN_SIGNATURE, '1700000001', KNOWN_NONCE, KNOWN_ENCRYPT),
    ).toBe(false);
    expect(
      crypto.verifySignature(KNOWN_SIGNATURE, KNOWN_TIMESTAMP, 'other-nonce', KNOWN_ENCRYPT),
    ).toBe(false);
    expect(
      crypto.verifySignature(KNOWN_SIGNATURE, KNOWN_TIMESTAMP, KNOWN_NONCE, 'TAMPERED'),
    ).toBe(false);
  });

  it('rejects a signature produced with another Token', () => {
    const other = createCrypto({ token: 'other-token' });
    expect(
      other.verifySignature(KNOWN_SIGNATURE, KNOWN_TIMESTAMP, KNOWN_NONCE, KNOWN_ENCRYPT),
    ).toBe(false);
  });

  it('rejects empty or missing signature parameters instead of throwing', () => {
    const crypto = createCrypto();
    expect(crypto.verifySignature('', KNOWN_TIMESTAMP, KNOWN_NONCE, KNOWN_ENCRYPT)).toBe(false);
    expect(crypto.verifySignature(KNOWN_SIGNATURE, '', KNOWN_NONCE, KNOWN_ENCRYPT)).toBe(false);
    expect(crypto.verifySignature(KNOWN_SIGNATURE, KNOWN_TIMESTAMP, '', KNOWN_ENCRYPT)).toBe(false);
    expect(crypto.verifySignature(KNOWN_SIGNATURE, KNOWN_TIMESTAMP, KNOWN_NONCE, '')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// encrypt / decrypt
// ---------------------------------------------------------------------------

describe('encrypt / decrypt', () => {
  it('round-trips ascii, Chinese text and the empty string', () => {
    const crypto = createCrypto();
    for (const message of ['hello kefu', '你好，微信客服 👋', '']) {
      expect(crypto.decrypt(crypto.encrypt(message))).toBe(message);
    }
  });

  it('encodes the documented plaintext layout on the wire', () => {
    const crypto = createCrypto();
    const message = 'layout-check';
    const cipherText = crypto.encrypt(message);

    const cipherBytes = Buffer.from(cipherText, 'base64');
    expect(cipherBytes.length % 32).toBe(0);

    const plain = rawDecrypt(cipherText);
    expect(plain.length).toBeGreaterThanOrEqual(20);
    const msgLength = plain.readUInt32BE(16);
    expect(msgLength).toBe(Buffer.byteLength(message, 'utf8'));
    expect(plain.subarray(20, 20 + msgLength).toString('utf8')).toBe(message);
    expect(plain.subarray(20 + msgLength).toString('utf8')).toBe(TEST_CORP_ID);
  });

  it('uses a fresh random 16-byte prefix for every encryption', () => {
    const crypto = createCrypto();
    const first = rawDecrypt(crypto.encrypt('same plaintext'));
    const second = rawDecrypt(crypto.encrypt('same plaintext'));
    expect(first.subarray(0, 16).equals(second.subarray(0, 16))).toBe(false);
    expect(crypto.decrypt(crypto.encrypt('same plaintext'))).toBe('same plaintext');
  });

  it('pads with a full 32-byte block when the payload is already aligned', () => {
    const crypto = createCrypto();
    // random(16) + len(4) + msg(0) + receiveid(12) = exactly 32 bytes.
    const cipherText = crypto.encrypt('');
    expect(Buffer.from(cipherText, 'base64')).toHaveLength(64);
    expect(crypto.decrypt(cipherText)).toBe('');
  });

  it('rejects a payload encrypted for a different receiveid (corpid)', () => {
    const crypto = createCrypto();
    const foreign = rawEncrypt(pad32(buildPlaintext('hi', 'other-corp-id')));
    expect(() => crypto.decrypt(foreign)).toThrow(/receiveid/);
  });

  it('rejects malformed base64 and wrong ciphertext lengths', () => {
    const crypto = createCrypto();
    expect(() => crypto.decrypt('')).toThrow(/missing/);
    expect(() => crypto.decrypt('   ')).toThrow(/missing/);
    expect(() => crypto.decrypt('not base64!!')).toThrow(/not valid base64/);
    expect(() => crypto.decrypt(Buffer.alloc(16, 1).toString('base64'))).toThrow(
      /multiple of 32/,
    );
  });

  it('rejects invalid PKCS#7 padding', () => {
    const crypto = createCrypto();
    const zeroPad = pad32(buildPlaintext('padding', TEST_CORP_ID));
    zeroPad[zeroPad.length - 1] = 0;
    expect(() => crypto.decrypt(rawEncrypt(zeroPad))).toThrow(/padding/);

    const mismatchedPad = pad32(buildPlaintext('padding', TEST_CORP_ID));
    mismatchedPad[mismatchedPad.length - 1] = 5;
    mismatchedPad[mismatchedPad.length - 2] = 6;
    expect(() => crypto.decrypt(rawEncrypt(mismatchedPad))).toThrow(/padding/);
  });

  it('rejects a header that lies about the message length', () => {
    const crypto = createCrypto();
    const plain = Buffer.concat([
      Buffer.alloc(16, 0),
      Buffer.from([0x00, 0x00, 0x10, 0x00]), // claims 4096 bytes, only 2 follow
      Buffer.from('hi', 'utf8'),
      Buffer.from(TEST_CORP_ID, 'utf8'),
    ]);
    expect(() => crypto.decrypt(rawEncrypt(pad32(plain)))).toThrow(/longer than/);
  });

  it('rejects plaintext shorter than the fixed header', () => {
    const crypto = createCrypto();
    expect(() => crypto.decrypt(rawEncrypt(pad32(Buffer.alloc(8, 1))))).toThrow(/shorter/);
  });

  it('tolerates surrounding whitespace around a valid ciphertext', () => {
    const crypto = createCrypto();
    const cipherText = crypto.encrypt('trimmed');
    expect(crypto.decrypt(`\n ${cipherText} \t`)).toBe('trimmed');
  });
});
