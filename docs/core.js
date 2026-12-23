/* ==========================================================================
 * PanoCore —— 纯前端 EXIF / GPano XMP / JPEG 写入内核
 * 无任何依赖，可直接在浏览器与 Node.js（用于测试）中运行。
 *
 * 功能：
 *   - 从 JPEG / WebP / PNG 文件头读取尺寸与原始 EXIF / XMP 字段
 *   - 生成标准 EXIF（含 GPS，WGS-84）TIFF 数据
 *   - 生成 Google GPano 全景 XMP（360° 等距柱状）
 *   - 对 JPEG 做无损段注入；校验输出（回读比对）
 * ========================================================================== */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.PanoCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var TE = new TextEncoder();
  var TD = new TextDecoder('utf-8');

  var SOFTWARE = 'PanoGeoTagger 1.0 (web)';
  var DEFAULT_OFFSET = '+08:00';
  var EXIF_HDR = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];                 // "Exif\0\0"
  var XMP_HDR = 'http://ns.adobe.com/xap/1.0/\x00';
  var XMP_EXT_HDR = 'http://ns.adobe.com/xmp/extension/\x00';

  /* ------------------------------ 基础工具 ------------------------------ */
  function concatBytes(parts) {
    var total = 0, i;
    for (i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total), pos = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], pos); pos += parts[i].length; }
    return out;
  }
  function startsWithBytes(bytes, arr, off) {
    off = off || 0;
    if (bytes.length < off + arr.length) return false;
    for (var i = 0; i < arr.length; i++) if (bytes[off + i] !== arr[i]) return false;
    return true;
  }
  function startsWithStr(bytes, str, off) {
    off = off || 0;
    var enc = TE.encode(str);
    return startsWithBytes(bytes, enc, off);
  }
  function ascii(bytes, start, len) {
    var s = '';
    for (var i = 0; i < len && start + i < bytes.length; i++) s += String.fromCharCode(bytes[start + i]);
    return s;
  }
  function hex4(n) { return ('0000' + n.toString(16).toUpperCase()).slice(-4); }

  /* ------------------------------ TIFF / EXIF 写入 ------------------------------ */
  var TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

  function packVal(typ, val) {
    if (typ === 2) { // ASCII
      var b = typeof val === 'string' ? TE.encode(val) : val;
      if (b.length === 0 || b[b.length - 1] !== 0) {
        var c = new Uint8Array(b.length + 1); c.set(b); b = c;
      }
      return { raw: b, count: b.length };
    }
    if (typ === 1 || typ === 7) {
      var u = val instanceof Uint8Array ? val : Uint8Array.from(typeof val === 'number' ? [val] : val);
      return { raw: u, count: u.length };
    }
    var arr = typeof val === 'number' ? [val] : val;
    if (typ === 3) {
      var b3 = new Uint8Array(arr.length * 2), dv3 = new DataView(b3.buffer);
      for (var i = 0; i < arr.length; i++) dv3.setUint16(i * 2, arr[i] & 0xFFFF, true);
      return { raw: b3, count: arr.length };
    }
    if (typ === 4) {
      var b4 = new Uint8Array(arr.length * 4), dv4 = new DataView(b4.buffer);
      for (var j = 0; j < arr.length; j++) dv4.setUint32(j * 4, arr[j] >>> 0, true);
      return { raw: b4, count: arr.length };
    }
    if (typ === 5 || typ === 10) {
      var pairs = (typeof arr[0] === 'number') ? [arr] : arr;   // 允许直接传 [num, den]
      var b5 = new Uint8Array(pairs.length * 8), dv5 = new DataView(b5.buffer);
      for (var k = 0; k < pairs.length; k++) {
        dv5.setUint32(k * 8, pairs[k][0] >>> 0, true);
        dv5.setUint32(k * 8 + 4, pairs[k][1] >>> 0, true);
      }
      return { raw: b5, count: pairs.length };
    }
    throw new Error('unsupported exif type ' + typ);
  }

  function layoutIfd(entries, base) {
    entries = entries.slice().sort(function (a, b) { return a[0] - b[0]; });
    var off = base + 2 + 12 * entries.length + 4;
    var items = entries.map(function (e) {
      var pv = packVal(e[1], e[2]);
      if (pv.raw.length <= 4) return { tag: e[0], typ: e[1], count: pv.count, raw: pv.raw, off: null };
      var cur = off;
      off += pv.raw.length + (pv.raw.length & 1);
      return { tag: e[0], typ: e[1], count: pv.count, raw: pv.raw, off: cur };
    });
    return { items: items, size: off - base };
  }

  function serializeIfd(items) {
    var dataLen = 0;
    items.forEach(function (it) { if (it.off !== null) dataLen += it.raw.length + (it.raw.length & 1); });
    var size = 2 + 12 * items.length + 4 + dataLen;
    var buf = new Uint8Array(size), dv = new DataView(buf.buffer);
    dv.setUint16(0, items.length, true);
    var pos = 2 + 12 * items.length + 4;
    for (var i = 0; i < items.length; i++) {
      var it = items[i], p = 2 + i * 12;
      dv.setUint16(p, it.tag, true);
      dv.setUint16(p + 2, it.typ, true);
      dv.setUint32(p + 4, it.count, true);
      if (it.off === null) {
        buf.set(it.raw, p + 8);
      } else {
        dv.setUint32(p + 8, it.off, true);
        buf.set(it.raw, pos);
        pos += it.raw.length + (it.raw.length & 1);
      }
    }
    return buf;
  }

  function buildTiff(ifd0, exif, gps) {
    var base = 8;
    var placeholder = ifd0.slice();
    if (exif) placeholder.push([0x8769, 4, 0]);
    if (gps) placeholder.push([0x8825, 4, 0]);
    var l0 = layoutIfd(placeholder, base);
    var off = base + l0.size;
    var exifOff = null, gpsOff = null, lE = null, lG = null;
    if (exif) { exifOff = off; lE = layoutIfd(exif, exifOff); off += lE.size; }
    if (gps) { gpsOff = off; lG = layoutIfd(gps, gpsOff); off += lG.size; }
    var real0 = ifd0.slice();
    if (exif) real0.push([0x8769, 4, exifOff]);
    if (gps) real0.push([0x8825, 4, gpsOff]);
    var lR = layoutIfd(real0, base);
    var header = new Uint8Array(8), dv = new DataView(header.buffer);
    header[0] = 0x49; header[1] = 0x49; dv.setUint16(2, 42, true); dv.setUint32(4, 8, true);
    var parts = [header, serializeIfd(lR.items)];
    if (exif) parts.push(serializeIfd(lE.items));
    if (gps) parts.push(serializeIfd(lG.items));
    return concatBytes(parts);
  }

  function dmsRational(value) {
    // 精度 0.0001 角秒（约 3 毫米），纯整数运算避免浮点误差
    var units = Math.round(Math.abs(value) * 3600 * 10000);
    var d = Math.floor(units / 36000000); units -= d * 36000000;
    var m = Math.floor(units / 600000); units -= m * 600000;
    var s = units;
    return [[d, 1], [m, 1], [s, 10000]];
  }

  function parseOffsetMinutes(offset) {
    var m = /^\s*([+-])(\d{2}):?(\d{2})/.exec(offset || '');
    if (!m) return 480;
    var sign = m[1] === '+' ? 1 : -1;
    return sign * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10));
  }

  function parseExifDate(dt) {
    var m = /^\s*(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(dt || '');
    if (!m) return null;
    return { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6] };
  }

  function gpsUtc(dt, offset) {
    var p = parseExifDate(dt);
    if (!p) return null;
    var ms = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - parseOffsetMinutes(offset) * 60000;
    var d = new Date(ms);
    return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /**
   * 生成 EXIF TIFF
   * meta: {w,h,make,model,dt,offset,subsec,colorSpace}
   * kind: '360' | 'normal'
   * point: {lat,lng,alt?,heading?} | null
   */
  function buildExif(meta, kind, point) {
    var w = meta.w, h = meta.h;
    var dt = (meta.dt || '').trim();
    var offset = (meta.offset || DEFAULT_OFFSET).trim();
    var ifd0 = [[0x0100, 4, w], [0x0101, 4, h]];
    if (kind === '360') ifd0.push([0x010E, 2, '360 equirectangular panorama']);
    if (meta.make) ifd0.push([0x010F, 2, String(meta.make)]);
    if (meta.model) ifd0.push([0x0110, 2, String(meta.model)]);
    ifd0.push([0x0112, 3, 1]);
    ifd0.push([0x011A, 5, [72, 1]]);
    ifd0.push([0x011B, 5, [72, 1]]);
    ifd0.push([0x0128, 3, 2]);
    ifd0.push([0x0131, 2, SOFTWARE]);
    if (dt) ifd0.push([0x0132, 2, dt]);

    var exif = [[0x9000, 7, Uint8Array.from([0x30, 0x32, 0x33, 0x32])]]; // "0232"
    if (dt) {
      exif.push([0x9003, 2, dt]);
      exif.push([0x9004, 2, dt]);
      exif.push([0x9010, 2, offset]);
      exif.push([0x9011, 2, offset]);
      exif.push([0x9012, 2, offset]);
    }
    if (kind === '360') {
      exif.push([0x9286, 7, concatBytes([TE.encode('ASCII\x00\x00\x00'), TE.encode('360 equirectangular panorama (GPano)')])]);
    }
    if (meta.subsec) {
      exif.push([0x9290, 2, String(meta.subsec)]);
      exif.push([0x9291, 2, String(meta.subsec)]);
      exif.push([0x9292, 2, String(meta.subsec)]);
    }
    exif.push([0xA000, 7, Uint8Array.from([0x30, 0x31, 0x30, 0x30])]); // "0100"
    exif.push([0xA001, 3, meta.colorSpace || 1]);
    exif.push([0xA002, 4, w]);
    exif.push([0xA003, 4, h]);

    var gps = [];
    if (point && isFinite(point.lat) && isFinite(point.lng)) {
      var lat = +point.lat, lng = +point.lng;
      gps.push([0x0000, 1, [2, 3, 0, 0]]);
      gps.push([0x0001, 2, lat >= 0 ? 'N' : 'S']);
      gps.push([0x0002, 5, dmsRational(lat)]);
      gps.push([0x0003, 2, lng >= 0 ? 'E' : 'W']);
      gps.push([0x0004, 5, dmsRational(lng)]);
      if (point.alt !== undefined && point.alt !== null && point.alt !== '' && isFinite(+point.alt)) {
        var alt = +point.alt;
        gps.push([0x0005, 1, alt >= 0 ? 0 : 1]);
        gps.push([0x0006, 5, [Math.round(Math.abs(alt) * 100), 100]]);
      }
      var utc = dt ? gpsUtc(dt, offset) : null;
      if (utc) {
        gps.push([0x0007, 5, [[utc.h, 1], [utc.mi, 1], [utc.s * 100, 100]]]);
        gps.push([0x001D, 2, utc.y + ':' + pad2(utc.mo) + ':' + pad2(utc.d)]);
      }
      gps.push([0x0012, 2, 'WGS-84']);
      gps.push([0x001B, 7, concatBytes([TE.encode('ASCII\x00\x00\x00'), TE.encode('MANUAL')])]);
    }
    return buildTiff(ifd0, exif, gps.length ? gps : null);
  }

  /* ------------------------------ GPano XMP ------------------------------ */
  function buildXmp360(w, h, heading) {
    var headingLine = '';
    if (heading !== undefined && heading !== null && heading !== '' && isFinite(+heading)) {
      headingLine = '      GPano:PoseHeadingDegrees="' + ((+heading % 360 + 360) % 360).toFixed(1) + '"\n';
    }
    var xml =
      '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 5.1.0-jc003">\n' +
      '  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n' +
      '    <rdf:Description rdf:about=""\n' +
      '        xmlns:GPano="http://ns.google.com/photos/1.0/panorama/"\n' +
      '        xmlns:GCamera="http://ns.google.com/photos/1.0/camera/"\n' +
      '      GPano:UsePanoramaViewer="True"\n' +
      '      GPano:IsPhotosphere="True"\n' +
      '      GPano:ProjectionType="equirectangular"\n' +
      '      GPano:CroppedAreaImageHeightPixels="' + h + '"\n' +
      '      GPano:CroppedAreaImageWidthPixels="' + w + '"\n' +
      '      GPano:FullPanoHeightPixels="' + h + '"\n' +
      '      GPano:FullPanoWidthPixels="' + w + '"\n' +
      '      GPano:CroppedAreaTopPixels="0"\n' +
      '      GPano:CroppedAreaLeftPixels="0"\n' +
      headingLine +
      '      GPano:LargestValidInteriorRectLeft="0"\n' +
      '      GPano:LargestValidInteriorRectTop="0"\n' +
      '      GPano:LargestValidInteriorRectWidth="' + w + '"\n' +
      '      GPano:LargestValidInteriorRectHeight="' + h + '">\n' +
      '      <GCamera:SpecialTypeID>\n' +
      '        <rdf:Bag>\n' +
      '          <rdf:li>com.google.android.apps.camera.gallery.specialtype.SpecialType-PHOTOSPHERE</rdf:li>\n' +
      '        </rdf:Bag>\n' +
      '      </GCamera:SpecialTypeID>\n' +
      '    </rdf:Description>\n' +
      '  </rdf:RDF>\n' +
      '</x:xmpmeta>\n';
    return TE.encode(xml);
  }

  function xmpSetHeading(xmpBytes, heading) {
    var s = TD.decode(xmpBytes);
    var val = ((+heading % 360 + 360) % 360).toFixed(1);
    if (/GPano:PoseHeadingDegrees="[^"]*"/.test(s)) {
      s = s.replace(/GPano:PoseHeadingDegrees="[^"]*"/, 'GPano:PoseHeadingDegrees="' + val + '"');
    } else {
      var line = '      GPano:PoseHeadingDegrees="' + val + '"\n';
      var anchor = '      <GCamera:SpecialTypeID>';
      if (s.indexOf(anchor) >= 0) s = s.replace(anchor, line + anchor);
      else s = s.replace('    </rdf:Description>', line + '    </rdf:Description>');
    }
    return TE.encode(s);
  }

  /* ------------------------------ JPEG 段读写 ------------------------------ */
  function parseJpeg(bytes) {
    if (bytes[0] !== 0xFF || bytes[1] !== 0xD8) throw new Error('不是 JPEG 文件');
    var i = 2, segs = [], n = bytes.length;
    while (i < n) {
      if (bytes[i] !== 0xFF) throw new Error('JPEG 标记损坏 @' + i);
      var m = bytes[i + 1];
      if (m === 0xFF) { i++; continue; }
      if (m === 0xD9) throw new Error('JPEG 在扫描数据前结束');
      if (m === 0xDA) return { segs: segs, tailStart: i };
      var len = (bytes[i + 2] << 8) | bytes[i + 3];
      if (len < 8 && (m === 0x01)) { i += 2; continue; }
      segs.push({ m: m, start: i, end: i + 2 + len });
      i += 2 + len;
    }
    throw new Error('JPEG 找不到扫描段');
  }

  function mkSeg(marker, payload) {
    var len = payload.length + 2;
    if (len > 0xFFFF) throw new Error('JPEG 段过大');
    var out = new Uint8Array(len + 2);
    out[0] = 0xFF; out[1] = marker; out[2] = (len >> 8) & 0xFF; out[3] = len & 0xFF;
    out.set(payload, 4);
    return out;
  }

  /**
   * 替换 / 注入 APP1 Exif（以及可选 APP1 XMP），其余段与扫描数据原样保留。
   */
  function injectJpeg(bytes, tiff, xmp, replaceXmp) {
    var parsed = parseJpeg(bytes);
    var kept = [];
    for (var i = 0; i < parsed.segs.length; i++) {
      var s = parsed.segs[i], payloadOff = s.start + 4;
      if (s.m === 0xE1 && startsWithBytes(bytes, EXIF_HDR, payloadOff)) continue;
      if (replaceXmp && s.m === 0xE1 && (startsWithStr(bytes, XMP_HDR, payloadOff) || startsWithStr(bytes, XMP_EXT_HDR, payloadOff))) continue;
      kept.push(s);
    }
    var news = [mkSeg(0xE1, concatBytes([Uint8Array.from(EXIF_HDR), tiff]))];
    if (xmp && xmp.length) news.push(mkSeg(0xE1, concatBytes([TE.encode(XMP_HDR), xmp])));
    var idx = 0;
    while (idx < kept.length && kept[idx].m === 0xE0) idx++;
    var parts = [Uint8Array.from([0xFF, 0xD8])];
    for (var a = 0; a < idx; a++) parts.push(bytes.subarray(kept[a].start, kept[a].end));
    for (var b = 0; b < news.length; b++) parts.push(news[b]);
    for (var c = idx; c < kept.length; c++) parts.push(bytes.subarray(kept[c].start, kept[c].end));
    parts.push(bytes.subarray(parsed.tailStart));
    return concatBytes(parts);
  }

  /* ------------------------------ TIFF 读取（回读 / 源信息） ------------------------------ */
  function readTiff(bytes, start, length) {
    // 返回 {0: {tag: val}, 0x8769: {...}, 0x8825: {...}}；val: ASCII->string, SHORT/LONG/RATIONAL->array
    var res = { 0: {}, 0x8769: {}, 0x8825: {} };
    if (bytes.length < start + 8) return res;
    var le = bytes[start] === 0x49 && bytes[start + 1] === 0x49;
    var be = bytes[start] === 0x4D && bytes[start + 1] === 0x4D;
    if (!le && !be) return res;
    var dv = new DataView(bytes.buffer, bytes.byteOffset + start, Math.min(length || (bytes.length - start), bytes.length - start));
    function u16(o) { return dv.getUint16(o, le); }
    function u32(o) { return dv.getUint32(o, le); }
    function readIfd(off, target) {
      if (off + 2 > dv.byteLength) return;
      var n = u16(off);
      if (n > 512) return;
      for (var i = 0; i < n; i++) {
        var p = off + 2 + i * 12;
        if (p + 12 > dv.byteLength) break;
        var tag = u16(p), typ = u16(p + 2), cnt = u32(p + 4);
        var size = (TYPE_SIZE[typ] || 1) * cnt;
        var voff = size <= 4 ? p + 8 : u32(p + 8);
        if (voff + size > dv.byteLength) continue;
        var val;
        if (typ === 2) {
          var s = '';
          for (var k = 0; k < cnt; k++) { var ch = bytes[start + voff + k]; if (ch === 0) break; s += String.fromCharCode(ch); }
          val = /[^\x20-\x7E]/.test(s) ? null : s;
          if (val === null) continue;
        } else if (typ === 1 || typ === 7) {
          var arr1 = []; for (var k1 = 0; k1 < cnt; k1++) arr1.push(bytes[start + voff + k1]); val = arr1;
        } else if (typ === 3) {
          var arr3 = []; for (var k3 = 0; k3 < cnt; k3++) arr3.push(dv.getUint16(voff + k3 * 2, le)); val = arr3;
        } else if (typ === 4) {
          var arr4 = []; for (var k4 = 0; k4 < cnt; k4++) arr4.push(dv.getUint32(voff + k4 * 4, le)); val = arr4;
        } else if (typ === 5) {
          var arr5 = []; for (var k5 = 0; k5 < cnt; k5++) arr5.push([dv.getUint32(voff + k5 * 8, le), dv.getUint32(voff + k5 * 8 + 4, le)]); val = arr5;
        } else {
          val = null;
        }
        if (val !== null) target[tag] = val;
      }
    }
    readIfd(u32(4), res[0]);
    if (res[0][0x8769] && res[0][0x8769][0]) readIfd(res[0][0x8769][0], res[0x8769]);
    if (res[0][0x8825] && res[0][0x8825][0]) readIfd(res[0][0x8825][0], res[0x8825]);
    return res;
  }

  function asciiRef(v, dflt) {
    if (v === undefined || v === null) return dflt;
    if (typeof v === 'string') return v.charAt(0) || dflt;
    return String.fromCharCode(v[0]);
  }

  function rationalToDeg(rational, ref) {
    if (!rational || rational.length < 3) return null;
    var d = rational[0][0] / rational[0][1], m = rational[1][0] / rational[1][1], s = rational[2][0] / rational[2][1];
    var v = d + m / 60 + s / 3600;
    if (ref === 'S' || ref === 'W') v = -v;
    return v;
  }

  /* ------------------------------ 源文件解析 ------------------------------ */
  function tiffFieldsFromExifTiff(bytes, tiffStart, tiffLen) {
    var out = {};
    try {
      var t = readTiff(bytes, tiffStart, tiffLen);
      var i0 = t[0], ex = t[0x8769];
      if (i0[0x010F]) out.make = i0[0x010F];
      if (i0[0x0110]) out.model = i0[0x0110];
      if (i0[0x0132]) out.dt = i0[0x0132];
      if (ex[0x9003]) out.dt = ex[0x9003];
      if (ex[0x9010]) out.offset = ex[0x9010];
      if (ex[0x9290]) { var sv = ex[0x9290]; out.subsec = Array.isArray(sv) ? String(sv[0]) : String(sv); }
    } catch (e) { /* 忽略 */ }
    return out;
  }

  function readJpegHeaderInfo(bytes) {
    var info = { fmt: 'jpeg', make: null, model: null, dt: null, offset: null, subsec: null, xmp: null, gpano: false, icc: false, w: 0, h: 0 };
    var parsed = parseJpeg(bytes);
    for (var i = 0; i < parsed.segs.length; i++) {
      var s = parsed.segs[i], po = s.start + 4, plen = s.end - po;
      if (s.m === 0xE1 && startsWithBytes(bytes, EXIF_HDR, po)) {
        if (!info._exif) {
          var f = tiffFieldsFromExifTiff(bytes, po + 6, plen - 6);
          info._exif = true;
          if (f.make) info.make = f.make; if (f.model) info.model = f.model;
          if (f.dt) info.dt = f.dt; if (f.offset) info.offset = f.offset; if (f.subsec) info.subsec = f.subsec;
        }
      } else if (s.m === 0xE1 && startsWithStr(bytes, XMP_HDR, po)) {
        info.xmp = bytes.subarray(po + XMP_HDR.length, s.end);
        if (indexOfBytes(info.xmp, TE.encode('GPano:ProjectionType')) >= 0) info.gpano = true;
      } else if (s.m === 0xE2 && startsWithStr(bytes, 'ICC_PROFILE\x00', po)) {
        info.icc = true;
      } else if (s.m >= 0xC0 && s.m <= 0xCF && s.m !== 0xC4 && s.m !== 0xC8 && s.m !== 0xCC) {
        info.h = (bytes[s.start + 5] << 8) | bytes[s.start + 6];
        info.w = (bytes[s.start + 7] << 8) | bytes[s.start + 8];
      }
    }
    return info;
  }

  function indexOfBytes(hay, needle, from) {
    from = from || 0;
    outer: for (var i = from; i <= hay.length - needle.length; i++) {
      for (var j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }

  function readWebpInfo(bytes) {
    var info = { fmt: 'webp', w: 0, h: 0, make: null, model: null, dt: null, offset: null, subsec: null, xmp: null, gpano: false, icc: false, exifBytes: null };
    if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return info;
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var off = 12;
    while (off + 8 <= bytes.length) {
      var cid = ascii(bytes, off, 4);
      var sz = dv.getUint32(off + 4, true);
      var data = bytes.subarray(off + 8, Math.min(off + 8 + sz, bytes.length));
      if (cid === 'VP8X' && data.length >= 10) {
        info.w = 1 + (data[4] | (data[5] << 8) | (data[6] << 16));
        info.h = 1 + (data[7] | (data[8] << 8) | (data[9] << 16));
        info.icc = !!(data[0] & 0x20);
        info.exifBytes = !!data[0];
      } else if (cid === 'VP8 ' && data.length >= 10) {
        if (data[3] === 0x9D && data[4] === 0x01 && data[5] === 0x2A) {
          info.w = (data[6] | (data[7] << 8)) & 0x3FFF;
          info.h = (data[8] | (data[9] << 8)) & 0x3FFF;
        }
      } else if (cid === 'VP8L' && data.length >= 5) {
        var b0 = data[1], b1 = data[2], b2 = data[3], b3 = data[4];
        info.w = 1 + (((b0 | (b1 << 8)) & 0x3FFF));
        info.h = 1 + ((((b1 >> 6) | (b2 << 2) | (b3 << 10)) & 0x3FFF));
      } else if (cid === 'EXIF') {
        var tiff = data;
        if (startsWithBytes(tiff, EXIF_HDR, 0)) tiff = tiff.subarray(6);
        info.exifBytes = tiff;
        var f = tiffFieldsFromExifTiff(tiff, 0, tiff.length);
        if (f.make) info.make = f.make; if (f.model) info.model = f.model;
        if (f.dt) info.dt = f.dt; if (f.offset) info.offset = f.offset; if (f.subsec) info.subsec = f.subsec;
      } else if (cid === 'XMP ') {
        var x = data;
        while (x.length && x[0] === 0) x = x.subarray(1);
        info.xmp = x;
        if (indexOfBytes(x, TE.encode('<x:xmpmeta')) === 0 && indexOfBytes(x, TE.encode('GPano:ProjectionType')) >= 0) info.gpano = true;
      } else if (cid === 'ICCP') {
        info.icc = true;
      }
      off += 8 + sz + (sz & 1);
    }
    return info;
  }

  function readPngInfo(bytes) {
    var info = { fmt: 'png', w: 0, h: 0, make: null, model: null, dt: null, offset: null, subsec: null, xmp: null, gpano: false, icc: false };
    if (bytes.length > 24) {
      var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      info.w = dv.getUint32(16, false);
      info.h = dv.getUint32(20, false);
    }
    return info;
  }

  /** 根据文件字节判断格式并读取基础信息 */
  function readFileInfo(bytes, fileName) {
    var info;
    try {
      if (bytes[0] === 0xFF && bytes[1] === 0xD8) info = readJpegHeaderInfo(bytes);
      else if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') info = readWebpInfo(bytes);
      else if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') info = readPngInfo(bytes);
      else throw new Error('不支持的文件格式（仅支持 JPG / WebP / PNG）');
    } catch (e) {
      throw new Error(e.message || '解析失败');
    }
    if (!info.w || !info.h) throw new Error('无法读取图片尺寸，文件可能已损坏');
    var nm = fileName || '';
    if (!info.dt) {
      var m = /(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/.exec(nm);
      if (m) info.dt = m[1] + ':' + m[2] + ':' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + m[6];
      else {
        m = /PXL_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(nm);
        if (m) info.dt = m[1] + ':' + m[2] + ':' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + m[6];
      }
      info.dtSource = 'filename';
      if (!info.dt) { info.dt = ''; }
    }
    if (!info.offset) info.offset = DEFAULT_OFFSET;
    info.kind = classify(info.w, info.h);
    return info;
  }

  function classify(w, h) {
    return Math.abs(w / h - 2.0) < 0.01 ? '360' : 'normal';
  }

  function noteFor(info, name) {
    name = name || '';
    if (info.kind === '360') {
      if (info.fmt === 'webp') return '360° 全景（等距柱状）· WebP 转 JPG';
      if (info.fmt === 'jpeg') return '360° 全景（等距柱状）· JPG';
      return '360° 全景（等距柱状）· ' + info.fmt.toUpperCase() + ' 转 JPG';
    }
    if (/PHOTOSPHERE/i.test(name)) return '普通图片 · 原名含 PHOTOSPHERE 但比例非 2:1';
    if (/NIGHT/i.test(name)) return '普通图片 · 夜景';
    if (/截图|screenshot/i.test(name)) return '普通图片 · 截图';
    return '普通图片';
  }

  /* ------------------------------ 输出与校验 ------------------------------ */
  /**
   * 生成单张输出（JPEG 源走无损注入；WebP/PNG 源需要外部传入 canvas 编码后的 JPEG 字节）
   * srcBytes: 原始文件字节；jpegBytes: 当源不是 JPEG 时为编码好的 JPEG，否则为 null
   */
  function produceOutput(item, point, jpegBytes) {
    var meta = { w: item.w, h: item.h, make: item.make, model: item.model, dt: item.dt, offset: item.offset, subsec: item.subsec };
    var heading = point && point.heading !== undefined && point.heading !== null && point.heading !== '' ? +point.heading : null;
    if (item.fmt === 'jpeg') {
      meta.colorSpace = item.icc ? 65535 : 1;
      var tiff = buildExif(meta, item.kind, point);
      var xmp = null, replace = false;
      if (item.kind === '360') {
        if (item.xmp && item.gpano) {
          if (heading !== null) { xmp = xmpSetHeading(item.xmp, heading); replace = true; }
        } else {
          xmp = buildXmp360(item.w, item.h, heading); replace = true;
        }
      }
      return injectJpeg(item.bytes, tiff, xmp, replace);
    }
    meta.colorSpace = 1;
    var tiff2 = buildExif(meta, item.kind, point);
    var xmp2 = item.kind === '360' ? buildXmp360(item.w, item.h, heading) : null;
    return injectJpeg(jpegBytes, tiff2, xmp2, true);
  }

  /** 回读校验：检查 EXIF 尺寸、GPS 数值、GPano 尺寸与 XMP 是否与预期一致 */
  function verifyOutput(bytes, item, point) {
    var problems = [];
    try {
      var info = readJpegHeaderInfo(bytes);
      if (info.w !== item.w || info.h !== item.h) problems.push('尺寸不符 ' + info.w + 'x' + info.h);
      var parsed = parseJpeg(bytes);
      var exifSeg = null;
      for (var i = 0; i < parsed.segs.length; i++) {
        var s = parsed.segs[i];
        if (s.m === 0xE1 && startsWithBytes(bytes, EXIF_HDR, s.start + 4)) { exifSeg = s; break; }
      }
      if (!exifSeg) { problems.push('缺少 EXIF'); return { ok: false, problems: problems, info: info }; }
      var t = readTiff(bytes, exifSeg.start + 10, exifSeg.end - exifSeg.start - 10);
      var i0 = t[0], ex = t[0x8769], g = t[0x8825];
      if (!i0[0x0112] || i0[0x0112][0] !== 1) problems.push('Orientation != 1');
      if (item.dt && !ex[0x9003]) problems.push('缺少 DateTimeOriginal');
      if (ex[0xA002] && ex[0xA002][0] !== item.w) problems.push('EXIF 宽度不符');
      if (ex[0xA003] && ex[0xA003][0] !== item.h) problems.push('EXIF 高度不符');
      if (item.kind === '360') {
        if (!info.gpano) problems.push('缺少 GPano XMP');
        if (indexOfBytes(bytes.subarray(0, 60000), TE.encode('GPano:FullPanoWidthPixels="' + item.w + '"')) < 0) problems.push('GPano 全景宽度不符');
        if (indexOfBytes(bytes.subarray(0, 60000), TE.encode('GPano:CroppedAreaImageHeightPixels="' + item.h + '"')) < 0) problems.push('GPano 裁剪高度不符');
      } else if (indexOfBytes(bytes.subarray(0, 60000), TE.encode('GPano:UsePanoramaViewer="True"')) >= 0) {
        problems.push('普通图片不应含 GPano');
      }
      if (point && isFinite(point.lat) && isFinite(point.lng)) {
        if (!g[0x0002] || !g[0x0004]) problems.push('缺少 GPS 坐标');
        else {
          var lat = rationalToDeg(g[0x0002], asciiRef(g[0x0001], 'N'));
          var lng = rationalToDeg(g[0x0004], asciiRef(g[0x0003], 'E'));
          if (Math.abs(lat - point.lat) > 2e-6 || Math.abs(lng - point.lng) > 2e-6) problems.push('GPS 数值偏差');
        }
      } else if (g[0x0002]) problems.push('不应含 GPS');
      return { ok: problems.length === 0, problems: problems, info: info, gps: g[0x0002] ? {
        lat: rationalToDeg(g[0x0002], asciiRef(g[0x0001], 'N')),
        lng: rationalToDeg(g[0x0004], asciiRef(g[0x0003], 'E')),
      } : null };
    } catch (e) {
      return { ok: false, problems: ['回读异常：' + (e.message || e)], info: null };
    }
  }

  function normalizePoint(p) {
    if (!p) return null;
    var lat = Number(p.lat), lng = Number(p.lng);
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    var out = { lat: Math.round(lat * 1e7) / 1e7, lng: Math.round(lng * 1e7) / 1e7 };
    if (p.alt !== undefined && p.alt !== null && p.alt !== '' && isFinite(Number(p.alt))) out.alt = Number(p.alt);
    if (p.heading !== undefined && p.heading !== null && p.heading !== '' && isFinite(Number(p.heading))) out.heading = Number(p.heading);
    return out;
  }

  return {
    SOFTWARE: SOFTWARE,
    buildExif: buildExif,
    buildXmp360: buildXmp360,
    xmpSetHeading: xmpSetHeading,
    injectJpeg: injectJpeg,
    parseJpeg: parseJpeg,
    readTiff: readTiff,
    rationalToDeg: rationalToDeg,
    readFileInfo: readFileInfo,
    readJpegHeaderInfo: readJpegHeaderInfo,
    readWebpInfo: readWebpInfo,
    readPngInfo: readPngInfo,
    classify: classify,
    noteFor: noteFor,
    produceOutput: produceOutput,
    verifyOutput: verifyOutput,
    normalizePoint: normalizePoint,
    dmsRational: dmsRational,
    gpsUtc: gpsUtc,
  };
});
