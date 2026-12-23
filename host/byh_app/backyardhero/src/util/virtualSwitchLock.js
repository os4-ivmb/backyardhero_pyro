import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);

// Server only. Command files live on disk until the daemon picks them up, so
// a lock password is hashed here and never written. `lock_id` is the salt. The
// daemon publishes it with the lock state so an unlock can be hashed the same
// way from any view.
const digest = async (password, lockId) =>
  (await scrypt(password.normalize('NFC'), lockId, 32)).toString('hex');

/** The command to write for a lock / unlock request, without its password. */
export async function virtualLockCommand({ type, session, lock_id: current, password }) {
  const lockId = type === 'lock_virtual_switches'
    ? crypto.randomBytes(16).toString('hex')
    : current;
  return { type, session, lock_id: lockId, digest: await digest(password, lockId) };
}
