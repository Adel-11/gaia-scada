(() => {
  'use strict';

  const utf8 = new TextEncoder();
  const text = new TextDecoder('utf-8', {fatal:true});
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const limit = 2 * 1024 * 1024;
  const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const escapeXml = value => String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'})[character]);
  const fail = () => new Error('Classeur Excel invalide ou non pris en charge.');

  function crc(bytes) {
    let checksum = -1;
    for (const byte of bytes) {
      checksum ^= byte;
      for (let bit = 0; bit < 8; bit++) checksum = (checksum >>> 1) ^ (checksum & 1 ? 0xedb88320 : 0);
    }
    return ~checksum >>> 0;
  }

  function pack(files) {
    const chunks = [], directory = [];
    let offset = 0, directorySize = 0;
    for (const [path, content] of Object.entries(files)) {
      const name = utf8.encode(path), data = utf8.encode(content), checksum = crc(data);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint32(14, checksum, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true);
      const central = new DataView(new ArrayBuffer(46));
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      central.setUint16(6, 20, true);
      central.setUint32(16, checksum, true);
      central.setUint32(20, data.length, true);
      central.setUint32(24, data.length, true);
      central.setUint16(28, name.length, true);
      central.setUint32(42, offset, true);
      chunks.push(local.buffer, name, data);
      directory.push(central.buffer, name);
      offset += 30 + name.length + data.length;
      directorySize += 46 + name.length;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, directory.length / 2, true);
    end.setUint16(10, directory.length / 2, true);
    end.setUint32(12, directorySize, true);
    end.setUint32(16, offset, true);
    return new Blob([...chunks, ...directory, end.buffer], {type:mime});
  }

  function column(index) {
    let label = '';
    for (let number = index + 1; number; number = Math.floor((number-1) / 26)) {
      label = String.fromCharCode(65 + (number-1) % 26) + label;
    }
    return label;
  }

  function makeSheet(header, rows) {
    const body = [header, ...rows].map((row, index) => {
      const rowId = index + 1;
      const cells = row.map((value, col) => '<c r="' + column(col) + rowId + '" t="inlineStr"><is><t xml:space="preserve">'
        + escapeXml(value) + '</t></is></c>').join('');
      return '<row r="' + rowId + '">' + cells + '</row>';
    }).join('');
    return pack({
      '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="' + 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
      '_rels/.rels': '<Relationships xmlns="' + rels + '"><Relationship Id="main" Type="' + rel + '/officeDocument" Target="xl/workbook.xml"/></Relationships>',
      'xl/workbook.xml': '<workbook xmlns="' + ns + '" xmlns:r="' + rel + '"><sheets><sheet name="Gaia" sheetId="1" r:id="sheet"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships xmlns="' + rels + '"><Relationship Id="sheet" Type="' + rel + '/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/worksheets/sheet1.xml': '<worksheet xmlns="' + ns + '"><sheetData>' + body + '</sheetData></worksheet>',
    });
  }

  function archive(buffer) {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    let end = bytes.length - 22;
    while (end >= Math.max(0, bytes.length - 65557) && view.getUint32(end, true) !== 0x06054b50) end--;
    if (end < Math.max(0, bytes.length - 65557) || view.getUint16(end+4,true) || view.getUint16(end+6,true)) throw fail();
    const count = view.getUint16(end + 10, true);
    let entry = view.getUint32(end + 16, true);
    if (count > 160 || entry > end) throw fail();
    const files = new Map();
    for (let index = 0; index < count; index++) {
      if (entry + 46 > end || view.getUint32(entry,true) !== 0x02014b50) throw fail();
      const nameSize = view.getUint16(entry + 28,true);
      const last = entry + 46 + nameSize;
      if (last > end) throw fail();
      const name = text.decode(bytes.subarray(entry+46,last));
      if (files.has(name)) throw fail();
      files.set(name, {
        flags:view.getUint16(entry+8,true), format:view.getUint16(entry+10,true), crc:view.getUint32(entry+16,true),
        compressed:view.getUint32(entry+20,true), size:view.getUint32(entry+24,true), offset:view.getUint32(entry+42,true),
      });
      entry = last + view.getUint16(entry+30,true) + view.getUint16(entry+32,true);
    }
    return async name => {
      const file = files.get(name);
      if (!file) return null;
      const {offset, compressed, size, format, flags} = file;
      if (flags & 1 || size > limit || offset + 30 > end || view.getUint32(offset,true) !== 0x04034b50) throw fail();
      const start = offset + 30 + view.getUint16(offset+26,true) + view.getUint16(offset+28,true);
      if (start + compressed > end) throw fail();
      const data = bytes.subarray(start,start+compressed);
      if (format === 0) {
        if (data.length !== size || crc(data) !== file.crc) throw fail();
        return text.decode(data);
      }
      if (format !== 8) throw fail();
      const output = new Uint8Array(size);
      const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      let written = 0;
      try {
        while (true) {
          const {value, done} = await reader.read();
          if (done) break;
          if (written + value.length > size) throw fail();
          output.set(value, written);
          written += value.length;
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (written !== size || crc(output) !== file.crc) throw fail();
      return text.decode(output);
    };
  }

  function xml(source) {
    if (!source || /<!DOCTYPE|<!ENTITY/i.test(source)) throw fail();
    const parsed = new DOMParser().parseFromString(source,'application/xml');
    if (parsed.querySelector('parsererror')) throw fail();
    return parsed;
  }

  function values(document, tag) {
    return [...document.getElementsByTagNameNS(ns,tag)];
  }

  async function readSheet(file, expected) {
    if (file.size > limit) throw new Error('La taille du classeur dépasse 2 Mo.');
    const read = archive(await file.arrayBuffer());
    const sheet = values(xml(await read('xl/workbook.xml')), 'sheet')[0];
    const id = sheet?.getAttributeNS(rel,'id');
    const links = xml(await read('xl/_rels/workbook.xml.rels'));
    const reference = [...links.getElementsByTagNameNS(rels,'Relationship')]
      .find(link => link.getAttribute('Id') === id && link.getAttribute('Type') === rel+'/worksheet');
    const target = reference?.getAttribute('Target') || '';
    const path = target.startsWith('/') ? target.slice(1) : 'xl/' + target;
    if (!/^xl\/worksheets\/[A-Za-z0-9_.-]+\.xml$/.test(path) || reference.getAttribute('TargetMode') === 'External') throw fail();
    const stringFile = await read('xl/sharedStrings.xml');
    const strings = stringFile ? values(xml(stringFile),'si').map(node => values(node,'t').map(part => part.textContent).join('')) : [];
    const rows = values(xml(await read(path)), 'row');
    if (!rows.length || rows.length > 8193) throw fail();
    const result = [];
    for (const row of rows) {
      const output = Array(expected.length).fill('');
      for (const cell of values(row,'c')) {
        if (values(cell,'f').length) throw new Error('Les formules ne sont pas acceptées dans les tables Gaia.');
        const reference = /^([A-Z]{1,3})[1-9]\d*$/.exec(cell.getAttribute('r') || '');
        if (!reference) throw fail();
        const index = [...reference[1]].reduce((value,character) => value*26+character.charCodeAt(0)-64,0)-1;
        const type = cell.getAttribute('t');
        const raw = values(cell,'v')[0]?.textContent || '';
        const content = type === 'inlineStr' ? values(cell,'t').map(node => node.textContent).join('')
          : type === 's' ? strings[Number(raw)] : raw;
        if (content === undefined || (index >= expected.length && content)) throw fail();
        if (index < expected.length) output[index] = content;
      }
      if (output.some(Boolean)) result.push(output);
    }
    const header = result.shift();
    if (!header || expected.some((key,index) => header[index].trim().toLowerCase() !== key)) {
      throw new Error('Les colonnes attendues sont ' + expected.join(', ') + '.');
    }
    return result;
  }

  window.gaiaWorkbook = { makeSheet, readSheet };
})();
