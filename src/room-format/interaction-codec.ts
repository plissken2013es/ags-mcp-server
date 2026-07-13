/**
 * AGS Room Interaction (EventHandlers) Codec — canonical parse & rebuild.
 *
 * Implements the modern event-handler layout of the room Main block, as per
 * the official AGS engine source:
 *  - room_file.cpp ReadMainBlock (~L141-209): after the hotspot area comes
 *      int32 polypoint(=0), 4x int16 edges (T,B,L,R), int16 ObjectCount,
 *      objects (5x int16 each: Sprite,X,Y,Room,IsOn), int32 LocalVarCount(=0),
 *      int32 RegionCount, then EventHandlers in order:
 *        room, hotspots[HotspotCount], objects[ObjectCount], regions[RegionCount]
 *  - interactions.cpp Read_v361/Write_v361 (~L46-79): each handler list is
 *      int32 count + count NULL-TERMINATED strings (String::FromStream), one
 *      function name per event index ("" = no handler bound).
 *
 * Hotspot event index mapping (global_hotspot.cpp ~L98-145, RoomHotspot.cs):
 *   0=StandOn/WalkOn, 1=Look, 2=Interact, 3=UseInv, 4=Talk,
 *   5=AnyClick, 6=MouseOver, 7=PickUp, 8=UserMode8, 9=UserMode9
 *
 * Applies to room data version >= 3.0.3a and < 3.6.2 handler format (v361);
 * room2.crm (version 33 / 3.5.0.8) verified byte-for-byte.
 */

import { parseMainHotspotLayout, MainHotspotLayout } from './hotspot-codec.js';

export interface HandlerList {
  /** absolute offset of this list's int32 count */
  offset: number;
  /** absolute offset of the first byte AFTER this list */
  endOffset: number;
  /** function name per event index ('' = unbound) */
  functions: string[];
}

export interface RoomEventHandlers {
  layout: MainHotspotLayout;
  room: HandlerList;
  hotspots: HandlerList[];   // length = layout.hotspotCount
  objects: HandlerList[];
  regions: HandlerList[];
  objectCount: number;
  regionCount: number;
}

/** Hotspot event name -> handler-list index (canonical, with aliases). */
export const HOTSPOT_EVENT_INDEX: Record<string, number> = {
  standon: 0, walkon: 0, standson: 0, walk: 0,
  look: 1, lookat: 1,
  interact: 2, use: 2, // Sierra-style "use" (hand) = Interact
  useinv: 3, useinventory: 3,
  talk: 4, talkto: 4,
  anyclick: 5, any: 5,
  mouseover: 6, mousemove: 6,
  pickup: 7,
  usermode8: 8, mode8: 8,
  usermode9: 9, mode9: 9,
};

export const HOTSPOT_EVENT_NAMES = [
  'StandOn', 'Look', 'Interact', 'UseInv', 'Talk',
  'AnyClick', 'MouseOver', 'PickUp', 'UserMode8', 'UserMode9',
];

export function hotspotEventToIndex(event: string): number | undefined {
  return HOTSPOT_EVENT_INDEX[event.replace(/[\s_]/g, '').toLowerCase()];
}

/**
 * Room event name -> handler-list index (event.h kRoomEvent_*, ~L76-91).
 * Editor function-name conventions in comments.
 */
export const ROOM_EVENT_INDEX: Record<string, number> = {
  edgeleft: 0, leaveleft: 0,           // room_LeaveLeft
  edgeright: 1, leaveright: 1,         // room_LeaveRight
  edgebottom: 2, leavebottom: 2,       // room_LeaveBottom
  edgetop: 3, leavetop: 3,             // room_LeaveTop
  firstenter: 4, firstload: 4,         // room_FirstLoad
  beforefadein: 5, load: 5, enter: 5,  // room_Load
  repexec: 6, repeatedlyexecute: 6,    // room_RepExec
  afterfadein: 7, enterafterfadein: 7, // room_AfterFadeIn
  beforefadeout: 8, leave: 8,          // room_Leave
  afterfadeout: 9,                     // room_Unload
};

export const ROOM_EVENT_NAMES = [
  'LeaveLeft', 'LeaveRight', 'LeaveBottom', 'LeaveTop', 'FirstLoad',
  'Load', 'RepExec', 'AfterFadeIn', 'Leave', 'AfterFadeOut',
];

export function roomEventToIndex(event: string): number | undefined {
  return ROOM_EVENT_INDEX[event.replace(/[\s_]/g, '').toLowerCase()];
}

function readCString(buf: Buffer, offset: number): { value: string; next: number } {
  let end = offset;
  while (end < buf.length && buf[end] !== 0) end++;
  if (end >= buf.length) throw new Error(`Unterminated string at 0x${offset.toString(16)}`);
  return { value: buf.toString('utf-8', offset, end), next: end + 1 };
}

function readHandlerList(buf: Buffer, offset: number, maxCount = 64): HandlerList {
  const count = buf.readInt32LE(offset);
  if (count < 0 || count > maxCount) {
    throw new Error(`Implausible handler count ${count} at 0x${offset.toString(16)}`);
  }
  let o = offset + 4;
  const functions: string[] = [];
  for (let i = 0; i < count; i++) {
    const r = readCString(buf, o);
    functions.push(r.value);
    o = r.next;
  }
  return { offset, endOffset: o, functions };
}

function serializeHandlerList(functions: string[]): Buffer {
  const parts: Buffer[] = [];
  const head = Buffer.alloc(4);
  head.writeInt32LE(functions.length, 0);
  parts.push(head);
  for (const fn of functions) {
    parts.push(Buffer.from(fn ?? '', 'utf-8'));
    parts.push(Buffer.from([0]));
  }
  return Buffer.concat(parts);
}

/**
 * Parse the full EventHandlers section (and the fields leading up to it).
 * Throws if any structural assumption fails — better to refuse than corrupt.
 */
export function parseRoomEventHandlers(buffer: Buffer): RoomEventHandlers {
  const layout = parseMainHotspotLayout(buffer);
  let o = layout.regionEndOffset;

  const polypoint = buffer.readInt32LE(o); o += 4;
  if (polypoint !== 0) {
    throw new Error(`Legacy polypoint areas (${polypoint}) not supported`);
  }
  o += 8; // edges: 4x int16 (Top, Bottom, Left, Right)

  const objectCount = buffer.readUInt16LE(o); o += 2;
  if (objectCount > 256) throw new Error(`Implausible object count ${objectCount}`);
  o += objectCount * 10; // 5x int16 per object (Sprite, X, Y, Room, IsOn)

  const localVarCount = buffer.readInt32LE(o); o += 4;
  if (localVarCount !== 0) {
    throw new Error(`Legacy interaction variables (${localVarCount}) not supported`);
  }

  const regionCount = buffer.readInt32LE(o); o += 4;
  if (regionCount < 0 || regionCount > 16) {
    throw new Error(`Implausible region count ${regionCount}`);
  }

  const room = readHandlerList(buffer, o); o = room.endOffset;
  const hotspots: HandlerList[] = [];
  for (let i = 0; i < layout.hotspotCount; i++) {
    const h = readHandlerList(buffer, o); hotspots.push(h); o = h.endOffset;
  }
  const objects: HandlerList[] = [];
  for (let i = 0; i < objectCount; i++) {
    const h = readHandlerList(buffer, o); objects.push(h); o = h.endOffset;
  }
  const regions: HandlerList[] = [];
  for (let i = 0; i < regionCount; i++) {
    const h = readHandlerList(buffer, o); regions.push(h); o = h.endOffset;
  }

  return { layout, room, hotspots, objects, regions, objectCount, regionCount };
}

/**
 * Return the bound interactions of every hotspot as
 * { [hotspotIndex]: { eventName: functionName } } (only non-empty bindings).
 */
export function getHotspotInteractionMap(buffer: Buffer): Map<number, Record<string, string>> {
  const parsed = parseRoomEventHandlers(buffer);
  const result = new Map<number, Record<string, string>>();
  parsed.hotspots.forEach((list, idx) => {
    const bound: Record<string, string> = {};
    list.functions.forEach((fn, evIdx) => {
      if (fn) bound[HOTSPOT_EVENT_NAMES[evIdx] ?? `Event${evIdx}`] = fn;
    });
    if (Object.keys(bound).length > 0) result.set(idx, bound);
  });
  return result;
}

/**
 * Replace one handler list in the buffer (splice + Main block length fixup).
 */
function spliceHandlerList(
  buffer: Buffer,
  layout: MainHotspotLayout,
  list: HandlerList,
  functions: string[]
): Buffer {
  const newList = serializeHandlerList(functions);
  const before = buffer.subarray(0, list.offset);
  const after = buffer.subarray(list.endOffset);
  const out = Buffer.concat([before, newList, after]);

  const delta = newList.length - (list.endOffset - list.offset);
  if (delta !== 0) {
    if (layout.mainLenIsInt64) {
      const old = out.readBigInt64LE(layout.mainLenFieldOffset);
      out.writeBigInt64LE(old + BigInt(delta), layout.mainLenFieldOffset);
    } else {
      const old = out.readInt32LE(layout.mainLenFieldOffset);
      out.writeInt32LE(old + delta, layout.mainLenFieldOffset);
    }
  }
  return out;
}

function validateFunctionName(functionName: string): void {
  if (functionName && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(functionName)) {
    throw new Error(`Invalid function name: ${functionName}`);
  }
}

function withEventSet(list: HandlerList, evIdx: number, functionName: string): string[] {
  const functions = [...list.functions];
  while (functions.length <= evIdx) functions.push(''); // extend if editor wrote fewer
  functions[evIdx] = functionName ?? '';
  return functions;
}

/**
 * Bind (functionName != '') or unbind (functionName == '') a hotspot event.
 * Splices the rebuilt handler list into the buffer and fixes up the Main
 * block length. Returns the new buffer.
 */
export function setHotspotInteraction(
  buffer: Buffer,
  hotspotId: number,
  event: string | number,
  functionName: string
): Buffer {
  const parsed = parseRoomEventHandlers(buffer);
  const { layout } = parsed;

  if (hotspotId < 0 || hotspotId >= layout.hotspotCount) {
    throw new Error(`Hotspot id ${hotspotId} out of range 0..${layout.hotspotCount - 1}`);
  }
  const evIdx = typeof event === 'number' ? event : hotspotEventToIndex(event);
  if (evIdx === undefined || evIdx < 0 || evIdx > 9) {
    throw new Error(`Unknown hotspot event: ${event}`);
  }
  validateFunctionName(functionName);

  const list = parsed.hotspots[hotspotId];
  return spliceHandlerList(buffer, layout, list, withEventSet(list, evIdx, functionName));
}

/**
 * Bind or unbind a ROOM event (room_Load, room_AfterFadeIn, edges, ...).
 * Same splice mechanics as hotspot interactions, on the room's handler list.
 */
export function setRoomInteraction(
  buffer: Buffer,
  event: string | number,
  functionName: string
): Buffer {
  const parsed = parseRoomEventHandlers(buffer);
  const evIdx = typeof event === 'number' ? event : roomEventToIndex(event);
  if (evIdx === undefined || evIdx < 0 || evIdx > 9) {
    throw new Error(`Unknown room event: ${event}`);
  }
  validateFunctionName(functionName);

  return spliceHandlerList(buffer, parsed.layout, parsed.room, withEventSet(parsed.room, evIdx, functionName));
}

/** Non-empty room event bindings as { eventName: functionName }. */
export function getRoomInteractionMap(buffer: Buffer): Record<string, string> {
  const parsed = parseRoomEventHandlers(buffer);
  const bound: Record<string, string> = {};
  parsed.room.functions.forEach((fn, i) => {
    if (fn) bound[ROOM_EVENT_NAMES[i] ?? `Event${i}`] = fn;
  });
  return bound;
}
