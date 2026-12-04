// digibabel - manage DigiBabel UHF FSK tag receivers

//   operate a DigiBabel tag receiver

//   This object represents a plugged-in DigiBabel receiver. As soon as it
//   is created, it begins recording tag detections. The device reports detections
//   via an FTDI FT230X USB serial adapter (VID=0403, PID=6015) running at 230400 bps.babel - manage DigiBabel UHF FSK tag receivers

//   operate a DigiBabel tag receiver

//   This object represents a plugged-in DigiBabel receiver. As soon as it
//   is created, it begins recording tag detections. The device reports detections
//   via an FTDI FT232 USB serial adapter running at 230400 bps.
//   
//   The protocol uses a framed format, the same one in both directions -- a response has
//   the same shape as the command that provoked it:
//     START_FLAG (0x3C '<') | LENGTH (2 bytes, LSB first) | COMMAND_CODE |
//     OPERATION_CODE | PAYLOAD (LENGTH bytes) | CRC16 (2 bytes, MSB first) | STOP_FLAG (0x3E '>')
//
//   LENGTH counts the payload alone -- the bytes between the operation code and the CRC --
//   and is two bytes, LSB first, so a one-byte payload goes out, and comes back, as 01 00.
//   That puts the command code at offset 3, the operation code at 4 and the payload at 5:
//   a one-byte ack reads 3C 0100 0C 00 FF 916B 3E.  The CRC behind the payload travels the
//   other way round, MSB first, and covers the command code through the payload --
//   everything between the LENGTH field and the CRC itself.
//
//   There is no message-code byte.  Earlier versions of this module read the length as a
//   single byte and called the second length byte a "message code, always 0x00", which
//   came to the same bytes for every payload this protocol carries (all well under 256
//   bytes, so the high length byte really is 0x00) -- but it is the wrong model, and it
//   broke the moment the length was widened to the two bytes the protocol specifies.
//
//   Tag detections have COMMAND_CODE = 0x82 and contain one of two payload schemas:
//
//     New schema (payload length 6 bytes):
//       - Bytes 0-3: Tag ID (4 bytes)
//       - Byte 4: Embedded CRC byte
//       - Byte 5: RSSI (raw 0-255 value)
//
//     Old schema (payload length 5 bytes):
//       - Bytes 0-3: Tag ID (4 bytes)
//       - Byte 4: RSSI (raw 0-255 value)
//
//   This module watches for such frames, and emits gotTag events of the form:
//       T[0-9]{1,2},<TS>,<ID>,<RSSI>,<valid>[,<extraPayloadHex>]\n
//   where the number after 'T' is the USB port #, <TS> is the timestamp in seconds,
//   <ID> is the 8-hex digit tag ID. <RSSI> is the RSSI value in dB.
//   <valid> is:
//     1 when the embedded CRC matches a CRC-8 over the tag ID bytes
//       (width=8, poly=0x07, init=0x00),
//     0 when the embedded CRC does not match (new 6-byte schema),
//    -1 for old 5-byte schema detections that carry no embedded CRC.
//
//   RF configuration ("Set RF parameters", COMMAND_CODE 0x0B, OPERATION_CODE 0x00)
//   carries an 8-byte payload:
//     - Byte 0:    sync word size, in bytes (1..4)
//     - Bytes 1-4: sync word bytes, in order, zero padded out to 4 bytes
//                  CTT uses 0xD391, Lotek uses 0x8877, but DigiBabel also
//                  includes the preamble AAAA for some reason.
//     - Byte 5:    frequency deviation (device units; 0x32 = 50)
//     - Byte 6:    bit rate (device units; 0x64 = 100, i.e. 100 kbps)
//     - Byte 7:    extended payload format enable, 0x01 = on, 0x00 = off
//   The device acknowledges by echoing the request payload back verbatim.  The RF
//   module must then be reset (COMMAND_CODE 0x11) for the new parameters to take
//   effect.
//
//   Setting a receiver's serial number ("Set receiver serial number", COMMAND_CODE
//   0x10, OPERATION_CODE 0x00) carries a 4-byte payload: the new serial number, LSB
//   first, the same order READ_CFG reports a receiver's serial in. The acknowledgement
//   form is not documented, so any is accepted, and the write is confirmed by reading
//   the config back rather than by what the acknowledgement says.
//
//   A receiver reports nothing about its own RF configuration, so what was last written
//   to each one is remembered by serial number in digibabelstore.js -- see that file for
//   why that is harder than it sounds, and for what the power-cycle flag means. The
//   store is reached as the global DigiBabelStore, the same way this module reaches
//   Acquisition and LifetagOut, so that it stays loadable on its own.

const {SerialPort} = require('serialport')
const Store = require('./digibabelstore.js')

// Guard to enumerate available serial ports only once per module load for debugging.
let didEnum = false
// Monotonic counter used to tag each SerialPort instance in log messages.
let debugId = 1

// Debug switch: set to true to log every raw received serial chunk as hex.
const DEBUG_RAW_HEX = false

// Supported over-the-air encodings.  These select the frequency deviation and bit
// rate written by the "Set RF parameters" command.
const ENCODING_25= 25
const ENCODING_100 = 100

// Encoding names accepted from the acquisition config, mapped to the canonical key in
// RF_ENCODING_PARAMS. config.js stores the brand spellings ('ctt' / 'lotek', see
// DIGIBABEL_ENCODING_25 / DIGIBABEL_ENCODING_100 there); the bit-rate spellings are
// accepted too, so a hand-edited acquisition.json can use either. Without the brand
// spellings here a config saying 'lotek' matched nothing and silently fell back to the
// default encoding, i.e. the dashboard's 100 kb/s toggle had no effect on the receiver.
const ENCODING_ALIASES = {
  ctt: ENCODING_25,
  '25': ENCODING_25,
  lotek: ENCODING_100,
  '100': ENCODING_100,
}

// Default RF configuration.  Both are overridable per device through the options
// object handed to the constructor: options.encoding (25 | 100) and
// options.extendedPayload (boolean, also accepted as options.extended_payload).
const DEFAULT_ENCODING = ENCODING_25
const DEFAULT_EXTENDED_PAYLOAD = true

// Protocol constants
const START_FLAG = 0x3C  // '<'
const STOP_FLAG = 0x3E   // '>'
// Frame geometry, the same for a command and for the response it provokes. The payload
// length field is two bytes, LSB first -- a one-byte payload is 01 00 -- which puts the
// command code at offset 3, the operation code at 4 and the payload at 5. There is no
// message-code byte; see the file header for the one this module used to think it saw.
const LENGTH_FIELD_LEN = 2
const COMMAND_CODE_OFFSET = 1 + LENGTH_FIELD_LEN
const OPERATION_CODE_OFFSET = COMMAND_CODE_OFFSET + 1
const PAYLOAD_OFFSET = COMMAND_CODE_OFFSET + 2
// Everything in a frame that is not payload: start flag, length field and the two codes
// ahead of it, CRC16 and stop flag behind it.
const FRAME_OVERHEAD = PAYLOAD_OFFSET + 3
const MAX_PAYLOAD_LEN = 0xFFFF
const TAG_DETECTION_CMD = 0x82
const CMD_OP_CODE = 0x00 // Operation code (almost always 0x00)
const CMD_PL = 0x01 // Command payload (always 0x01)
// Bytes to enable detection forwarding from the digibabel
const DET_ON_CMD_CODE = 0x0C // Command code
// Bytes to disable detection forwarding from the digibabel
const DET_OFF_CMD_CODE = 0x0D // Command code
// Bytes to read config from the digibabel (uses DET_ON_CMD_CODE)
const READ_CFG_OP_CODE = 0x01 // Operation code to read config (used with DET_ON_CMD_CODE)
const READ_CFG_PL = 0x00 // Command payload to read current config (returns current config in ACK payload)
// Bytes to disable LED blinking during detections (Lotek notes that LED blinking can reduce the max detection rate)
const LED_OFF_CMD_CODE = 0x0E // Command code
// "Set receiver serial number": the 4-byte payload is the new serial number, LSB
// first, which is the byte order the receiver reports its own serial in. See
// DigiBabel.setSerialNumber() for why guessing that is safe here.
const SET_SERIAL_CMD_CODE = 0x10 // Command code
const SET_SERIAL_PL_LEN = 4 // Payload length: a 32-bit serial number
// Highest serial number that may be written. 0 and 0xFFFFFFFF are left alone as the
// values a blank or erased EEPROM reads back as.
const SET_SERIAL_MAX = 0xFFFFFFFE
// Bytes to reset RF module. Required for new RF parameters to take effect.
const RF_MODULE_RESET_CODE = 0x11 // Command code
const RF_MODULE_RESET_PL = 0x01 // Command payload
// Firmware builds differ in how they acknowledge an RF module reset: some reply
// with 0xFE, others echo back the RF parameters that were just set. Both are
// accepted, so the echo form is checked against the payload actually sent rather
// than against a fixed literal.
const RF_MODULE_RESET_ACK_PL = 0xFE // Expected ACK payload on firmware that replies 0xFE
// Settle time after an RF module reset, before further commands are sent.
const RF_MODULE_RESET_SETTLE_MS = 500
// Firmware version labels. These are not read off the receiver -- nothing in any reply
// reports a version number -- they are inferred from which commands it answers:
//   0    READ_CFG (0x0C op 0x01) is not supported; it echoes the command back instead
//   1    READ_CFG returns the 6-byte config payload
//   1.1  an RF module reset is acknowledged with 0xFE, meaning the reset itself latches
//        new RF parameters (DBU-1a behaviour) rather than needing a power cycle
// The fractional part is deliberate: dashboard.js turns .1 into the letter "a" to build
// the "DigiBabel-1a" device type label Lotek uses.
const FW_VERSION_NONE = 0
const FW_VERSION_READ_CFG = 1
const FW_VERSION_RESET_LATCHES = 1.1
// "Set RF parameters": sets sync word, frequency deviation, bit rate and whether
// the extended payload format is used. See the payload layout in the file header.
const RF_PARAMS_CMD_CODE = 0x0B // Command code
const RF_SYNC_WORD_FIELD_LEN = 4 // Width of the sync word field in the payload
// Per-encoding RF parameters. syncWord holds the sync word bytes in transmission
// order; its length becomes the sync word size byte, and the field is zero padded
// out to RF_SYNC_WORD_FIELD_LEN bytes in the payload.
const RF_ENCODING_PARAMS = {
  [ENCODING_25]: {
    syncWord: Buffer.from([0xAA, 0xAA, 0xD3, 0x91]),
    freqDeviation: 0x19,
    bitRate: 0x19,
  },
  [ENCODING_100]: {
    syncWord: Buffer.from([0xAA, 0xAA, 0x88, 0x77]),
    freqDeviation: 0x32,
    bitRate: 0x64,
  },
}
// Expected payload bytes in the ACK responses to the above commands
const DET_ON_ACK_PL = 0xFE
const DET_OFF_ACK_PL = 0xFF
const LED_OFF_ACK_PL = 0xFE
// Timeout for ACK responses
const CMD_ACK_TIMEOUT_MS = 2000

// ===== Developer-mode message log
// Every frame sent to, or received from, a DigiBabel is rendered as one line of
// fixed-width columns and emitted as a "digibabelMsg" event for the dashboard panels:
//
//   DIR TS                     PORT  START SIZE  CMD   OP    PAYLOAD             CRC     STOP
//
// DIR is an arrow giving the direction the frame travelled; everything from START on is
// hex. SIZE is both bytes of the length field, in the order they travelled, so a
// one-byte payload reads 0100.
//
// Both that header (exported as MSG_LOG_HEADER, which the dashboard publishes into the
// header widget above each panel) and the data lines are generated from MSG_LOG_COLS, so
// the two cannot drift apart. Each column's width includes the gap that follows it, and
// fits the widest value this protocol routinely produces -- an 8-byte RF configuration
// write, or a 6-byte detection -- so only an extended-payload detection can overflow one;
// see msgLogRow for what happens then. A "right" column is right-aligned under its label
// -- a one- and a two-digit port number then line up with each other -- and everything
// else is left-aligned at it.
//
// Timestamps are UTC, to the millisecond: frames in a burst arrive inside the same second.
const MSG_LOG_DIR_SENT = '\u25BA'  // towards the receiver
const MSG_LOG_DIR_RECV = '\u25C4'  // from the receiver
const MSG_LOG_COLS = [
  { label: 'DIR',     width:  4 },
  { label: 'TS',      width: 26 },
  { label: 'PORT',    width:  6 },
  { label: 'START',   width:  6 },
  { label: 'SIZE',    width:  6 },
  { label: 'CMD',     width:  6 },
  { label: 'OP',      width:  6 },
  { label: 'PAYLOAD', width: 44 },
  { label: 'CRC',     width:  8 },
  { label: 'STOP',    width:  0 }, // last column: nothing to pad out to
]
const MSG_LOG_HEADER = MSG_LOG_COLS.map(c => c.label.padEnd(c.width)).join('')

function hex8(v) { return (v & 0xFF).toString(16).toUpperCase().padStart(2, '0') }

// Lay one row of values out in the columns above.
function msgLogRow(values) {
  return MSG_LOG_COLS.map((c, i) => {
    const v = String(values[i] ?? '')
    return v.length >= c.width ? v + ' ' : v.padEnd(c.width)
  }).join('').trimEnd()
}

// "yyyy-mm-dd hh:mm:ss.mmm" in UTC, i.e. an ISO timestamp with the 'T' and the trailing
// 'Z' taken out.
function msgLogTimestamp(when) {
  return when.toISOString().replace('T', ' ').replace('Z', '')
}

// Render one complete frame. Reads the bytes back out of the frame buffer rather than
// taking the fields separately, so a logged line always shows what is actually on the
// wire -- including a start/stop flag or CRC that isn't what we expected.
function formatFrameLine(port, direction, frame) {
  const length = frame.readUInt16LE(1)
  const payload = frame.slice(PAYLOAD_OFFSET, PAYLOAD_OFFSET + length)
  const crcOffset = PAYLOAD_OFFSET + length
  // The SIZE column shows the length field's bytes in the order they travelled, like
  // every other column here, so a one-byte payload sent as 01 00 reads "0100".
  const sizeHex = hex8(frame[1]) + hex8(frame[2])
  return msgLogRow([
    direction === 'sent' ? MSG_LOG_DIR_SENT : MSG_LOG_DIR_RECV,
    msgLogTimestamp(new Date()),
    String(port),
    hex8(frame[0]),
    sizeHex,
    hex8(frame[COMMAND_CODE_OFFSET]),
    hex8(frame[OPERATION_CODE_OFFSET]),
    payload.toString('hex').toUpperCase(),
    hex8(frame[crcOffset]) + hex8(frame[crcOffset + 1]),
    hex8(frame[frame.length - 1]),
  ])
}

// Read the developer-mode flag off the global Acquisition config. A receiver plugged in
// after boot gets no "acquisition" event until the next config change, so the initial
// value has to come from here rather than from the event alone.
function developerModeEnabled() {
  return typeof Acquisition !== 'undefined' && !!Acquisition?.developer_mode
}

// Reach the configuration store, which main.js constructs as a global. Returns null
// when there isn't one, so this module keeps working (writing RF parameters on every
// device bring-up, as it did before the store existed) in a harness that doesn't set
// one up.
function digibabelStore() {
  return typeof DigiBabelStore !== 'undefined' ? DigiBabelStore : null
}

// CRC-16-CCITT (False) implementation
// Polynomial: 0x1021, init varies, RefIn/RefOut: False, XorOut: 0x0000
const POLY16 = 0x1021

// CRC-8 implementation
// Polynomial: 0x07, init=0x00, refin/refout=false, xorout=0x00
const POLY8 = 0x07

function calcIncrCrc16(bNext, uInit) {
  // Incrementally update CRC16 with a single next byte.
  let uCrc = uInit & 0xFFFF
  let uTemp = (bNext & 0xFF) << 8
  uCrc ^= uTemp
  for (let i = 0; i < 8; i++) {
    if ((uCrc & 0x8000) !== 0) {
      uCrc = ((uCrc << 1) ^ POLY16) & 0xFFFF
    } else {
      uCrc = (uCrc << 1) & 0xFFFF
    }
  }
  return uCrc & 0xFFFF
}

function calcCrc16(data, offset, uInit) {
  // Compute CRC16 over a byte buffer from offset to end.
  let uCrc = uInit & 0xFFFF
  for (let i = offset; i < data.length; i++) {
    uCrc = calcIncrCrc16(data[i], uCrc)
  }
  // Lotek CRCs are little endian - swap bytes
  const msb = (uCrc >> 8) & 0xFF
  const lsb = uCrc & 0xFF
  return ((lsb << 8) | msb) & 0xFFFF
}

function calcCrc8(data, offset, initValue) {
  // Compute CRC8 over a byte buffer from offset to end.
  let crc = (initValue ?? 0x00) & 0xFF
  for (let i = offset ?? 0; i < data.length; i++) {
    crc ^= data[i] & 0xFF
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x80) !== 0) {
        crc = ((crc << 1) ^ POLY8) & 0xFF
      } else {
        crc = (crc << 1) & 0xFF
      }
    }
  }
  return crc & 0xFF
}

function hamming74ErrorCorrection(codeword) {
  // Correct a single-bit error in a Hamming(7,4) codeword and report whether correction was applied.
  // Hamming(7,4): use only the lower 7 bits of each received byte.
  const b = codeword & 0x7F
  const bits = new Array(7)
  for (let i = 0; i < 7; i++) {
    bits[i] = (b >> i) & 0x01
  }

  // Syndrome bits from parity-check rows:
  // s0: [1,0,1,0,1,0,1], s1: [0,1,1,0,0,1,1], s2: [0,0,0,1,1,1,1]
  const s0 = (bits[0] ^ bits[2] ^ bits[4] ^ bits[6]) & 0x01
  const s1 = (bits[1] ^ bits[2] ^ bits[5] ^ bits[6]) & 0x01
  const s2 = (bits[3] ^ bits[4] ^ bits[5] ^ bits[6]) & 0x01
  const syndrome = (s2 << 2) | (s1 << 1) | s0

  let corrected = false
  if (syndrome !== 0) {
    const errorPos = syndrome - 1
    if (errorPos < 7) {
      bits[errorPos] ^= 0x01
      corrected = true
    }
  }

  let correctedCodeword = 0
  for (let i = 0; i < 7; i++) {
    correctedCodeword |= (bits[i] & 0x01) << i
  }

  return { correctedCodeword: correctedCodeword & 0x7F, corrected }
}

function buildFrame(commandCode, operationCode, payload) {
  // Build a complete framed DigiBabel command with CRC and delimiters:
  //
  //   START | LENGTH (2 bytes, LSB first: a one-byte payload is 01 00) | COMMAND |
  //   OPERATION | PAYLOAD (LENGTH bytes, at offset 5) | CRC16 (2 bytes, MSB first) | STOP
  //
  // LENGTH counts the payload alone: the bytes from offset 5 up to, but not including,
  // the CRC.  The CRC covers the command and operation codes and the payload, i.e.
  // everything between the length field and the CRC itself.
  const N = payload.length
  if (N > MAX_PAYLOAD_LEN) {
    throw new Error(`Payload length must be <= ${MAX_PAYLOAD_LEN}`)
  }

  const head = Buffer.alloc(LENGTH_FIELD_LEN + 2)
  head.writeUInt16LE(N, 0)
  head[LENGTH_FIELD_LEN] = commandCode & 0xFF
  head[LENGTH_FIELD_LEN + 1] = operationCode & 0xFF
  const core = Buffer.concat([head, payload])
  const crc = calcCrc16(core.slice(LENGTH_FIELD_LEN), 0, 0)

  return Buffer.concat([
    Buffer.from([START_FLAG]),
    core,
    Buffer.from([(crc >> 8) & 0xFF, crc & 0xFF]),
    Buffer.from([STOP_FLAG])
  ])
}

function delay(ms) {
  // Await a fixed settle time between commands.
  return new Promise(resolve => setTimeout(resolve, ms))
}

function buildRfParamsPayload(encoding, extendedPayload) {
  // Build the 8-byte "Set RF parameters" payload for one encoding/payload-format pair.
  const params = RF_ENCODING_PARAMS[encoding]
  if (!params) {
    throw new Error(`Unknown DigiBabel encoding '${encoding}'; expected one of ` +
                    Object.keys(RF_ENCODING_PARAMS).join(', '))
  }
  const syncWord = params.syncWord
  if (syncWord.length < 1 || syncWord.length > RF_SYNC_WORD_FIELD_LEN) {
    throw new Error(`Sync word for '${encoding}' must be 1..${RF_SYNC_WORD_FIELD_LEN} bytes, ` +
                    `got ${syncWord.length}`)
  }

  // 8 bytes: sync word size + sync word field + deviation + bit rate + payload enable.
  // Zero-filled, so a sync word shorter than the field stays zero padded.
  const payload = Buffer.alloc(4 + RF_SYNC_WORD_FIELD_LEN)
  payload[0] = syncWord.length & 0xFF
  syncWord.copy(payload, 1)
  payload[1 + RF_SYNC_WORD_FIELD_LEN] = params.freqDeviation & 0xFF
  payload[2 + RF_SYNC_WORD_FIELD_LEN] = params.bitRate & 0xFF
  payload[3 + RF_SYNC_WORD_FIELD_LEN] = extendedPayload ? 0x01 : 0x00
  return payload
}

function buildSetSerialPayload(serial) {
  // Build the 4-byte "Set receiver serial number" payload: the serial number LSB
  // first, matching the order READ_CFG reports it in (see logReadConfigPayload).
  const payload = Buffer.alloc(SET_SERIAL_PL_LEN)
  payload.writeUInt32LE(serial >>> 0, 0)
  return payload
}

// Pick the settings that apply to one port out of the `digibabel` object carried by
// the "acquisition" event: { encoding, extended_payload, ports: { "<port>": {...} } }.
// A port with no entry in `ports` follows the station-wide default at the top level.
// Mirrors digibabelSettingsFor() in config.js; kept local so this module stays
// independent of the config module.
function resolvePortSettings(digibabel, port) {
  const base = digibabel ?? {}
  const override = base.ports?.[String(port)]
  return { ...base, ...(override ?? {}) }
}

function normalizeEncoding(encoding, port) {
  // Accept any case/padding and either spelling (see ENCODING_ALIASES); fall back to
  // the default rather than failing device bring-up. Always returns one of the
  // canonical RF_ENCODING_PARAMS keys, so callers can compare results with ===.
  if (encoding == null) return DEFAULT_ENCODING
  const normalized = String(encoding).trim().toLowerCase()
  const canonical = ENCODING_ALIASES[normalized]
  if (canonical != null) return canonical
  console.log(`Unknown DigiBabel encoding '${encoding}' on port ${port}; ` +
              `falling back to '${DEFAULT_ENCODING}'`)
  return DEFAULT_ENCODING
}

// ===== Developer-mode command sending
// The dashboard's "Send command" pop-up sends a hand-written command to one receiver.
// It exists to capture exchanges whose wire format is not known here yet -- the
// set-serial-number command (0x10) below being the one that matters -- so it sends what it
// is given and reports what comes back, rather than offering a list of known commands.
//
// A payload longer than this would not fit the protocol's single length byte alongside a
// command worth sending; the longest this module itself sends is the 8-byte RF parameter
// write.
const SEND_CMD_MAX_PAYLOAD = 10

// Read one hex byte written any of the ways a person reasonably might: "0x0b", "0B", "b".
// Returns null for anything that is not one byte, so the caller can say so rather than
// quietly sending a zero.
function parseHexByte(text) {
  const s = String(text ?? '').trim().replace(/^0x/i, '')
  if (!/^[0-9a-f]{1,2}$/i.test(s)) return null
  return parseInt(s, 16)
}

// Read a payload written as hex bytes, with or without "0x" and with any of the usual
// separators between them: "01 02 0a", "0x01,0x02", "01020a". Empty means an empty
// payload, which is what most commands take. Returns null if it is not whole bytes of hex.
function parseHexPayload(text) {
  const s = String(text ?? '').trim().replace(/0x/gi, '').replace(/[\s,:_.-]+/g, '')
  if (s.length === 0) return Buffer.alloc(0)
  if (!/^[0-9a-f]+$/i.test(s) || s.length % 2 !== 0) return null
  return Buffer.from(s, 'hex')
}

function normalizePayload(payload) {
  // Require a Buffer so callers make payload size explicit at the call site.
  if (Buffer.isBuffer(payload)) {
    return payload
  }
  throw new Error('Payload must be a Buffer')
}

class DigiBabel {
  // Initialize a receiver instance and open its serial stream immediately.
  constructor(matron, dev, options) {
    if (!didEnum) this.enum()

    this.matron = matron
    this.dev = dev
    this.options = options ?? {}
    this.debugRawHex = !!(this.options.debugRawHex ?? this.options.debug_raw_hex ?? DEBUG_RAW_HEX)
    // RF configuration: over-the-air encoding, and whether the extended payload
    // format is used. Both fall back to the module-level defaults when unset.
    this.encoding = normalizeEncoding(
      this.options.encoding ?? this.options.digibabelEncoding ?? this.options.digibabel_encoding,
      dev?.attr?.port ?? '?')
    this.extendedPayload = !!(this.options.extendedPayload ??
                              this.options.extended_payload ??
                              DEFAULT_EXTENDED_PAYLOAD)
    this.reconfiguring = false // guards against overlapping reconfigure runs
    this.sp = null // opened serial device
    this.buffer = Buffer.alloc(0) // buffer for incoming data
    this.retries = 0 // number of retries opening the device
    this.initialized = false // whether init messages have been sent
    this.pendingControlAck = null // pending control-command acknowledgement waiter
    // Gates the sent/received message log below. Toggled from the dashboard at any time.
    this.developerMode = developerModeEnabled()
    // Inferred firmware version; see FW_VERSION_* above. Raised by setFwVersion() only,
    // which is also the one place it is announced to the dashboard.
    this.fwVersion = FW_VERSION_NONE
    // Whether the RF module reset sent by the most recent setRfParameters() was
    // acknowledged with 0xFE. Kept apart from fwVersion deliberately: the version is a
    // label that may be recovered from the store without talking to the receiver, while
    // this must only ever reflect what this receiver answered on this write. See
    // rfParametersLatched().
    this.resetLatchedAck = false
    // Identity and configuration state, all filled in during init: the serial number
    // read off the receiver, which model it turned out to be, whether it is holding a
    // configuration it hasn't started using yet, and the other port reporting the same
    // serial number if there is one.
    this.serial = null
    this.model = Store.MODEL_UNKNOWN
    this.powerCyclePending = false
    this.conflictPort = null

    this.matron.on("devRemoved", (dev) => this.devRemoved(dev))
    // A receiver sharing this one's serial number being plugged in or pulled out changes
    // whether this one is in a clash, without anything happening on this port.
    this.matron.on("digibabelClaims", (serial) => this.refreshConflict(serial))
    // Re-apply RF settings when the acquisition config changes, so a dashboard
    // change takes effect without replugging the receiver.
    this.matron.on("acquisition", (config) => this.applyAcquisitionConfig(config))
    // Pick up developer-mode changes. Kept separate from applyAcquisitionConfig() because
    // that one returns early for a removed device and only cares about RF settings.
    this.matron.on("acquisition", (config) => {
      if (config && 'developer_mode' in config) this.developerMode = !!config.developer_mode
    })
    // Developer-mode actions from the dashboard. Both are addressed to a port, since the
    // dashboard holds no reference to these instances, and only the instance that opened a
    // receiver's serial port can write to it. A removed device ignores them.
    this.matron.on("digibabelSendCommand", (req) => {
      if (this.dev && String(req?.port) === String(this.getPort())) this.sendDeveloperCommand(req)
    })
    this.matron.on("digibabelSetSerial", (req) => {
      if (this.dev && String(req?.port) === String(this.getPort())) this.setSerialFromDashboard()
    })

    this.init_sp()
  }

  getPort() {
    // Resolve current USB port number safely for logs/state updates.
    return this.dev?.attr?.port ?? '?'
  }

  getPath() {
    // Resolve current device path safely for logs after unplug events.
    return this.dev?.path ?? '<removed>'
  }

  // enumerate serial ports for debugging purposes
  enum() {
    didEnum = true
    SerialPort.list().then((list) => {
      list.forEach((port) => {
        console.log("SerialPort: " + JSON.stringify(port) + "\n")
      })
    })
  }

  close() {
    // Close and detach the serial stream for this receiver instance.
    if (this.sp) {
      if (this.sp.isOpen) this.sp.close()
      this.sp = null
      console.log("Removed " + this.getPath())
    }
  }

  devRemoved(dev) {
    // React only to removal of this specific device and clear local handle.
    if (!this.dev || dev.path != this.dev.path) return
    const port = this.getPort()
    this.close()
    this.dev = null
    // Give up this port's hold on its serial number, and tell any receiver that was
    // clashing with it, since pulling this one out may have ended the clash.
    const store = digibabelStore()
    if (!store || this.serial == null) return
    for (const key of store.release(port)) this.matron.emit("digibabelClaims", parseInt(key, 16))
  }

  init_sp() {
    // Open the serial device and install event handlers for lifecycle and frame input.
    if (!this.dev) return // device removed
    this.matron.emit("devState", this.dev.attr.port, "init")
    const path = this.dev.path
    const sp = new SerialPort({ 
      path: path, 
      baudRate: 230400,
      dataBits: 8,
      parity: 'none',
      stopBits: 1
    })
    const did = debugId++
    
    sp.on("open", () => {
      console.log(`Opened DigiBabel SerialPort #${did} ${path}`)
      // Send initialization messages after a short delay
      setTimeout(() => this.sendInitMessages(), 1000)
    })
    
    sp.on("close", () => {
      console.log(`DigiBabel SerialPort #${did} ${path} was closed`)
      if (this.dev && !this.dev.state?.startsWith("err"))
        this.matron.emit("devState", this.dev.attr.port, "error", "port was closed")
    })
    
    sp.on("error", err => {
      console.log(`Error on DigiBabel SerialPort #${did} ${path}: ${err.message}\nStack: ${err.stack}`)
      if (this.dev && !this.dev.state?.startsWith("err"))
        this.matron.emit("devState", this.dev.attr.port, "error", err.message)
      if (sp.isOpen) sp.close()
      if (this.retries++ < 3) {
        setTimeout(() => {
          this.init_sp()
        }, this.retries < 3 ? 10000 : 60000)
      }
    })
    
    // Hook up data parser
    sp.on("data", data => {
      if (this.debugRawHex) {
        const port = this.dev?.attr?.port ?? '?'
        const ts = (Date.now() / 1000).toFixed(3)
        console.log(`DigiBabel raw rx port ${port} ts=${ts} len=${data.length} hex=${data.toString('hex').toUpperCase()}`)
      }
      this.buffer = Buffer.concat([this.buffer, data])
      this.processBuffer()
    })
    
    this.sp = sp
    console.log("Starting DigiBabel read stream using SerialPort at", path)
  }

  // Publish one frame to the dashboard message log. Does nothing unless developer mode is
  // on, so there is no cost to this in normal field operation.
  logFrame(direction, frame) {
    if (!this.developerMode) return
    this.matron.emit("digibabelMsg", {
      port: this.getPort(),
      direction,
      // Lets the dashboard filter out detections, which otherwise swamp the received
      // panel. Flagged here so the command code stays knowledge of this module.
      isTag: frame[COMMAND_CODE_OFFSET] === TAG_DETECTION_CMD,
      line: formatFrameLine(this.getPort(), direction, frame),
    })
  }

  sendControlFrame(commandCode, operationCode, payload, expectedAckPayload, label) {
    // Send one control command and resolve when a matching protocol-level acknowledgement arrives.
    // If expectedAckPayload is null/undefined, resolve with whatever payload the response carries.
    if (!this.dev || !this.sp || !this.sp.isOpen) {
      return Promise.reject(new Error(`Cannot send ${label}: serial port not open`))
    }

    if (this.pendingControlAck) {
      return Promise.reject(new Error(`Cannot send ${label}: another control acknowledgement is pending`))
    }

    const payloadBuffer = normalizePayload(payload)
  const allowAnyAckPayload = expectedAckPayload == null
  const expectedAckBuffer = allowAnyAckPayload ? null : normalizePayload(expectedAckPayload)
    const data = buildFrame(commandCode, operationCode, payloadBuffer)
    if (this.debugRawHex) {
      const port = this.getPort()
      const ts = (Date.now() / 1000).toFixed(3)
      console.log(`DigiBabel raw tx port ${port} ts=${ts} len=${data.length} hex=${data.toString('hex').toUpperCase()}`)
    }

    return new Promise((resolve, reject) => {
      // Start an acknowledgement timeout so init cannot hang indefinitely.
      const timeout = setTimeout(() => {
        if (this.pendingControlAck?.label !== label) return
        this.pendingControlAck = null
        reject(new Error(`Timed out waiting for ${label} acknowledgement`))
      }, CMD_ACK_TIMEOUT_MS)

      // Track the expected response shape to match in parseFrame().
      this.pendingControlAck = {
        label,
        commandCode,
        operationCode,
        allowAnyAckPayload,
        expectedAckPayload: expectedAckBuffer,
        resolve,
        reject,
        timeout,
      }

      // Write request frame to the serial port; acknowledgement is handled asynchronously from input frames.
      this.sp.write(data, (err) => {
        if (!this.dev) {
          if (this.pendingControlAck?.label === label) {
            clearTimeout(timeout)
            this.pendingControlAck = null
          }
          reject(new Error(`Cannot complete ${label}: device removed`))
          return
        }

        if (err) {
          if (this.pendingControlAck?.label === label) {
            clearTimeout(timeout)
            this.pendingControlAck = null
          }
          console.log(`Error writing ${label} message to ${this.getPath()}: ${err}`)
          reject(err)
          return
        }

        this.logFrame('sent', data)
        console.log(`Sent DigiBabel ${label} message to port ${this.getPort()}, waiting for ack`)
      })
    })
  }

  handleControlAck(frameCommandCode, frameOperationCode, payload) {
    // Match an incoming non-tag response against the currently pending command acknowledgement.
    const pending = this.pendingControlAck
    if (!pending) return false

    if (frameCommandCode !== pending.commandCode ||
        frameOperationCode !== pending.operationCode) {
      return false
    }

    clearTimeout(pending.timeout)
    this.pendingControlAck = null

    if (pending.allowAnyAckPayload) {
      console.log(`Received DigiBabel response for ${pending.label} on port ${this.getPort()}: payload=${payload.toString('hex').toUpperCase()}`)
      pending.resolve(payload)
      return true
    }

    if (payload.equals(pending.expectedAckPayload)) {
      console.log(`Received DigiBabel ack for ${pending.label} on port ${this.getPort()}`)
      pending.resolve(payload)
    } else {
      const payloadHex = payload.toString('hex').toUpperCase()
      const expectedHex = pending.expectedAckPayload.toString('hex').toUpperCase()
      const err = new Error(`Unexpected ack payload for ${pending.label}: ${payloadHex} (expected ${expectedHex})`)
      console.log(err.message)
      pending.reject(err)
    }
    return true
  }

  logReadConfigPayload(configPayload) {
    // READ_CFG response payload layout (6 bytes):
    //   bytes 0..3: receiver serial number, LSB first
    //   byte 4:     echoed read-config command code (0x00)
    //   byte 5:     detection forwarding state (0x01 = forwarding on)
    // Note what is NOT in here: the receiver reports nothing about its bit rate,
    // frequency deviation or payload format, so there is no way to read a receiver's
    // RF configuration back off it. The "Read current config" command (0x00) returns
    // this same payload and so adds nothing.
    if (!Buffer.isBuffer(configPayload)) {
      throw new Error('Invalid READ_CFG response: payload is not a Buffer')
    }
    if (configPayload.length !== 6) {
      throw new Error(`Invalid READ_CFG response length ${configPayload.length}; expected 6 bytes`)
    }

    // Little endian on the wire, so read it back as a number and print it the way the
    // serial numbers are quoted elsewhere (every DBU-1 ships as 0x10B20749).
    const receiverSerial = configPayload.readUInt32LE(0)
    const echoedPayload = configPayload[4] & 0xFF
    const detForwarding = configPayload[5] & 0xFF

    console.log(
      `DigiBabel config on port ${this.getPort()}: ` +
      `receiverSerial=0x${receiverSerial.toString(16).toUpperCase().padStart(8, '0').toUpperCase()}, ` +
      `echoedPayload=0x${echoedPayload.toString(16).toUpperCase().padStart(2, '0')}, ` +
      `detectionForwarding=${detForwarding !== 0 ? 'on' : 'off'} ` +
      `(0x${detForwarding.toString(16).toUpperCase().padStart(2, '0')})`
    )

    if (echoedPayload !== READ_CFG_PL) {
      console.log(
        `Unexpected READ_CFG echoed payload on port ${this.getPort()}: ` +
        `0x${echoedPayload.toString(16).toUpperCase().padStart(2, '0')} (expected 0x${READ_CFG_PL.toString(16).toUpperCase().padStart(2, '0')})`
      )
    }

    return receiverSerial
  }

  async applyAcquisitionConfig(config) {
    // Adopt a changed encoding / extended payload setting from acquisition.json.
    // Each receiver is configured independently: a port-specific entry under
    // digibabel.ports wins over the station-wide default, so a config change made
    // on another port leaves this receiver untouched (see the no-op return below).
    if (!this.dev) return
    const port = this.getPort()
    const settings = resolvePortSettings(config?.digibabel, port)
    const encoding = normalizeEncoding(settings.encoding, port)
    const extendedPayload = !!(settings.extended_payload ?? DEFAULT_EXTENDED_PAYLOAD)

    if (encoding === this.encoding && extendedPayload === this.extendedPayload) return
    console.log(`DigiBabel port ${port}: RF config changed to ${encoding} encoding, ` +
                `extended payload ${extendedPayload ? 'enabled' : 'disabled'}`)
    this.encoding = encoding
    this.extendedPayload = extendedPayload

    // Not up yet: sendInitMessages() will pick up the new values on its own.
    if (!this.initialized || !this.sp?.isOpen) return
    // A command is already in flight (init, or an overlapping change); skip this
    // round rather than colliding on the single pending-ack slot.
    if (this.reconfiguring || this.pendingControlAck) {
      console.log(`DigiBabel port ${port}: deferring RF reconfigure, command in flight`)
      return
    }

    this.reconfiguring = true
    try {
      // Stop detections while the RF module is reconfigured and reset, then resume.
      await this.sendControlFrame(DET_OFF_CMD_CODE, CMD_OP_CODE,
        Buffer.from([CMD_PL]), Buffer.from([DET_OFF_ACK_PL]), 'detection forwarding disable')
      await this.configureFromStore()
      if (!this.dev || !this.sp?.isOpen) return
      await this.sendControlFrame(DET_ON_CMD_CODE, CMD_OP_CODE,
        Buffer.from([CMD_PL]), Buffer.from([DET_ON_ACK_PL]), 'detection forwarding enable')
    } catch (err) {
      if (!this.dev || this.dev.state?.startsWith("err")) return
      const msg = `DigiBabel RF reconfigure failed: ${err.message}`
      console.log(msg)
      this.matron.emit("devState", this.getPort(), "error", msg)
    } finally {
      this.reconfiguring = false
    }
  }

  async setRfParameters() {
    // Push the configured encoding and extended payload format, then reset the RF
    // module so the new parameters take effect.
    // Nothing is latched until this write's own reset says so, and firmware with no
    // reset command returns below without ever answering one.
    this.resetLatchedAck = false
    const payload = buildRfParamsPayload(this.encoding, this.extendedPayload)
    const label = `RF parameters set (${this.encoding} encoding, extended payload ` +
                  `${this.extendedPayload ? 'enabled' : 'disabled'})`

    // The device acknowledges this command by echoing the request payload verbatim.
    await this.sendControlFrame(RF_PARAMS_CMD_CODE, CMD_OP_CODE,
                                payload, payload, label)

    // Reset the RF module, which is what actually latches the new parameters.
    if (!this.dev || !this.sp || !this.sp.isOpen) return

    // Firmware v0 has no RF module reset command, so those receivers need a power
    // cycle before new RF parameters take effect.
    if (this.fwVersion < 1) {
      console.log(`DigiBabel port ${this.getPort()}: firmware v${this.fwVersion} has no RF ` +
                  `module reset command; power cycle the receiver for the new RF ` +
                  `parameters to take effect`)
      return
    }

    // Accept either acknowledgement form (see RF_MODULE_RESET_ACK_PL). Anything else
    // is logged rather than thrown, so an unrecognised but harmless ack doesn't fail
    // device init after the parameters have already been written.
    const ack = await this.sendControlFrame(RF_MODULE_RESET_CODE, CMD_OP_CODE,
                                            Buffer.from([RF_MODULE_RESET_PL]), null,
                                            'RF module reset')
    const ackOk = (ack.length === 1 && ack[0] === RF_MODULE_RESET_ACK_PL) || ack.equals(payload)
    if (!ackOk) {
      console.log(`DigiBabel port ${this.getPort()}: unexpected RF module reset ack ` +
                  `${ack.toString('hex').toUpperCase()} (expected ` +
                  `${RF_MODULE_RESET_ACK_PL.toString(16).toUpperCase()} or ${payload.toString('hex').toUpperCase()})`)
    }
    
    // A 0xFE acknowledgement is the only signal any firmware gives that the reset
    // latches new RF parameters by itself. The length check matters: an echo of the RF
    // parameters is also a valid ack, and judging it by its first byte alone would
    // misread any future payload that happens to start 0xFE.
    if (ack.length === 1 && ack[0] === RF_MODULE_RESET_ACK_PL) {
      this.resetLatchedAck = true
      this.setFwVersion(FW_VERSION_RESET_LATCHES, 'it acknowledged the RF module reset')
    }

    // Give the RF module time to come back up before sending further commands.
    await delay(RF_MODULE_RESET_SETTLE_MS)
  }

  // Tell the dashboard which firmware this receiver appears to be running.
  announceFwVersion(why) {
    console.log(`DigiBabel port ${this.getPort()}: firmware version ${this.fwVersion} (${why})`)
    this.matron.emit("digibabelRadioVersion", { port: this.getPort(), version: `${this.fwVersion}` })
  }

  // The one place the inferred firmware version is raised, and the one place a raise is
  // announced. It only ever rises: every signal that lifts it is positive proof that the
  // receiver answers a particular command, while no signal proves the absence of a
  // feature, so a later unrecognised reply must not undo what a recognised one settled.
  setFwVersion(version, why) {
    if (!(version > this.fwVersion)) return false
    this.fwVersion = version
    this.announceFwVersion(why)
    return true
  }

  // The firmware version a receiver of a known model must be reporting, so that one
  // whose RF parameters are left alone still gets a device type label.
  //
  // DBU-1a is proof of FW_VERSION_RESET_LATCHES: that model is only ever concluded from
  // a 0xFE reset acknowledgement on a receiver not showing the factory serial number.
  //
  // DBU-1 maps to FW_VERSION_READ_CFG, which is a statement about the label rather than
  // about the firmware. rfParametersLatched() distrusts a 0xFE ack from a factory-serial
  // receiver, so a DBU-1 may well answer 0xFE and still be a DBU-1; reporting 1.1 for it
  // would put "DigiBabel-1a" against a DBU-1. The model wins here, as it does elsewhere.
  fwVersionForModel(model) {
    if (model === Store.MODEL_DBU1A) return FW_VERSION_RESET_LATCHES
    if (model === Store.MODEL_DBU1) return FW_VERSION_READ_CFG
    return null
  }

  // Ask the receiver which firmware it is running without writing any RF parameters, by
  // sending the RF module reset on its own and reading the acknowledgement.
  //
  // A bare reset re-latches whatever the receiver already holds in its RF parameter
  // registers, so the caller must first have established that those registers hold the
  // configuration this port wants -- see resolveFwVersion(). Nothing is written and
  // nothing is recorded here, so a failure costs only the device type label: it is
  // logged, never thrown.
  async probeRfVersion() {
    // Firmware with no READ_CFG has no RF module reset command either.
    if (this.fwVersion < FW_VERSION_READ_CFG) return
    if (!this.dev || !this.sp || !this.sp.isOpen) return
    try {
      const ack = await this.sendControlFrame(RF_MODULE_RESET_CODE, CMD_OP_CODE,
                                              Buffer.from([RF_MODULE_RESET_PL]), null,
                                              'RF module reset (firmware version probe)')
      if (ack.length === 1 && ack[0] === RF_MODULE_RESET_ACK_PL) {
        this.setFwVersion(FW_VERSION_RESET_LATCHES, 'it acknowledged a bare RF module reset')
        // The same inference rfParametersLatched() makes, and sound here because
        // resolveFwVersion() only reaches a probe for a receiver that is not showing the
        // factory serial number. Recording it stops this probe happening again.
        if (this.model === Store.MODEL_UNKNOWN) this.model = Store.MODEL_DBU1A
      } else {
        // Deliberately not read as proof of a DBU-1. A receiver being configured answers
        // this command by echoing the RF parameters just written to it, and there is no
        // capture of what it echoes when nothing was written, so an unrecognised reply
        // here settles nothing. The model stays unknown and is probed again next time.
        console.log(`DigiBabel port ${this.getPort()}: firmware version probe answered ` +
                    `${ack.toString('hex').toUpperCase()}, which settles nothing; leaving ` +
                    `the version at ${this.fwVersion}`)
      }
      // The reset was still a reset, so give the RF module time to come back up.
      await delay(RF_MODULE_RESET_SETTLE_MS)
    } catch (err) {
      console.log(`DigiBabel port ${this.getPort()}: firmware version probe failed ` +
                  `(${err.message}); leaving the version at ${this.fwVersion}`)
    }
  }

  // Settle the firmware version for a receiver whose RF parameters are being left alone.
  //
  // The version is otherwise only ever discovered as a side effect of writing those
  // parameters, because the RF module reset acknowledgement is the only signal that
  // tells 1.1 apart from 1. Skipping the write therefore used to leave a known DBU-1a
  // reporting version 1, which dashboard.js renders as the device type "DigiBabel-1".
  //
  // The model recorded in the store already carries this, so the ordinary case costs no
  // device traffic at all. The probe is the fallback for a record that cannot say, which
  // a record written by this module never is -- configureFromStore() resolves the model
  // from the reset acknowledgement before recording it -- so in practice the probe is
  // reached only for a hand-edited or pre-store digibabel.json.
  async resolveFwVersion({ safeToProbe }) {
    const fromModel = this.fwVersionForModel(this.model)
    if (fromModel != null) {
      this.setFwVersion(fromModel, `its stored record says it is a ${this.model}`)
      return
    }
    if (!safeToProbe) {
      console.log(`DigiBabel port ${this.getPort()}: ${Store.serialText(this.serial)} is of an ` +
                  `unrecorded model, but it is holding RF parameters it has not started using, ` +
                  `so its firmware version cannot be probed without latching them; reporting ` +
                  `version ${this.fwVersion}`)
      return
    }
    await this.probeRfVersion()
  }


  // Which model is this receiver? Every DBU-1 leaves the factory with the same serial
  // number, so seeing it is proof of a DBU-1; anything else is a receiver whose serial
  // has been set, which is the DBU-1a behaviour but also what a re-serialled DBU-1 looks
  // like, so the model recorded last time is used in preference to guessing. A receiver
  // that has never been placed stays unknown until the RF module reset settles it below.
  resolveModel(rec) {
    if (this.serial === Store.FACTORY_SERIAL) return Store.MODEL_DBU1
    if (rec?.model && rec.model !== Store.MODEL_UNKNOWN) return rec.model
    return Store.MODEL_UNKNOWN
  }

  // Did the receiver actually start using the RF parameters just written to it, or is it
  // still running its old ones until someone power cycles it? Two signals, used in this
  // order:
  //   - the factory serial number means a DBU-1, which never picks up new parameters
  //     without a power cycle however it answers the reset
  //   - otherwise the RF module reset acknowledgement this write actually got: 0xFE
  //     means the reset latched them (the DBU-1a behaviour), while an echo of the RF
  //     parameters means it did not
  // A factory-serial receiver that does acknowledge with 0xFE is a disagreement between
  // the two, and the serial wins: asking for a power cycle that wasn't needed costs one
  // unplug, while skipping one that was needed leaves the receiver quietly collecting
  // detections at the wrong bit rate.
  //
  // This reads resetLatchedAck, not fwVersion, for the same reason. A receiver already
  // known to be a DBU-1a has its version label recovered from the store without any
  // reset taking place (see resolveFwVersion), and letting that stand in for an
  // acknowledgement would invert the bias above: a later write whose reset went
  // unanswered would be recorded as latched on the strength of what the receiver did
  // last time it was asked.
  rfParametersLatched() {
    const latchedAck = this.resetLatchedAck
    if (this.serial !== Store.FACTORY_SERIAL) return latchedAck
    if (latchedAck) {
      console.log(`DigiBabel port ${this.getPort()}: receiver reports the factory serial ` +
                  `${Store.serialText(Store.FACTORY_SERIAL)}, so it is a DBU-1, yet it ` +
                  `acknowledged the RF module reset; still asking for a power cycle`)
    }
    return false
  }

  // Tell the dashboard which receiver this is and whether it needs attention.
  publishStatus() {
    this.matron.emit("digibabelStatus", {
      port: this.getPort(),
      serial: this.serial == null ? null : Store.serialKey(this.serial),
      model: this.model,
      powerCyclePending: !!this.powerCyclePending,
      conflictPort: this.conflictPort ?? null,
    })
  }

  // Re-check whether this receiver is sharing its serial number with another attached
  // one, after some other port claimed or released that serial. Driven by the
  // "digibabelClaims" event rather than polled, so a receiver already up to date learns
  // that it has a twin without anything happening on its own port.
  refreshConflict(serial) {
    const store = digibabelStore()
    if (!store || this.serial == null || !this.dev || serial !== this.serial) return
    const port = this.getPort()
    const others = store.portsFor(this.serial).filter(p => String(p) !== String(port))
    const conflictPort = others.length > 0 ? others[0] : null
    if (String(conflictPort) === String(this.conflictPort)) return
    this.conflictPort = conflictPort

    if (conflictPort != null) {
      console.log(`DigiBabel port ${port}: serial ${Store.serialText(this.serial)} is now ` +
                  `also reported by port ${conflictPort}; forgetting what was stored for it`)
      store.forget(this.serial)
    } else {
      // Alone on this serial again, so what is known about this receiver can go back in
      // the store. What it is running is what was written to it, which is what this
      // instance is holding.
      console.log(`DigiBabel port ${port}: serial ${Store.serialText(this.serial)} is no ` +
                  `longer shared; recording this receiver again`)
      store.noteSeen(this.serial, { model: this.model, port })
      store.noteWritten(this.serial, this.wantedSettings(), { latched: !this.powerCyclePending })
    }
    this.publishStatus()
  }

  // The configuration this port is asking its receiver for, in the shape the store keeps.
  wantedSettings() {
    return { encoding: this.encoding, extended_payload: this.extendedPayload }
  }

  // Read the serial number back off the receiver by asking for its config again.
  // Returns the serial it reports, or null when it answers with something that carries
  // none -- firmware with no read-config support echoes the command back instead.
  async readReportedSerial() {
    const payload = await this.sendControlFrame(DET_ON_CMD_CODE, READ_CFG_OP_CODE,
                                                Buffer.from([READ_CFG_PL]), null,
                                                'read detection settings')
    if (payload.length !== 6) {
      console.log(`DigiBabel port ${this.getPort()}: READ_CFG answered ${payload.length} ` +
                  `byte(s), which carries no serial number`)
      return null
    }
    return this.logReadConfigPayload(payload)
  }

  // Give this receiver a new serial number ("Set receiver serial number", COMMAND_CODE
  // 0x10). This is the only way out of the clash two DBU-1s create, since every DBU-1
  // reports the same factory serial and so cannot be told apart or tracked individually.
  //
  // The payload layout is not documented. It is written here as the 4-byte serial number
  // LSB first -- the same order the receiver reports its own serial in, which is the only
  // ordering the protocol gives any evidence for -- and that guess is safe to make
  // because it cannot write a wrong serial number:
  //   - a command the receiver does not understand is answered 0x83 (invalid command)
  //     and changes nothing, so a wrong layout is rejected rather than applied
  //   - nothing is recorded, and this instance keeps its old identity, unless the
  //     receiver reports the new serial back when its config is read again
  // So a layout that does not work shows up as a failed button press, not as a permanent
  // wrong serial on one of a few hundred receivers in the field.
  //
  // Returns { serial, latched }: the serial number the receiver reports now, and whether
  // the write has taken effect. A DBU-1 latches new parameters only on a power cycle, so
  // `latched: false` is an expected outcome and not an error -- the receiver is flagged
  // for a power cycle, exactly as a pending RF parameter write is. Throws only when the
  // receiver did not accept the command at all.
  async setSerialNumber(newSerial) {
    const port = this.getPort()
    if (!Number.isInteger(newSerial) || newSerial < 1 || newSerial > SET_SERIAL_MAX) {
      throw new Error(`cannot set the serial number on port ${port}: ${newSerial} is not a ` +
                      `usable DigiBabel serial number`)
    }
    if (!this.dev || !this.sp?.isOpen) {
      throw new Error(`cannot set the serial number on port ${port}: serial port not open`)
    }
    // One pending-ack slot per receiver, and this sequence is several commands long.
    if (this.reconfiguring || this.pendingControlAck) {
      throw new Error(`cannot set the serial number on port ${port}: a command is already ` +
                      `in flight on this receiver; try again in a moment`)
    }

    const oldSerial = this.serial
    const label = `set receiver serial number to ${Store.serialText(newSerial)}`
    this.reconfiguring = true
    try {
      // Quiet the receiver while it is re-serialled, as every other control sequence does.
      await this.sendControlFrame(DET_OFF_CMD_CODE, CMD_OP_CODE,
        Buffer.from([CMD_PL]), Buffer.from([DET_OFF_ACK_PL]), 'detection forwarding disable')

      // Any acknowledgement payload is accepted: what one looks like is not documented.
      // An 0x83 invalid-command reply carries a different command code, so it does not
      // match this pending acknowledgement and arrives as a timeout -- which is why the
      // message below has to cover both "said nothing" and "said no". The reply itself is
      // in the log and in the developer-mode message panel either way.
      try {
        const ack = await this.sendControlFrame(SET_SERIAL_CMD_CODE, CMD_OP_CODE,
                                                buildSetSerialPayload(newSerial), null, label)
        console.log(`DigiBabel port ${port}: ${label} answered ` +
                    (ack.length > 0 ? `0x${ack.toString('hex').toUpperCase()}` : 'with an empty payload'))
      } catch (e) {
        throw new Error(`the receiver did not accept the set-serial-number command ` +
                        `(${e.message}); look for an invalid-command (0x83) reply in the ` +
                        `message log. Nothing was changed`)
      }

      // The receiver has the last word on what its serial number is: whatever it reports
      // now is what the store gets keyed on.
      // A read-back that fails leaves the write unconfirmed, which is handled below as
      // "not latched": the flag goes up and nothing is recorded. Confirming the serial is
      // the whole point of reading it back, so not getting an answer cannot be waved past.
      let reported = null
      try {
        reported = await this.readReportedSerial()
      } catch (e) {
        console.log(`DigiBabel port ${port}: could not read the serial number back after ` +
                    `${label}: ${e.message}`)
      }
      if (reported === newSerial) {
        this.adoptNewSerial(oldSerial, newSerial)
        return { serial: newSerial, latched: true }
      }

      // Still reporting its old serial. The write may be sitting in the receiver waiting
      // for the power cycle a DBU-1 needs for every other parameter too, or it may have
      // been ignored; there is no way to tell them apart from here, and both are handled
      // the same way -- ask for the power cycle and record nothing. If the write did take,
      // the receiver comes back afterwards reporting the new serial and is handled as a
      // receiver never seen before, which is correct.
      //
      // The flag is deliberately not persisted. Nothing is lost by that: a receiver still
      // reporting a serial that another attached receiver also reports is detected as a
      // clash again on the next startup, which raises the same flag for the same reason.
      console.log(`DigiBabel port ${port}: ${label} was acknowledged, but the receiver still ` +
                  `reports ${reported == null ? 'no serial number' : Store.serialText(reported)}`)
      this.powerCyclePending = true
      this.publishStatus()
      return { serial: reported, latched: false }
    } finally {
      // Put detections back on whether or not the serial number changed, then release the
      // receiver for other command sequences.
      try {
        if (this.dev && this.sp?.isOpen) {
          await this.sendControlFrame(DET_ON_CMD_CODE, CMD_OP_CODE,
            Buffer.from([CMD_PL]), Buffer.from([DET_ON_ACK_PL]), 'detection forwarding enable')
        }
      } catch (e) {
        console.log(`DigiBabel port ${port}: could not re-enable detection forwarding after ` +
                    `the serial number write: ${e.message}`)
      }
      this.reconfiguring = false
    }
  }

  // Move this receiver's identity, and what is stored about it, from one serial number to
  // another, after a set-serial-number write the receiver has confirmed.
  adoptNewSerial(oldSerial, newSerial) {
    const store = digibabelStore()
    const port = this.getPort()
    // The model does not change with the serial number: a re-serialled DBU-1 is still a
    // DBU-1, and is exactly the receiver whose model can no longer be read off its serial,
    // so the model is carried across rather than derived again (resolveModel would see a
    // serial that is not the factory one and lose it).
    const model = this.model
    console.log(`DigiBabel port ${port}: ${model} serial number changed from ` +
                `${oldSerial == null ? 'unknown' : Store.serialText(oldSerial)} to ` +
                `${Store.serialText(newSerial)}`)
    this.serial = newSerial
    this.conflictPort = null
    if (!store) {
      this.publishStatus()
      return
    }

    // Hand back the old serial and take the new one. Releasing first lets any receiver
    // that was clashing with the old serial learn that it no longer is, and record itself
    // again; this instance ignores that event, since it no longer holds that serial.
    for (const key of store.release(port)) this.matron.emit("digibabelClaims", parseInt(key, 16))
    const others = store.claim(newSerial, port)
    if (others.length > 0) {
      // Vanishingly unlikely -- randomSerial() avoids every serial the store knows and
      // every serial a port is reporting -- but treated as any other clash rather than
      // trusted, since a record that might describe either receiver is worse than none.
      this.conflictPort = others[0]
      console.log(`DigiBabel port ${port}: ${Store.serialText(newSerial)} is also reported ` +
                  `by port ${others.join(', ')}; nothing is stored for either receiver`)
      store.forget(newSerial)
      this.matron.emit("digibabelClaims", newSerial)
    } else {
      store.noteSeen(newSerial, { model, port })
      // The serial number write did not touch the RF parameters, so what this receiver is
      // believed to be running carries across unchanged, power-cycle flag included.
      store.noteWritten(newSerial, this.wantedSettings(), { latched: !this.powerCyclePending })
    }
    this.publishStatus()
  }

  // "Set serial number" from the dashboard: pick a serial number nothing else is using and
  // write it to this receiver. Only a receiver whose serial does not identify it should
  // ever be re-serialled, but that judgement is left to the person pressing the button --
  // the pop-up says in as many words what it would cost, and the panel colours say which
  // receivers need it.
  //
  // Failures are reported rather than thrown: the caller is a matron event with nowhere
  // to catch, and a receiver that refused the command is a result too.
  async setSerialFromDashboard() {
    const store = digibabelStore()
    if (!store) return this.reportResult("digibabelSerialResult", "the DigiBabel store is not available")
    let newSerial
    try {
      newSerial = store.randomSerial()
    } catch (e) {
      return this.reportResult("digibabelSerialResult",
                               `could not pick a new serial number: ${e.message}`)
    }
    try {
      const { serial, latched } = await this.setSerialNumber(newSerial)
      if (latched) {
        this.reportResult("digibabelSerialResult",
                          `serial number set to ${Store.serialText(newSerial)}`)
      } else {
        this.reportResult("digibabelSerialResult",
                          `${Store.serialText(newSerial)} was written, but the receiver still ` +
                          `reports ${serial == null ? 'no serial number' : Store.serialText(serial)}; ` +
                          `unplug it and plug it back in, then check again`)
      }
    } catch (e) {
      this.reportResult("digibabelSerialResult", e.message)
    }
  }

  // Send one hand-written command on behalf of the dashboard's "Send command" pop-up and
  // report what came back. Any acknowledgement payload is accepted, since finding out what
  // one looks like is the point. Failures are reported rather than thrown: the caller is a
  // matron event with nowhere to catch, and an unanswered command is a result too.
  async sendDeveloperCommand({ command, operation, payload }) {
    const commandCode = parseHexByte(command)
    const operationCode = parseHexByte(operation)
    const payloadBuffer = parseHexPayload(payload)
    const refuse = (why) => this.reportResult("digibabelCmdResult", `not sent: ${why}`)
    if (commandCode == null) return refuse(`"${command}" is not a one-byte hex command code`)
    if (operationCode == null) return refuse(`"${operation}" is not a one-byte hex operation code`)
    if (payloadBuffer == null) return refuse(`"${payload}" is not a whole number of hex bytes`)
    if (payloadBuffer.length > SEND_CMD_MAX_PAYLOAD)
      return refuse(`a ${payloadBuffer.length}-byte payload is longer than the ` +
                    `${SEND_CMD_MAX_PAYLOAD} bytes this allows`)

    const label = `developer command 0x${hex8(commandCode)}/0x${hex8(operationCode)}`
    try {
      const ack = await this.sendControlFrame(commandCode, operationCode,
                                              payloadBuffer, null, label)
      this.reportResult("digibabelCmdResult", ack.length > 0
        ? `${label}: answered 0x${ack.toString('hex').toUpperCase()}`
        : `${label}: answered with an empty payload`)
    } catch (e) {
      this.reportResult("digibabelCmdResult", `${label}: ${e.message}`)
    }
  }

  // Report the outcome of a developer-mode action back to the pop-up that asked for it,
  // and to the log, which is where it can still be found tomorrow.
  reportResult(event, text) {
    console.log(`DigiBabel port ${this.getPort()}: ${text}`)
    this.matron.emit(event, { port: this.getPort(), text })
  }

  // Bring this receiver's RF configuration into line with what its port is configured
  // for, writing the parameters only when there is reason to think they differ, and
  // recording the result.
  //
  // `fresh` marks the call made while the receiver is coming up, which is the only point
  // at which an unplug-and-replug can be credited as the power cycle a DBU-1 needs.
  //
  // Errors from setRfParameters() are left to propagate: both callers already report a
  // failed configure as a device error.
  async configureFromStore({ fresh = false } = {}) {
    const store = digibabelStore()
    const port = this.getPort()
    const wanted = this.wantedSettings()
    const describe = `${this.encoding} encoding with extended payload ` +
                     `${this.extendedPayload ? 'enabled' : 'disabled'}`

    // Firmware that does not answer the read-config command leaves us without a serial
    // number to key a record on, so nothing about this receiver can be remembered:
    // write the parameters every time, as this module did before the store existed.
    if (!store || this.serial == null) {
      await this.setRfParameters()
      const latched = this.rfParametersLatched()
      if (this.model === Store.MODEL_UNKNOWN && latched) this.model = Store.MODEL_DBU1A
      this.conflictPort = null
      this.powerCyclePending = !latched
      this.publishStatus()
      return
    }

    // A serial number reported by two attached receivers at once cannot identify either
    // of them, so the record is dropped and not written again until the clash is
    // resolved -- a record that might describe either receiver is worse than none,
    // because it would be trusted to skip a reconfigure. See digibabelstore.js.
    const others = store.claim(this.serial, port)
    const conflict = others.length > 0
    if (conflict) {
      this.conflictPort = others[0]
      console.log(`DigiBabel port ${port}: serial ${Store.serialText(this.serial)} is also ` +
                  `reported by port ${others.join(', ')}; these receivers cannot be told ` +
                  `apart, so nothing is stored for them until one is given a new serial ` +
                  `number (see setSerialNumber)`)
      store.forget(this.serial)
      // Let the other ports on this serial show the clash too.
      this.matron.emit("digibabelClaims", this.serial)
    }

    // A receiver that has just been plugged in has been through a power cycle, so
    // whatever was last written to it is now what it is running. Only a real hotplug
    // counts: sg-control restarting re-creates this object without the receiver ever
    // losing power, and crediting that would clear the flag while the receiver was still
    // running its old configuration.
    if (fresh && !conflict && store.isHotplug()) store.notePowerCycled(this.serial)

    const rec = conflict ? null : store.get(this.serial)
    this.model = this.resolveModel(rec)

    // Write only when there is reason to: a receiver that has never been seen, one whose
    // record was just dropped over a clash, or one running something other than what
    // this port asks for. Skipping the write otherwise is the point of the store -- it
    // avoids a needless RF module reset, and avoids asking for a power cycle that is not
    // needed.
    if (rec && !conflict && Store.sameConfig(rec.applied, wanted)) {
      console.log(`DigiBabel port ${port}: ${this.model} ${Store.serialText(this.serial)} ` +
                  `already runs ${describe}; leaving its RF parameters alone`)
      // Nothing is being written, so the RF module reset that would otherwise reveal the
      // firmware version never happens; recover it from the record, or probe for it.
      // Whether a probe is safe turns on the receiver's RF parameter registers holding
      // what this port wants: they hold `configured`, which a write that was
      // acknowledged but not latched leaves ahead of `applied`. noteMatches() below
      // erases that difference, so it has to be read first.
      await this.resolveFwVersion({ safeToProbe: !store.powerCyclePending(this.serial) })
      // After resolveFwVersion(), which may have settled the model.
      store.noteSeen(this.serial, { model: this.model, port })
      // Clear anything left outstanding: the receiver runs what the port asks for, even
      // if that is because a setting was changed and then changed back.
      store.noteMatches(this.serial, wanted)
      this.conflictPort = null
      this.powerCyclePending = false
      this.publishStatus()
      return
    }

    await this.setRfParameters()

    // For a receiver not already placed, how it answered the reset settles the model.
    const latched = this.rfParametersLatched()
    if (this.model === Store.MODEL_UNKNOWN) {
      this.model = latched ? Store.MODEL_DBU1A : Store.MODEL_DBU1
    }

    if (conflict) {
      // Deliberately not recorded, as above. The flag still goes up, since the
      // parameters were written and a DBU-1 will not use them until it is power cycled.
      this.powerCyclePending = !latched
    } else {
      store.noteSeen(this.serial, { model: this.model, port })
      store.noteWritten(this.serial, wanted, { latched })
      this.powerCyclePending = store.powerCyclePending(this.serial)
    }

    if (this.powerCyclePending) {
      console.log(`DigiBabel port ${port}: ${this.model} ${Store.serialText(this.serial)} has ` +
                  `been given ${describe}, but will not use it until it is unplugged and ` +
                  `plugged back in`)
    }
    this.publishStatus()
  }

  sendInitMessages() {
    // Run startup command sequence and transition device state to running only after all command responses succeed.
    if (!this.sp || !this.sp.isOpen) return
    
    // Send initialization messages in order:
    // 1) Disable detection forwarding
    // 2) Read the current config
    // 3) Set RF parameters (encoding + extended payload), then reset the RF module
    // 4) Disable LED blinking
    // 5) Re-enable detection forwarding
    setTimeout(async () => {
      if (!this.dev || !this.sp || !this.sp.isOpen) return
      try {
        // Disable detection forwarding first to avoid receiving detections while changing other settings.
        await this.sendControlFrame(DET_OFF_CMD_CODE, CMD_OP_CODE, Buffer.from([CMD_PL]), Buffer.from([DET_OFF_ACK_PL]), 'detection forwarding disable')
        // Request current DigiBabel config. Older firmware echoes the command back (1-byte payload)
        // instead of returning the 6-byte config; treat that as firmware v0 and continue.
        try {
          const cfgPayload = await this.sendControlFrame(DET_ON_CMD_CODE, READ_CFG_OP_CODE, Buffer.from([READ_CFG_PL]), null, 'read detection settings')
          if (cfgPayload.length === 6) {
            // The serial number is the only thing in this response that identifies the
            // receiver, and it is what the configuration store is keyed on.
            this.serial = this.logReadConfigPayload(cfgPayload)
            this.setFwVersion(FW_VERSION_READ_CFG,
                              `READ_CFG returned ${cfgPayload.length} bytes`)
          } else {
            console.log(`DigiBabel port ${this.getPort()}: READ_CFG returned ${cfgPayload.length} byte(s); treating as firmware v0`)
          }
        } catch (cfgErr) {
          console.log(`DigiBabel port ${this.getPort()}: READ_CFG failed (${cfgErr.message}); treating as firmware v0`)
        }
        // setFwVersion() has already announced anything it recognised. Firmware that
        // answered nothing still needs a device type label, so announce that too.
        if (this.fwVersion === FW_VERSION_NONE) this.announceFwVersion('READ_CFG not supported')
        // Bring the encoding and extended payload format into line with what this port
        // is configured for. Writing them resets the RF module, which is what makes them
        // take effect on a DBU-1a; a DBU-1 needs a power cycle, so it gets flagged.
        await this.configureFromStore({ fresh: true })
        // Disable LED blinking to maximize detection rate, as suggested by Lotek.
        await this.sendControlFrame(LED_OFF_CMD_CODE, CMD_OP_CODE, Buffer.from([CMD_PL]), Buffer.from([LED_OFF_ACK_PL]), 'LED disable')
        // Re-enable detection forwarding
        await this.sendControlFrame(DET_ON_CMD_CODE, CMD_OP_CODE, Buffer.from([CMD_PL]), Buffer.from([DET_ON_ACK_PL]), 'detection forwarding enable')
        
        if (!this.dev) return
        const port = this.getPort()
        this.initialized = true
        this.matron.emit("devState", port, "running")
      } catch (initErr) {
        if (!this.dev || this.dev.state?.startsWith("err")) return
        const msg = `DigiBabel init failed: ${initErr.message}`
        console.log(msg)
        this.matron.emit("devState", this.getPort(), "error", msg)
      }
    }, 100)
  }

  processBuffer() {
    // Incrementally parse framed protocol data from a rolling serial buffer.
    while (true) {
      // Look for start flag
      const startIdx = this.buffer.indexOf(START_FLAG)
      if (startIdx === -1) {
        // No start flag found, clear buffer (keep last byte in case it's a partial start)
        if (this.buffer.length > 1) {
          this.buffer = this.buffer.slice(-1)
        }
        break
      }
      
      // Discard any data before the start flag
      if (startIdx > 0) {
        this.buffer = this.buffer.slice(startIdx)
      }
      
      // Check if we have enough data for the header: start(1) + length(2) + codes(2)
      if (this.buffer.length < PAYLOAD_OFFSET) {
        break // Need more data
      }
      
      // Parse header. The length field is two bytes LSB first, the same as in a command.
      const length = this.buffer.readUInt16LE(1)
      const commandCode = this.buffer[COMMAND_CODE_OFFSET]
      const operationCode = this.buffer[OPERATION_CODE_OFFSET]
      
      // Calculate total frame length: start(1) + length(2) + codes(2) + payload + crc(2) + stop(1)
      const frameLength = length + FRAME_OVERHEAD
      
      if (this.buffer.length < frameLength) {
        break // Need more data
      }
      
      // Extract the complete frame
      const frame = this.buffer.slice(0, frameLength)

      // Parse frame before consuming it; on invalid frame, advance only one byte to resync.
      const ok = this.parseFrame(frame, length, commandCode, operationCode)
      this.buffer = this.buffer.slice(ok ? frameLength : 1)
    }
  }

  parseFrame(frame, length, commandCode, operationCode) {
    // Validate one complete frame and dispatch either ACK responses or tag detections.
    const port = this.getPort()

    // Validate stop flag
    if (frame[frame.length - 1] !== STOP_FLAG) {
      console.log(`Invalid stop flag in DigiBabel frame on port ${port}; attempting resync`)
      return false
    }
    
    // Log the frame before validating its CRC, so corrupted traffic shows up in the
    // developer panel too -- that is exactly what it is there to show.
    this.logFrame('received', frame)

    // Extract payload and CRC
    const payload = frame.slice(PAYLOAD_OFFSET, PAYLOAD_OFFSET + length)
    const crcBytes = frame.slice(PAYLOAD_OFFSET + length, PAYLOAD_OFFSET + length + 2)
    const crcReceived = (crcBytes[0] << 8) | crcBytes[1]
    
    // Compute the CRC from the command code to the end of the payload using init=0x0000:
    // everything between the length field and the CRC, the region buildFrame covers too.
    const core = frame.slice(COMMAND_CODE_OFFSET, PAYLOAD_OFFSET + length)
    const crcComputed = calcCrc16(core, 0, 0)
    
    if (crcReceived !== crcComputed) {
      // Whether the receiver's own CRC takes in the length field is not documented. If it
      // does, every frame mismatches and this is the value that would have matched, so
      // report it rather than leaving a mismatch ambiguous.
      const crcWithLength = calcCrc16(frame.slice(1, PAYLOAD_OFFSET + length), 0, 0)
      const altCrc = ` (including the length field it would be ` +
                     `0x${crcWithLength.toString(16).toUpperCase()})`
      if (commandCode === TAG_DETECTION_CMD) {
        // USB-level CRC failed, so this detection is ignored and never emitted as gotTag.
        console.log(`Discarded DigiBabel detection on port ${port} due to USB CRC mismatch: ` +
                    `received 0x${crcReceived.toString(16).toUpperCase()}, computed 0x${crcComputed.toString(16).toUpperCase()}${altCrc}, core=${core.toString('hex').toUpperCase()}`)
      } else {
        console.log(`CRC mismatch in DigiBabel frame on port ${port}: ` +
                    `received 0x${crcReceived.toString(16).toUpperCase()}, computed 0x${crcComputed.toString(16).toUpperCase()}${altCrc}, core=${core.toString('hex').toUpperCase()}`)
      }
      return false
    }

    // Resolve any in-flight control-command acknowledgement before generic handling.
    if (this.handleControlAck(commandCode, operationCode, payload)) {
      return true
    }
    
    // Process based on command code
    if (commandCode === TAG_DETECTION_CMD) {
      this.handleTagDetection(payload)
    } else {
      // Other command responses (could be init responses, status, etc.)
      console.log(`DigiBabel response on port ${port}: ` +
                  `cmd=0x${commandCode.toString(16).toUpperCase().padStart(2, '0')}, ` +
                  `op=0x${operationCode.toString(16).toUpperCase().padStart(2, '0')}, ` +
                  `payload=${payload.toString('hex').toUpperCase()}`)
    }

    return true
  }

  handleTagDetection(payload) {
    // Decode a tag-detection payload, validate/correct ID bits, and emit the normalized gotTag record.
    if (!this.dev) return
    const port = this.getPort()

    // Old payload is 5 bytes; new payload is 6 bytes.
    if (payload.length < 5) {
      console.log(`Invalid tag detection payload length on port ${port}: ${payload.length}`)
      return
    }
    
    // Extract original Tag ID bytes (bytes 0-3).
    const tagOnlyOriginal = Buffer.from(payload.slice(0, 4))
    let tagOnlyForRecord = tagOnlyOriginal

    // New schema includes an embedded CRC byte at payload[4] and moves RSSI to payload[5].
    // Old schema has RSSI at payload[4] and provides no embedded CRC.
    let valid = 0
    let rssiRaw
    if (payload.length >= 6) {
      const embeddedCrcReceived = payload[4] & 0xFF

      // Apply Hamming(7,4) correction to each Tag ID byte before CRC validation.
      const tagOnlyCorrected = Buffer.from(tagOnlyOriginal)
      const hammingCorrections = []
      for (let i = 0; i < 4; i++) {
        const originalByte = tagOnlyOriginal[i]
        const { correctedCodeword, corrected } = hamming74ErrorCorrection(originalByte)
        tagOnlyCorrected[i] = correctedCodeword
        if (corrected) {
          hammingCorrections.push(`byte[${i}] 0x${originalByte.toString(16).toUpperCase().padStart(2, '0')}->0x${correctedCodeword.toString(16).toUpperCase().padStart(2, '0')}`)
        }
      }
      if (hammingCorrections.length > 0) {
        console.log(`DigiBabel Hamming correction on port ${port}: ${hammingCorrections.join(', ')}`)
      }

      // The embedded CRC is a CRC-8 over the corrected TagID bytes.
      const embeddedCrcComputed8 = calcCrc8(tagOnlyCorrected, 0, 0x00)
      valid = (embeddedCrcReceived === embeddedCrcComputed8) ? 1 : 0

      // If corrected Tag ID fails CRC, keep the originally received Tag ID in output.
      if (valid === 1) {
        tagOnlyForRecord = tagOnlyCorrected
      } else {
        tagOnlyForRecord = tagOnlyOriginal
      }

      rssiRaw = payload[5]
    } else {
      // Old schema: no embedded CRC byte.
      valid = -1
      tagOnlyForRecord = tagOnlyOriginal
      rssiRaw = payload[4]
    }

    // Lotek indicates that RSSI saturation occurs around -41 dB (82 raw), and that it's
    // possible for very weak signals < -127.5 dB (255 raw) to overflow the byte, resulting
    // in misleading RSSI readings in the 0 to -41 dB (0-80 raw) range. So here we reassign any
    // raw RSSI value below 80 to 255.
    if (rssiRaw < 80) {
      rssiRaw = 255
    }

    const tagId = tagOnlyForRecord.toString('hex').toUpperCase();
    
    let rssiDb
    rssiDb = -rssiRaw / 2 // Formula provided by Lotek
    
    // Get current timestamp in seconds
    const nowSecs = Date.now() / 1000
    
    // Build the record in the expected format: T<port>,<timestamp>,<tagid>,<rssi>,<valid>[,<extraPayloadHex>]
    // For payloads with at least 6 bytes, add an extra column for bytes after index 5.
    // Exactly 6-byte payloads still include the empty trailing column.
    const extraPayloadHex = payload.length >= 6 ? payload.slice(6).toString('hex').toUpperCase() : null
    const lifetagRecord = `T${port},${nowSecs},${tagId},${rssiDb.toFixed(1)},${valid}` +
                (extraPayloadHex !== null ? `,${extraPayloadHex}` : '')
    
    // Emit the gotTag event
    this.matron.emit("gotTag", lifetagRecord)
    
    // Write to the LifeTag output stream (CTT format)
    if (typeof LifetagOut !== 'undefined') {
      LifetagOut.write(lifetagRecord + "\n")
    }
    
    console.log(`DigiBabel tag: ${lifetagRecord}`)
  }
}

module.exports = DigiBabel
// The dashboard publishes this above each message panel; see MSG_LOG_COLS.
module.exports.MSG_LOG_HEADER = MSG_LOG_HEADER
