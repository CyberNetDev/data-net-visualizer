// Encryption of the credentials of data sources (AES-256-GCM). The key comes from APP_SECRET, or from
// data/secret.key, created at the first start. Without that key, the stored credentials cannot be read.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { httpError } = require('../connectors/common');

function openSecrets({ dataDir, secret }) {
  let key, origin;
  if (secret) { key = crypto.scryptSync(secret, 'data-net-visualizer/sources', 32); origin = 'APP_SECRET'; }
  else {
    const file = path.join(dataDir, 'secret.key');
    if (!fs.existsSync(file)) { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 }); }
    key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex'); origin = file;
    if (key.length !== 32) throw new Error(`Clé illisible dans ${file}`);
  }
  return {
    origin,
    derive: label => crypto.createHmac('sha256', key).update(label).digest(), // keys for other uses (event journal)
    encrypt(text) {
      const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
      return `v1:${Buffer.concat([iv, c.getAuthTag(), data]).toString('base64')}`;
    },
    decrypt(stored) {
      if (!stored) return '';
      try {
        const b = Buffer.from(stored.slice(3), 'base64'), d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
        d.setAuthTag(b.subarray(12, 28));
        return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
      } catch { throw httpError(500, 'Les identifiants de cette source ne peuvent plus être déchiffrés (la clé APP_SECRET ou data/secret.key a changé). Saisissez-les de nouveau.'); }
    },
  };
}

module.exports = { openSecrets };
