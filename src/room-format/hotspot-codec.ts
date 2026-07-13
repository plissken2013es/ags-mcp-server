/**
 * AGS Room Hotspot Codec — canonical (count-based) parse & rebuild.
 *
 * Implements the real AGS room Main-block hotspot layout as per the official
 * engine source (Common/game/room_file.cpp, ReadMainBlock/WriteMainBlock):
 *
 *   int32  BackgroundBPP            (data_ver >= 2.08)
 *   int16  WalkBehindCount
 *   int16  WalkBehind baselines[WalkBehindCount]
 *   int32  HotspotCount
 *   { int16 x, int16 y } WalkTo[HotspotCount]        (all together)
 *   String Name[HotspotCount]                        (all together, length-prefixed)
 *   String ScriptName[HotspotCount]                  (all together, length-prefixed)
 *   int32  polypoint_areas (=0) ...
 *
 * Strings use StrUtil::WriteString: [int32 length][UTF-8 bytes] (NO null term,
 * NO separate terminator entry — the count is authoritative).
 *
 * The block container: [int16 room version][int8 blockType=1(Main)]
 *   [blockLen]{ int64 if version>=kRoomVersion_350(32) else int32 }[Main data...]
 */

export interface HotspotSlot {
  walkToX: number;
  walkToY: number;
  name: string;
  scriptName: string;
}

export interface MainHotspotLayout {
  version: number;
  mainLenFieldOffset: number;   // where the Main block length field lives (always 3)
  mainLenIsInt64: boolean;
  hotspotCount: number;
  hotspotCountOffset: number;
  walkToOffset: number;
  namesOffset: number;          // start of Name[] region
  scriptNamesOffset: number;    // start of ScriptName[] region
  regionEndOffset: number;      // first byte AFTER ScriptName[] (i.e. polypoint offset)
  slots: HotspotSlot[];         // exactly hotspotCount entries
}

export interface HotspotUpdate {
  id: number;
  name?: string;
  scriptName?: string;
  walkTo?: { x: number; y: number };
}

const ROOM_VERSION_INT64_BLOCKS = 32; // kRoomVersion_350: block lengths become int64
// kRoomVersion_3415 (AGS 3.4.1.5): hotspot/room names become length-prefixed
// (StrUtil::ReadString). This codec only supports that layout; older rooms use
// null-terminated / fixed-length names and must be rejected rather than corrupted.
const ROOM_VERSION_MIN_SUPPORTED = 31;

// AGS legacy strings (hotspot/room names) are Windows-1252, not UTF-8:
// display names may contain accented chars (é, ¿, «») in the 0x80-0xFF range.
// Script names are ASCII, for which cp1252 == UTF-8.
const CP1252 = new TextDecoder('windows-1252');

function readAgsString(buf: Buffer, offset: number): { value: string; next: number } {
  const len = buf.readUInt32LE(offset);
  const start = offset + 4;
  const end = start + len;
  const value = CP1252.decode(buf.subarray(start, end));
  return { value, next: end };
}

function serializeAgsString(s: string): Buffer {
  const data = Buffer.from(s ?? '', 'utf-8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(data.length, 0);
  return Buffer.concat([head, data]);
}

/**
 * Parse the Main-block hotspot sub-structure of a .crm buffer.
 * Throws if the buffer does not start with a Main block.
 */
export function parseMainHotspotLayout(buffer: Buffer): MainHotspotLayout {
  const version = buffer.readUInt16LE(0);
  const blockType = buffer.readUInt8(2);
  if (blockType !== 1) {
    throw new Error(`Expected Main block (type 1) first, found block type ${blockType}`);
  }
  if (version < ROOM_VERSION_MIN_SUPPORTED) {
    throw new Error(
      `Unsupported room format version ${version}: this codec requires >= ${ROOM_VERSION_MIN_SUPPORTED} ` +
      `(AGS 3.4.1.5+, length-prefixed hotspot names). Older rooms use a different name layout.`
    );
  }

  const mainLenIsInt64 = version >= ROOM_VERSION_INT64_BLOCKS;
  const mainDataStart = mainLenIsInt64 ? 11 : 7; // version(2) + type(1) + len(8|4)

  let o = mainDataStart;
  o += 4;                                  // BackgroundBPP (int32)
  const walkBehindCount = buffer.readInt16LE(o); o += 2;
  o += 2 * walkBehindCount;                // WalkBehind baselines (int16 each)

  const hotspotCountOffset = o;
  const hotspotCount = buffer.readInt32LE(o); o += 4;
  if (hotspotCount < 0 || hotspotCount > 50) {
    throw new Error(`Implausible HotspotCount ${hotspotCount} at offset 0x${hotspotCountOffset.toString(16)}`);
  }

  const walkToOffset = o;
  const walkTo: Array<[number, number]> = [];
  for (let i = 0; i < hotspotCount; i++) {
    const x = buffer.readInt16LE(o); o += 2;
    const y = buffer.readInt16LE(o); o += 2;
    walkTo.push([x, y]);
  }

  const namesOffset = o;
  const names: string[] = [];
  for (let i = 0; i < hotspotCount; i++) {
    const r = readAgsString(buffer, o); names.push(r.value); o = r.next;
  }

  const scriptNamesOffset = o;
  const scriptNames: string[] = [];
  for (let i = 0; i < hotspotCount; i++) {
    const r = readAgsString(buffer, o); scriptNames.push(r.value); o = r.next;
  }

  const regionEndOffset = o;

  const slots: HotspotSlot[] = [];
  for (let i = 0; i < hotspotCount; i++) {
    slots.push({
      walkToX: walkTo[i][0],
      walkToY: walkTo[i][1],
      name: names[i],
      scriptName: scriptNames[i],
    });
  }

  return {
    version,
    mainLenFieldOffset: 3,
    mainLenIsInt64,
    hotspotCount,
    hotspotCountOffset,
    walkToOffset,
    namesOffset,
    scriptNamesOffset,
    regionEndOffset,
    slots,
  };
}

/**
 * Rebuild a full .crm buffer with the given (possibly modified) slots,
 * splicing the Name[]/ScriptName[] region and fixing up the Main block length.
 * WalkTo values are rewritten in place (fixed size). Everything outside the
 * hotspot region is preserved byte-for-byte.
 */
export function rebuildRoomBuffer(
  buffer: Buffer,
  layout: MainHotspotLayout,
  slots: HotspotSlot[]
): Buffer {
  if (slots.length !== layout.hotspotCount) {
    throw new Error(`slots length ${slots.length} != hotspotCount ${layout.hotspotCount}`);
  }

  // Head = everything up to (but not including) the Name[] region.
  // Copy so we can rewrite WalkTo coordinates in place.
  const head = Buffer.from(buffer.subarray(0, layout.namesOffset));
  let wo = layout.walkToOffset;
  for (let i = 0; i < layout.hotspotCount; i++) {
    head.writeInt16LE((slots[i].walkToX | 0), wo); wo += 2;
    head.writeInt16LE((slots[i].walkToY | 0), wo); wo += 2;
  }

  // New Name[] + ScriptName[] region (length-prefixed, count-based, no terminators).
  const parts: Buffer[] = [];
  for (let i = 0; i < layout.hotspotCount; i++) parts.push(serializeAgsString(slots[i].name));
  for (let i = 0; i < layout.hotspotCount; i++) parts.push(serializeAgsString(slots[i].scriptName));
  const newRegion = Buffer.concat(parts);

  const tail = buffer.subarray(layout.regionEndOffset);
  const oldRegionLen = layout.regionEndOffset - layout.namesOffset;
  const delta = newRegion.length - oldRegionLen;

  const out = Buffer.concat([head, newRegion, tail]);

  // Fix up the Main block length field to account for the size change.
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

/**
 * Apply hotspot field updates (by canonical hotspot id/index) to a .crm buffer
 * and return the rebuilt buffer. Updates for out-of-range ids are ignored.
 */
export function applyHotspotUpdates(buffer: Buffer, updates: HotspotUpdate[]): Buffer {
  const layout = parseMainHotspotLayout(buffer);
  const slots = layout.slots.map((s) => ({ ...s }));

  for (const u of updates) {
    if (u.id < 0 || u.id >= layout.hotspotCount) continue;
    if (u.name !== undefined) slots[u.id].name = u.name;
    if (u.scriptName !== undefined) slots[u.id].scriptName = u.scriptName;
    if (u.walkTo !== undefined) {
      slots[u.id].walkToX = u.walkTo.x;
      slots[u.id].walkToY = u.walkTo.y;
    }
  }

  return rebuildRoomBuffer(buffer, layout, slots);
}
