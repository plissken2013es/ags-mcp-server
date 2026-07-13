import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseRoomEventHandlers,
  setHotspotInteraction,
  getHotspotInteractionMap,
  hotspotEventToIndex,
  setRoomInteraction,
  getRoomInteractionMap,
  roomEventToIndex,
} from '../room-format/interaction-codec.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Regression tests for the EventHandlers (interaction) codec.
 * Ground truth: room2.crm from the KFCQ sample game, whose bindings are known
 * from its room2.asc (hStaffDoor_Look/Interact, hLock_Look/Interact, ...).
 */
describe('Interaction Codec (EventHandlers v361)', () => {
  let room2: Buffer;

  before(async () => {
    try {
      room2 = await fs.readFile(path.join(__dirname, '../../room2.crm'));
    } catch {
      console.warn('room2.crm not available for testing');
    }
  });

  test('event name mapping resolves canonical names and aliases', () => {
    assert.equal(hotspotEventToIndex('Look'), 1);
    assert.equal(hotspotEventToIndex('Interact'), 2);
    assert.equal(hotspotEventToIndex('Use'), 2);        // alias
    assert.equal(hotspotEventToIndex('UseInv'), 3);
    assert.equal(hotspotEventToIndex('Talk'), 4);
    assert.equal(hotspotEventToIndex('AnyClick'), 5);
    assert.equal(hotspotEventToIndex('PickUp'), 7);
    assert.equal(hotspotEventToIndex('StandOn'), 0);
    assert.equal(hotspotEventToIndex('Nonsense'), undefined);
  });

  test('parses real bindings from room2.crm matching room2.asc', () => {
    if (!room2) return;
    const parsed = parseRoomEventHandlers(room2);

    // Room handlers: index 0 = LeaveLeft edge, 5 = before fade-in (room_Load)
    assert.equal(parsed.room.functions[0], 'room_LeaveLeft');
    assert.equal(parsed.room.functions[5], 'room_Load');

    // Hotspot bindings (index = event: 1=Look, 2=Interact, 4=Talk)
    assert.equal(parsed.hotspots[1].functions[1], 'hStaffDoor_Look');
    assert.equal(parsed.hotspots[1].functions[2], 'hStaffDoor_Interact');
    assert.equal(parsed.hotspots[2].functions[1], 'hLock_Look');
    assert.equal(parsed.hotspots[6].functions[4], 'hTerminal1_Talk');
    assert.equal(parsed.hotspots[8].functions[2], 'hSign1_Interact');

    // Unbound slots are empty strings
    assert.equal(parsed.hotspots[3].functions[2], '');
  });

  test('interaction map only reports non-empty bindings', () => {
    if (!room2) return;
    const map = getHotspotInteractionMap(room2);
    assert.deepEqual(map.get(1), { Look: 'hStaffDoor_Look', Interact: 'hStaffDoor_Interact' });
    assert.deepEqual(map.get(3), { Look: 'hWindow_Look' });
    assert.equal(map.get(11), undefined); // empty hotspot
  });

  test('bind adds a handler and preserves every other byte-level binding', () => {
    if (!room2) return;
    const before = parseRoomEventHandlers(room2);
    const out = setHotspotInteraction(room2, 3, 'Interact', 'hWindow_Interact');

    const after = parseRoomEventHandlers(out);
    assert.equal(after.hotspots[3].functions[2], 'hWindow_Interact');
    assert.equal(after.hotspots[3].functions[1], 'hWindow_Look', 'existing binding kept');

    // Size delta = new function name + null terminator
    assert.equal(out.length, room2.length + 'hWindow_Interact'.length);

    // All other hotspot lists identical
    for (let i = 0; i < before.hotspots.length; i++) {
      if (i === 3) continue;
      assert.deepEqual(after.hotspots[i].functions, before.hotspots[i].functions, `hotspot ${i}`);
    }
    assert.deepEqual(after.room.functions, before.room.functions, 'room handlers');
    assert.equal(after.regions.length, before.regions.length);

    // Hotspot names / script names untouched
    assert.equal(after.layout.slots[3].name, before.layout.slots[3].name);
    assert.equal(after.layout.slots[3].scriptName, before.layout.slots[3].scriptName);
  });

  test('unbind clears the handler and shrinks the file by its length', () => {
    if (!room2) return;
    const out = setHotspotInteraction(room2, 1, 'Look', '');
    const after = parseRoomEventHandlers(out);
    assert.equal(after.hotspots[1].functions[1], '');
    assert.equal(after.hotspots[1].functions[2], 'hStaffDoor_Interact', 'other binding kept');
    assert.equal(out.length, room2.length - 'hStaffDoor_Look'.length);
  });

  test('bind then unbind round-trips to the original bytes', () => {
    if (!room2) return;
    const bound = setHotspotInteraction(room2, 9, 'Talk', 'hKitchen_Talk');
    const unbound = setHotspotInteraction(bound, 9, 'Talk', '');
    assert.ok(unbound.equals(room2), 'round-trip must be byte-identical');
  });

  test('rejects invalid inputs', () => {
    if (!room2) return;
    assert.throws(() => setHotspotInteraction(room2, 99, 'Look', 'fn'), /out of range/);
    assert.throws(() => setHotspotInteraction(room2, 1, 'Bogus', 'fn'), /Unknown hotspot event/);
    assert.throws(() => setHotspotInteraction(room2, 1, 'Look', '123bad'), /Invalid function name/);
  });

  describe('room events', () => {
    test('room event name mapping (canonical + editor-convention aliases)', () => {
      assert.equal(roomEventToIndex('LeaveLeft'), 0);
      assert.equal(roomEventToIndex('EdgeLeft'), 0);
      assert.equal(roomEventToIndex('LeaveBottom'), 2);
      assert.equal(roomEventToIndex('FirstLoad'), 4);
      assert.equal(roomEventToIndex('Load'), 5);
      assert.equal(roomEventToIndex('BeforeFadeIn'), 5);
      assert.equal(roomEventToIndex('RepExec'), 6);
      assert.equal(roomEventToIndex('AfterFadeIn'), 7);
      assert.equal(roomEventToIndex('Leave'), 8);
      assert.equal(roomEventToIndex('Nonsense'), undefined);
    });

    test('reads real room bindings from room2.crm', () => {
      if (!room2) return;
      // room2.asc: room_LeaveLeft (edge left) and room_Load (before fade-in)
      assert.deepEqual(getRoomInteractionMap(room2), {
        LeaveLeft: 'room_LeaveLeft',
        Load: 'room_Load',
      });
    });

    test('bind + unbind a room event round-trips to original bytes', () => {
      if (!room2) return;
      const bound = setRoomInteraction(room2, 'AfterFadeIn', 'room_AfterFadeIn');
      assert.deepEqual(getRoomInteractionMap(bound), {
        LeaveLeft: 'room_LeaveLeft',
        Load: 'room_Load',
        AfterFadeIn: 'room_AfterFadeIn',
      });
      assert.equal(bound.length, room2.length + 'room_AfterFadeIn'.length);

      // Hotspot bindings must be untouched by a room-event edit
      const hs = parseRoomEventHandlers(bound).hotspots;
      assert.equal(hs[1].functions[1], 'hStaffDoor_Look');

      const unbound = setRoomInteraction(bound, 'AfterFadeIn', '');
      assert.ok(unbound.equals(room2), 'round-trip must be byte-identical');
    });

    test('rejects unknown room events', () => {
      if (!room2) return;
      assert.throws(() => setRoomInteraction(room2, 'Bogus', 'fn'), /Unknown room event/);
    });
  });
});
