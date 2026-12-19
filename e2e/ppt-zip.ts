import { inflateRawSync } from 'node:zlib';

/** Entries of an OOXML zip, inflated, so PPT tests check what PowerPoint will actually read. */
export function unzipEntries(bytes: Buffer): Map<string, Buffer> {
  const directoryEnd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (directoryEnd < 0) throw new Error('Missing ZIP directory');
  const count = bytes.readUInt16LE(directoryEnd + 10);
  let position = bytes.readUInt32LE(directoryEnd + 16);
  const entries = new Map<string, Buffer>();
  for (let i = 0; i < count; i += 1) {
    if (bytes.readUInt32LE(position) !== 0x02014b50) throw new Error('Invalid ZIP directory entry');
    const method = bytes.readUInt16LE(position + 10);
    const compressed = bytes.readUInt32LE(position + 20);
    const nameLength = bytes.readUInt16LE(position + 28);
    const extraLength = bytes.readUInt16LE(position + 30);
    const commentLength = bytes.readUInt16LE(position + 32);
    const local = bytes.readUInt32LE(position + 42);
    const name = bytes.toString('utf8', position + 46, position + 46 + nameLength);
    const localNameLength = bytes.readUInt16LE(local + 26);
    const localExtraLength = bytes.readUInt16LE(local + 28);
    const payload = bytes.subarray(
      local + 30 + localNameLength + localExtraLength,
      local + 30 + localNameLength + localExtraLength + compressed,
    );
    if (method === 0) entries.set(name, payload);
    else if (method === 8) entries.set(name, inflateRawSync(payload));
    else throw new Error(`Unexpected ZIP compression method ${method}`);
    position += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
