// Container entrypoint for the hosted demo. Env values of the form `kms:v1:<base64 ciphertext>` are decrypted
// with AWS KMS (encryption context var=<NAME>) using decrypt-only bootstrap credentials, which are then removed
// from the environment before the server starts. Secrets never sit in plaintext in the cluster.
import { KMSClient, DecryptCommand } from '@aws-sdk/client-kms';

const PREFIX = 'kms:v1:';
const sealed = Object.entries(process.env).filter(([, v]) => typeof v === 'string' && v.startsWith(PREFIX));
if (sealed.length) {
  const accessKeyId = process.env.BOTHIRE_KMS_AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.BOTHIRE_KMS_AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) { console.error('[boot] kms:v1 values present but bootstrap credentials are missing'); process.exit(1); }
  const kms = new KMSClient({ region: process.env.BOTHIRE_KMS_AWS_REGION || 'us-east-1', credentials: { accessKeyId, secretAccessKey } });
  for (const [name, value] of sealed) {
    try {
      const out = await kms.send(new DecryptCommand({
        CiphertextBlob: Buffer.from(value.slice(PREFIX.length), 'base64'),
        EncryptionContext: { var: name },
        ...(process.env.BOTHIRE_KMS_KEY_ID ? { KeyId: process.env.BOTHIRE_KMS_KEY_ID } : {}),
      }));
      process.env[name] = Buffer.from(out.Plaintext).toString('utf8');
    } catch (e) {
      console.error(`[boot] could not decrypt ${name}: ${e?.name || 'error'}`);
      process.exit(1);
    }
  }
  console.log(`[boot] decrypted ${sealed.length} kms:v1 secret(s)`);
}
delete process.env.BOTHIRE_KMS_AWS_ACCESS_KEY_ID;
delete process.env.BOTHIRE_KMS_AWS_SECRET_ACCESS_KEY;

await import('../server.mjs');
