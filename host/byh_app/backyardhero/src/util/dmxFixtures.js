import { UNIVERSE } from './dmx.js';

const isStr = (v) => typeof v === 'string' && v.length > 0;

/** Shape check for a receiver's saved fixtures. Overlaps are the editor's
 *  business: the API has no device types to know how long each light is. */
export function fixturesProblem(fixtures) {
  if (!Array.isArray(fixtures)) return 'fixtures must be an array.';
  const ids = new Set();
  for (const f of fixtures) {
    if (!f || !isStr(f.id) || ids.has(f.id)) return 'Every fixture needs its own id.';
    ids.add(f.id);
    if (!isStr(f.name) || !isStr(f.type) || !isStr(f.mode)) return `Fixture ${f.id} needs a name, type and mode.`;
    if (!Number.isInteger(f.address) || f.address < 1 || f.address > UNIVERSE) {
      return `${f.name}: the address must be 1 to ${UNIVERSE}.`;
    }
  }
  return null;
}
