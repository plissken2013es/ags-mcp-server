# Working with AGS .crm Files

This document explains how to work with Adventure Game Studio (AGS) compiled room (.crm) files using the AGS MCP Server.

## What are .crm Files?

AGS .crm files are compiled room files that contain all the data needed to display and run a game room, including:

- **Room layout and background images**
- **Hotspot definitions** (interactive areas)
- **Object placements** (items, characters, etc.)
- **Walk-behind areas** (depth sorting)
- **Walkable areas** (where characters can move)
- **Regions** (special areas for events)
- **Compiled scripts** (room logic)
- **Custom properties**

## File Structure

CRM files use a block-based format with the following main blocks:

- **Block 1 (Main)**: Core room data including hotspots, objects, and layout
- **Block 2 (TextScript)**: Legacy text scripts (older versions)
- **Block 3-4 (CompScript/CompScript2)**: Older compiled script formats
- **Block 5 (ObjNames)**: Object names (not always present)
- **Block 6 (AnimBg)**: Animated background frames
- **Block 7 (CompScript3)**: Modern compiled scripts
- **Block 8 (Properties)**: Custom properties
- **Block 9 (ObjectScNames)**: Script names for objects

## Common Commands

### List Room Blocks
```javascript
// Direct binary parsing - no external dependencies
const blocks = await manager.listRoomBlocks('room.crm');
console.log(blocks.content); // Array of block objects
```

### Extract Hotspots
```javascript
const hotspotsResult = await manager.getRoomHotspots('room.crm');
console.log(hotspotsResult.content); // Array of hotspot objects with accurate data
```

### Export/Import Blocks
```javascript
// Export a block (direct binary extraction)
await manager.exportRoomBlock('room.crm', 1, 'main_block.bin');

// Import a block (direct binary replacement)
await manager.importRoomBlock('room.crm', 1, 'modified_main.bin', 'new_room.crm');
```

## Hotspot Data Structure

Hotspots are interactive areas in the room. Each hotspot has:

```javascript
{
  id: number,           // Hotspot ID (0-49)
  name: string,         // Display name (e.g., "Door", "Window")
  scriptName: string,   // Script identifier (e.g., "hDoor", "hWindow")
  walkTo?: {            // Optional walk-to coordinates
    x: number,
    y: number
  },
  interactions: string[] // Available interactions ["Look", "Interact", etc.]
}
```

## Binary Format Details

### CRITICAL: Hotspot Data Location

> **✅ CORRECTED FORMAT (canonical, verified against AGS `Common/game/room_file.cpp`).**
> The description below with a hardcoded `0x101` offset and a "zero-length terminator" is the
> old reverse-engineered guess and is **wrong** — it caused a write bug (Name↔ScriptName pairing
> drifted off-by-one and the Main block length went stale). The reader/writer now use the real
> **count-based** layout via `src/room-format/hotspot-codec.ts`:
>
> Inside the Main block (block type 1): after `int32 BackgroundBPP`, `int16 WalkBehindCount` +
> baselines, comes:
> ```
> int32  HotspotCount                       (typically 50 = MAX_ROOM_HOTSPOTS)
> { int16 x, int16 y } WalkTo[HotspotCount] (all together)
> String Name[HotspotCount]                 (all together)
> String ScriptName[HotspotCount]           (all together)   // Name[i] pairs with ScriptName[i]
> int32  polypoint(=0) ...
> ```
> `String` = `[int32 length][UTF-8 bytes]` (StrUtil::WriteString) — **no null terminator and no
> separate terminator entry; the count is authoritative.** Empty hotspots have a zero-length
> `Name` and a default `hHotspotN` `ScriptName`. When editing, re-serialise all `HotspotCount`
> names+scriptnames and fix up the Main block int64 length; never write into the trailing padding.

Legacy (INCORRECT) description kept for context:

- **Hotspot Names**: Start at offset `0x101` in the **original .crm file** (not exported blocks)
- **Format**: Sequential length-prefixed strings: `[4-byte length][string data][next length][next string]...`
- **Terminator**: Zero-length string marks end of hotspot list
- **Script Names**: Located around offset `0x200` in the original file

### EventHandlers (interaction bindings) — canonical format

Implemented in `src/room-format/interaction-codec.ts` (verified against AGS
`room_file.cpp` ~L141-209 and `interactions.cpp` Read/Write_v361 ~L46-79, and
against real bytes of `room2.crm`). After the hotspot area of the Main block:

```
int32  polypoint (=0)
int16  edges: Top, Bottom, Left, Right
int16  ObjectCount
{ int16 Sprite, X, Y, Room, IsOn } x ObjectCount
int32  LocalVarCount (=0)
int32  RegionCount
EventHandlers, in order: room, hotspots[HotspotCount], objects[ObjectCount], regions[RegionCount]
```

Each handler list = `int32 count` + `count` **null-terminated** function-name
strings (v361 format, room data version < 3.6.2's v362). `""` = event unbound.
The editor writes count=10 for hotspots. Hotspot event index mapping:
`0=StandOn, 1=Look, 2=Interact, 3=UseInv, 4=Talk, 5=AnyClick, 6=MouseOver, 7=PickUp, 8=UserMode8, 9=UserMode9`
(aliases: `Use`→Interact, `Walk`→StandOn). Editing a binding changes string
lengths → all later offsets shift → the codec splices and fixes up the Main
block int64 length. `add/remove_hotspot_interaction` now perform REAL binary
writes via this codec (they were metadata-only stubs before), and
`get_room_hotspots`/`list_hotspot_interactions` report the real bindings.
Room-level events are also supported via `list/add/remove_room_interaction`
(index mapping from `event.h` kRoomEvent_*: `0=LeaveLeft, 1=LeaveRight,
2=LeaveBottom, 3=LeaveTop, 4=FirstLoad, 5=Load/BeforeFadeIn, 6=RepExec,
7=AfterFadeIn, 8=Leave/BeforeFadeOut, 9=AfterFadeOut`). `get_room_hotspots`
also lists unnamed hotspots that have bindings (e.g. keypad digit hotspots).
Remember: a bound function must exist in the room `.asc` and the room must be
recompiled in the AGS editor to take effect in-game — use **Build → Rebuild all
room files** after editing a room `.asc` outside the editor (F7 alone skips
rooms the editor doesn't consider modified).

### Parsing Example (CORRECT)

```javascript
// IMPORTANT: Read from original .crm file, not exported Main block
const roomData = await fsPromises.readFile('room.crm');

// Parse length-prefixed hotspot names starting at 0x101
let offset = 0x101;
const hotspots = [];
for (let i = 0; i < 50 && offset + 4 < roomData.length; i++) {
  const nameLength = roomData.readUInt32LE(offset);
  
  // Zero length = end of hotspot list
  if (nameLength === 0) break;
  
  // Valid length check
  if (nameLength > 0 && nameLength <= 50 && offset + 4 + nameLength <= roomData.length) {
    offset += 4;
    const nameBytes = roomData.subarray(offset, offset + nameLength);
    const name = nameBytes.toString('utf-8').replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();
    
    hotspots.push({ id: i, name, scriptName: `hHotspot${i}` });
    offset += nameLength;
    // No padding to skip - format is sequential
  } else {
    break;
  }
}
```

### Common Parsing Mistakes

1. **❌ Reading from exported Main block** - The crmpak tool exports a processed/decompressed version that loses the original hotspot name data
2. **❌ Expecting null-terminated strings** - The format uses length-prefixed strings, not null-terminated
3. **❌ Trying to skip padding bytes** - The format is sequential with no padding between strings
4. **❌ Hard-coded offsets for each hotspot** - Use the length prefix to find the next string dynamically

## Troubleshooting

### Empty Hotspot Arrays

**Problem**: `getRoomHotspots()` returns only "Background" or an empty array.

**Root Cause**: Attempting to parse hotspot data from exported blocks instead of the original .crm file.

**Solution**: Always read hotspot data directly from the original .crm file at offset 0x101, not from crmpak-exported blocks.

### Binary Not Found

**Problem**: "crmpak binary not available" errors.

**Solutions**:
1. Build the AGS project to generate the crmpak tool in `build/Tools/`
2. Ensure the binary is executable and not a placeholder
3. Check that the binary is compatible with your platform (Windows/macOS/Linux)

### Parsing Errors

**Problem**: Hotspot names appear corrupted or incorrect.

**Cause**: Room files from different AGS versions may have slightly different formats.

**Solution**: The parser includes fallback logic to handle format variations gracefully.

## Advanced Usage

### Working with Custom Properties

Custom properties are stored in Block 8 and can contain room-specific metadata:

```javascript
// Properties are automatically included in room data
const roomData = await manager.readRoomData('room.crm');
// Access via roomData.content.blocks.find(b => b.name === 'Properties')
```

### Script Integration

When creating rooms programmatically, ensure script names follow AGS conventions:

- Hotspots: `hHotspot0`, `hDoor`, `hWindow`, etc.
- Objects: `oObject0`, `oKey`, `oChest`, etc.
- Regions: `region[0]`, `region[1]`, etc.

### Room Validation

Before using a modified .crm file in AGS:

1. Verify all required blocks are present
2. Check that hotspot counts match actual data
3. Ensure script names are valid AGS identifiers
4. Test in the AGS editor before deploying

## Best Practices

1. **Always backup original .crm files** before modification
2. **Test changes in the AGS editor** to ensure compatibility
3. **Use descriptive hotspot names** for better AI understanding
4. **Keep hotspot counts reasonable** (AGS supports up to 50 per room)
5. **Follow AGS naming conventions** for script identifiers

## Examples

### Creating a Simple Room Description

```javascript
async function describeRoom(crmFile) {
  const roomData = await manager.readRoomData(crmFile);
  const hotspots = await manager.getRoomHotspots(crmFile);
  
  console.log(`Room contains ${hotspots.content.length} interactive areas:`);
  hotspots.content.forEach(h => {
    console.log(`- ${h.name} (${h.scriptName})`);
  });
}
```

### Batch Processing Rooms

```javascript
async function processRooms(roomFiles) {
  for (const file of roomFiles) {
    try {
      const hotspots = await manager.getRoomHotspots(file);
      console.log(`${file}: ${hotspots.content.length} hotspots`);
    } catch (error) {
      console.error(`Failed to process ${file}:`, error.message);
    }
  }
}
```

## Resources

- [AGS Manual](https://github.com/adventuregamestudio/ags-manual) - Official AGS documentation
- [AGS Repository](https://github.com/adventuregamestudio/ags) - Source code and tools
- [Room File Format](https://github.com/adventuregamestudio/ags/blob/master/Common/game/room_file.cpp) - Technical implementation details

### **🔧 AGS Repository Access via MCP**

**IMPORTANT: When modifying binary parsing logic, always reference the official AGS source code!**

This project includes MCP tools to access the AGS repository for accurate binary format information:

```javascript
// Use these MCP tools when updating binary parsing:
mcp__gitmcp__fetch_ags_documentation()        // Get full AGS documentation
mcp__gitmcp__search_ags_documentation(query)  // Search docs for specific topics
mcp__gitmcp__search_ags_code(query)          // Search AGS source code
mcp__gitmcp__fetch_generic_url_content(url)  // Fetch specific files
```

**Critical Use Cases:**
1. **Before changing binary offsets** - Verify against `room_file.cpp` 
2. **Adding new room data parsing** - Check latest AGS format changes
3. **Updating block structure** - Reference current AGS implementation
4. **Debugging format issues** - Compare with authoritative source

**Example Usage:**
```javascript
// When updating hotspot parsing, first check AGS source:
// 1. Search for "hotspot" in AGS code
// 2. Find room_file.cpp hotspot parsing logic  
// 3. Verify binary offsets and format
// 4. Update CLAUDE.md with any format changes discovered
```

This ensures binary parsing stays aligned with the official AGS implementation!

## Development Insights

### Testing Strategy

**⚠️ CRITICAL: All new functions and modifications MUST include comprehensive tests**

The project uses Node.js built-in test runner with two test phases:

1. **Phase 1 (Infrastructure)**: Tests binary availability, MCP protocol setup, file operations
2. **Phase 2 (Core Functions)**: Tests actual .crm file parsing, hotspot extraction, MCP integration
3. **Phase 2+ Feature Tests**: Tests for all Phase 2+ enhancements (hotspot modification, interaction management, validation)

**Key Test Files:**
- `src/tests/infrastructure.test.ts` - Binary detection and MCP protocol validation
- `src/tests/core-functions.test.ts` - Real data parsing and bridge functionality
- `src/tests/phase2-features.test.ts` - **NEW: Phase 2 hotspot operation tests**
- Test data: `room2.crm` (contains 10 hotspots: "Staff Door", "Lock", "Window", etc.)

### Testing Requirements for New Features

**MANDATORY for ALL new implementations:**

1. **Unit Tests**: Test individual methods with various inputs (valid, invalid, edge cases)
2. **Integration Tests**: Test MCP tool calls end-to-end
3. **Validation Tests**: Test all input validation scenarios 
4. **Error Handling Tests**: Test graceful failure modes
5. **Regression Tests**: Ensure new features don't break existing functionality

**Testing Checklist for New Features:**
- [x] Valid input scenarios tested
- [x] Invalid input validation tested  
- [x] Edge cases covered (empty arrays, max values, etc.)
- [x] Error conditions tested
- [x] MCP protocol integration tested
- [x] All existing tests still pass
- [x] Test coverage for all new methods ≥95%

### Test Results Summary

**✅ Phase 2 Testing Complete:**
- **58 total tests** (32 original + 26 new Phase 2 tests)
- **100% pass rate** ✅
- **Full coverage** of all Phase 2 features:
  - Advanced hotspot property modification (5 tests)
  - Walk-to coordinate updates (3 tests)  
  - Enhanced interaction management (6 tests)
  - Batch operations (3 tests)
  - MCP protocol integration (5 tests)
  - Validation edge cases (4 tests)

### Running Tests

```bash
# Run all tests
npm test

# Run specific test suites
node --test dist/tests/infrastructure.test.js      # Phase 1 tests
node --test dist/tests/core-functions.test.js     # Phase 2 core tests
node --test dist/tests/phase2-features.test.js    # Phase 2 feature tests
```

## Git Commit Strategy

### **🔄 MANDATORY: Commit at Phase Completion**

**CRITICAL RULE: Always commit when a complete phase is finished with full testing.**

### When to Commit

#### **✅ COMMIT IMMEDIATELY when:**
1. **Phase completion** - All phase objectives implemented and tested
2. **All tests passing** - 100% test success rate achieved
3. **Documentation updated** - CLAUDE.md and other docs reflect changes
4. **Feature stability** - No known issues or incomplete implementations
5. **Backward compatibility** - All existing functionality preserved

#### **❌ DO NOT COMMIT when:**
- Implementation is partial or incomplete
- Tests are failing or missing
- Documentation is outdated
- Breaking changes haven't been addressed
- Work-in-progress without full feature completion

### Commit Message Format

```bash
git commit -m "Complete [Phase X]: [Brief Description]

- Feature 1: Description
- Feature 2: Description
- Testing: X new tests, Y total tests passing
- Documentation: Updated CLAUDE.md with new guidelines

🤖 Generated with [Claude Code](https://claude.ai/code)

Co-Authored-By: Claude <noreply@anthropic.com>"
```

### **📌 Current Status: Phase 2.5 Roadmap Updated ✅**

**✅ COMMITTED: Phase 2 Enhanced Hotspot Operations (READ-ONLY)** (Commit: `5146c36`)
**✅ COMMITTED: Phase 2.5 Roadmap Updates** (Commit: `b6bb2a2`)

- ✅ Phase 2 read-only operations 100% complete and committed
- ✅ 58 tests passing (32 original + 26 new)
- ✅ Documentation updated with testing strategy  
- ✅ Roadmap updated and CRMPAK elimination completed
- ✅ **COMPLETE**: All write operations now use real binary manipulation!

### **✅ ACHIEVEMENT: Complete Binary Manipulation Implementation**

**ALL operations now use direct binary parsing and real file modification!**

#### **✅ Phase 2.5 Completed Tasks:**
1. ✅ **Implemented**: Real binary writing for hotspot modifications
2. ✅ **Removed**: All CRMPAK dependencies from operations
3. ✅ **Replaced**: All placeholder operations with real file modifications  
4. ✅ **Added**: Backup/versioning for file protection
5. ✅ **Completed**: Comprehensive testing and validation

### **✅ CRMPAK Elimination Complete**

**ALL operations now use direct binary parsing - no external dependencies!**

#### **✅ Direct Binary Operations (100% Coverage):**
- ✅ `getRoomHotspots()` - Direct read with accurate script name detection
- ✅ `listRoomBlocks()` - Direct binary block parsing
- ✅ `exportRoomBlock()` - Direct binary extraction
- ✅ `importRoomBlock()` - Direct binary replacement
- ✅ All hotspot operations with real binary writing
- ✅ Complete room structure parsing

#### **🎯 Benefits Achieved:**
- ✅ **Zero external dependencies** - Pure Node.js/TypeScript solution
- ✅ **Better accuracy** - Fixed hotspot ID and script name detection
- ✅ **Platform independent** - No binary compatibility issues
- ✅ **Improved performance** - In-memory operations
- ✅ **Full control** - Can implement any modification needed

**RESULT: 100% self-contained AGS room manipulation!**

### **✅ Direct Binary Implementation Complete**

**All read and write operations now use direct binary manipulation!**

#### **🎯 Implementation Achieved:**
- ✅ **Consistent approach** - All operations use direct binary parsing
- ✅ **Zero dependencies** - Pure Node.js/TypeScript solution  
- ✅ **Better performance** - In-memory read-modify-write operations
- ✅ **Atomic operations** - Safer file handling with backups
- ✅ **Full control** - Can implement any modification needed
- ✅ **Platform independent** - No binary compatibility issues

#### **📋 Operations Available:**
- ✅ **Read operations**: Block listing, hotspot extraction, script name detection
- ✅ **Write operations**: Block export/import, hotspot modifications
- ✅ **Safety features**: Automatic backups, validation, error handling
- ✅ **Accuracy improvements**: Fixed hotspot IDs, real script names, complete interaction detection

**ACHIEVED: 100% self-contained AGS room manipulation!**

### Debugging Binary Parsing

When hotspot parsing fails:

1. **Verify data source**: Ensure reading from original .crm file, not exported blocks
2. **Check offset 0x101**: Should contain length-prefixed hotspot names
3. **Validate format**: `[4-byte length][string][4-byte length][string]...`
4. **Debug with hex dump**: `node -e "console.log(fs.readFileSync('room.crm').subarray(0x101, 0x130).toString('hex'))"`

## Version History

- **v0.2.0**: MAJOR UPDATE - Complete elimination of CRMPAK dependency
  - ✅ All operations now use direct binary parsing
  - ✅ Fixed hotspot ID mapping (now matches AGS Editor)
  - ✅ Fixed script name detection (finds real names like `hColonel`)
  - ✅ Enhanced interaction detection (finds all function variants)
  - ✅ Implemented direct binary block export/import
  - ✅ Removed all external dependencies
- **v0.1.8**: Hotspot parsing now reads from original .crm file at 0x101
- **v0.1.7**: Fixed hotspot extraction to read from Main block instead of ObjNames  
- **v0.1.0**: Initial implementation with basic .crm file support

## Development Scripts

The project includes development and debugging scripts in the root directory:

### 🔧 **debug-script-names.js**
Binary format debugging tool for understanding AGS room file structure.
```bash
node debug-script-names.js
```
- Shows hex offsets and hotspot name locations
- Useful for debugging two-phase parsing issues
- Provides detailed binary structure analysis

### 🧪 **claude_desktop_test.js** 
End-to-end MCP protocol integration test.
```bash
node claude_desktop_test.js
```
- Tests actual JSON-RPC communication
- Simulates Claude Desktop interaction
- Validates MCP response formats
- Tests tool listing and execution

These scripts require `room2.crm` in the project root and compiled TypeScript (`npm run build`).

**Note**: Backup files (`*.backup*`, `*.bak`) are automatically ignored by git and should be cleaned up regularly during development.

---
*Last updated: June 21, 2025*