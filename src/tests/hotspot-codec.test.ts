import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseMainHotspotLayout,
  applyHotspotUpdates,
} from '../room-format/hotspot-codec.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Regression tests for the canonical count-based hotspot codec.
 *
 * Guards against the class of bug where writing a hotspot name/scriptName
 * corrupted the Name[i] <-> ScriptName[i] pairing (off-by-one) and/or left the
 * Main block length stale after a length-changing edit.
 */
describe('Hotspot Codec (canonical count-based)', () => {
  let room2: Buffer;

  before(async () => {
    try {
      room2 = await fs.readFile(path.join(__dirname, '../../room2.crm'));
    } catch {
      console.warn('room2.crm not available for testing');
    }
  });

  test('parses the full 50-slot layout with correct name<->scriptName pairing', () => {
    if (!room2) return;
    const layout = parseMainHotspotLayout(room2);
    assert.equal(layout.hotspotCount, 50);
    assert.equal(layout.slots[0].name, ''); // background
    assert.equal(layout.slots[1].name, 'Staff Door');
    assert.equal(layout.slots[1].scriptName, 'hStaffDoor');
    assert.equal(layout.slots[10].name, 'Order Screen');
    assert.equal(layout.slots[10].scriptName, 'hOrderScreen');
    assert.equal(layout.slots[11].name, '');
    assert.equal(layout.slots[11].scriptName, 'hHotspot11');
    assert.equal(layout.slots[49].scriptName, 'hHotspot49');
  });

  // Verify a name edit of each length delta preserves every other slot exactly
  // and adjusts the file size by precisely the byte delta of that one name.
  for (const [label, newName] of [
    ['same length', 'Portal'],       // 6 -> 6
    ['grow', 'Kitchen Window'],      // 6 -> 14
    ['shrink', 'Win'],               // 6 -> 3
  ] as const) {
    test(`name edit (${label}) preserves pairing and fixes up sizes`, () => {
      if (!room2) return;
      const before = parseMainHotspotLayout(room2);
      const oldName = before.slots[3].name; // "Window"
      const expectedDelta = Buffer.byteLength(newName, 'utf-8') - Buffer.byteLength(oldName, 'utf-8');

      const out = applyHotspotUpdates(room2, [{ id: 3, name: newName }]);
      assert.equal(out.length, room2.length + expectedDelta, 'file size delta');

      const after = parseMainHotspotLayout(out);
      assert.equal(after.hotspotCount, 50);
      assert.equal(after.slots[3].name, newName, 'edited name applied');

      // Every other slot's name AND scriptName must be byte-identical.
      for (let i = 0; i < 50; i++) {
        assert.equal(after.slots[i].scriptName, before.slots[i].scriptName, `slot ${i} scriptName`);
        if (i !== 3) assert.equal(after.slots[i].name, before.slots[i].name, `slot ${i} name`);
      }

      // Region after the hotspot block (polypoint onward) must be preserved byte-for-byte.
      const tailBefore = room2.subarray(before.regionEndOffset);
      const tailAfter = out.subarray(after.regionEndOffset);
      assert.ok(tailBefore.equals(tailAfter), 'trailing room data preserved');
    });
  }

  test('scriptName edit changes only the target slot', () => {
    if (!room2) return;
    const before = parseMainHotspotLayout(room2);
    const out = applyHotspotUpdates(room2, [{ id: 3, scriptName: 'hPortal' }]);
    const after = parseMainHotspotLayout(out);
    assert.equal(after.slots[3].scriptName, 'hPortal');
    for (let i = 0; i < 50; i++) {
      assert.equal(after.slots[i].name, before.slots[i].name, `slot ${i} name`);
      if (i !== 3) assert.equal(after.slots[i].scriptName, before.slots[i].scriptName, `slot ${i} scriptName`);
    }
  });

  test('walkTo edit is in-place (no size change) and preserves names', () => {
    if (!room2) return;
    const before = parseMainHotspotLayout(room2);
    const out = applyHotspotUpdates(room2, [{ id: 3, walkTo: { x: 123, y: 45 } }]);
    assert.equal(out.length, room2.length, 'walkTo edit must not change size');
    const after = parseMainHotspotLayout(out);
    assert.equal(after.slots[3].walkToX, 123);
    assert.equal(after.slots[3].walkToY, 45);
    for (let i = 0; i < 50; i++) {
      assert.equal(after.slots[i].name, before.slots[i].name, `slot ${i} name`);
      assert.equal(after.slots[i].scriptName, before.slots[i].scriptName, `slot ${i} scriptName`);
    }
  });
});
