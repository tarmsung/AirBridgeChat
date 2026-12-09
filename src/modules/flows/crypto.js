// src/modules/flows/crypto.js
// WhatsApp Flows endpoint encryption.
// Request:  AES key encrypted with our RSA public key (RSA-OAEP, SHA-256),
//           body encrypted with AES-GCM using that key and the given IV.
// Response: same AES key, IV with every bit flipped.

const crypto = require('crypto');

class FlowDecryptError extends Error {}

let cachedKey;
function loadPrivateKey() {
  if (cachedKey) return cachedKey;
  const pem = (process.env.FLOW_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!pem) throw new Error('FLOW_PRIVATE_KEY is not set');
  cachedKey = crypto.createPrivateKey({ key: pem, passphrase: process.env.FLOW_PRIVATE_KEY_PASSPHRASE || undefined });
  return cachedKey;
}

function decryptRequest(body, privateKey) {
  const { encrypted_aes_key, encrypted_flow_data, initial_vector } = body || {};
  if (!encrypted_aes_key || !encrypted_flow_data || !initial_vector) throw new FlowDecryptError('Missing encrypted fields');

  let aesKey;
  try {
    aesKey = crypto.privateDecrypt(
      { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(encrypted_aes_key, 'base64'));
  } catch {
    throw new FlowDecryptError('Could not decrypt AES key'); // → HTTP 421, Meta refetches our public key
  }

  const flowData = Buffer.from(encrypted_flow_data, 'base64');
  const iv = Buffer.from(initial_vector, 'base64');
  const TAG = 16;
  try {
    const decipher = crypto.createDecipheriv(`aes-${aesKey.length * 8}-gcm`, aesKey, iv);
    decipher.setAuthTag(flowData.subarray(-TAG));
    const plain = Buffer.concat([decipher.update(flowData.subarray(0, -TAG)), decipher.final()]);
    return { decrypted: JSON.parse(plain.toString('utf8')), aesKey, iv };
  } catch {
    throw new FlowDecryptError('Could not decrypt flow data');
  }
}

function encryptResponse(response, aesKey, iv) {
  const flipped = Buffer.from(iv.map((b) => ~b & 0xff));
  const cipher = crypto.createCipheriv(`aes-${aesKey.length * 8}-gcm`, aesKey, flipped);
  return Buffer.concat([cipher.update(JSON.stringify(response), 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

module.exports = { loadPrivateKey, decryptRequest, encryptResponse, FlowDecryptError };
