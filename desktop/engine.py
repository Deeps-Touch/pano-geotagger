# -*- coding: utf-8 -*-
"""
engine.py —— 360 全景 / 普通图片 元数据处理引擎

职责：
  1. 扫描「未处理」目录，读取尺寸、原始 EXIF、XMP、ICC；
  2. 分类：宽高比 2:1 视为 360 等距柱状全景（GPano / XMP），其余按普通图片；
  3. 重新生成 EXIF（含 GPS），必要时写入 GPano XMP；
  4. 输出 JPEG 到「处理后」：源是 JPG 的做无损段注入；源是 WebP 的解码后转 JPG；
  5. 生成网站用的缩略图 / 预览图 / 全景球面预览图。

命令行：
  python engine.py info      查看分类结果
  python engine.py cache     生成预览缓存
  python engine.py apply     按 data/points.json 写入图片
  python engine.py verify    校验已输出的图片
"""
import io
import os
import re
import sys
import json
import time
import shutil
import struct
import hashlib
import tempfile
import subprocess
from datetime import datetime, timezone, timedelta

from PIL import Image

try:
    from PIL import ImageCms
except Exception:  # pragma: no cover
    ImageCms = None

# ----------------------------------------------------------------------------
# 路径与常量
# ----------------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PHOTO_ROOT = os.path.dirname(BASE_DIR)
SRC_DIR = os.path.join(PHOTO_ROOT, "未处理")
OUT_DIR = os.path.join(PHOTO_ROOT, "处理后")
DATA_DIR = os.path.join(BASE_DIR, "data")
CACHE_DIR = os.path.join(BASE_DIR, "cache")
THUMB_DIR = os.path.join(CACHE_DIR, "thumbs")
PREVIEW_DIR = os.path.join(CACHE_DIR, "preview")
PANO_DIR = os.path.join(CACHE_DIR, "pano")
ITEMS_FILE = os.path.join(DATA_DIR, "items.json")
POINTS_FILE = os.path.join(DATA_DIR, "points.json")
APPLIED_FILE = os.path.join(DATA_DIR, "applied.json")

ENGINE_VERSION = 1
SOFTWARE = "GeoTag Studio 1.0"
SRC_EXTS = (".webp", ".jpg", ".jpeg")
DEFAULT_OFFSET = "+08:00"
JPEG_QUALITY = 93          # WebP -> JPG 的编码质量
PANO_PREVIEW = (4096, 2048)

# ----------------------------------------------------------------------------
# TIFF / EXIF 写入
# ----------------------------------------------------------------------------
TYPE_SIZE = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8, 12: 8}


def _pack_value(typ, val, e="<"):
    """把 EXIF 标签值打包成字节流，返回 (raw, count)。"""
    if typ == 2:  # ASCII
        if isinstance(val, str):
            val = val.encode("utf-8", "replace")
        if not val.endswith(b"\x00"):
            val += b"\x00"
        return val, len(val)
    if typ in (1, 7):  # BYTE / UNDEFINED
        if isinstance(val, int):
            val = [val]
        b = bytes(val)
        return b, len(b)
    if typ == 3:  # SHORT
        lst = val if isinstance(val, (list, tuple)) else [val]
        return struct.pack(e + str(len(lst)) + "H", *lst), len(lst)
    if typ == 4:  # LONG
        lst = val if isinstance(val, (list, tuple)) else [val]
        return struct.pack(e + str(len(lst)) + "I", *lst), len(lst)
    if typ == 5:  # RATIONAL
        lst = val if (isinstance(val, list) and isinstance(val[0], tuple)) else [val]
        return b"".join(struct.pack(e + "II", int(n), int(d)) for n, d in lst), len(lst)
    if typ == 10:  # SRATIONAL
        lst = val if (isinstance(val, list) and isinstance(val[0], tuple)) else [val]
        return b"".join(struct.pack(e + "ii", int(n), int(d)) for n, d in lst), len(lst)
    raise ValueError("unsupported exif type %r" % typ)


def _layout(entries, base, e="<"):
    """计算 IFD 及其数据的偏移布局。entries: [(tag, type, value)]"""
    entries = sorted(entries, key=lambda x: x[0])
    n = len(entries)
    off = base + 2 + 12 * n + 4
    items = []
    for tag, typ, val in entries:
        raw, cnt = _pack_value(typ, val, e)
        if len(raw) <= 4:
            items.append([tag, typ, cnt, raw, None])
        else:
            items.append([tag, typ, cnt, raw, off])
            off += len(raw) + (len(raw) & 1)
    return items, off - base


def _serialize(items, e="<"):
    out = struct.pack(e + "H", len(items))
    data = b""
    for tag, typ, cnt, raw, off in items:
        if off is None:
            out += struct.pack(e + "HHI", tag, typ, cnt) + raw + b"\x00" * (4 - len(raw))
        else:
            out += struct.pack(e + "HHI", tag, typ, cnt) + struct.pack(e + "I", off)
            data += raw + b"\x00" * (len(raw) & 1)
    out += struct.pack(e + "I", 0)
    return out + data


def build_tiff(ifd0, exif=None, gps=None):
    """构建完整的 TIFF 流（小端，含 IFD0 / ExifIFD / GPS IFD）。"""
    e = "<"
    base = 8
    # 先按占位指针算 IFD0 大小，再定位后续 IFD
    placeholder = list(ifd0)
    if exif:
        placeholder.append((0x8769, 4, 0))
    if gps:
        placeholder.append((0x8825, 4, 0))
    _, size0 = _layout(placeholder, base, e)
    off = base + size0
    exif_off = gps_off = None
    if exif:
        exif_off = off
        _, size_e = _layout(exif, exif_off, e)
        off += size_e
    if gps:
        gps_off = off
        _, size_g = _layout(gps, gps_off, e)
        off += size_g

    real0 = list(ifd0)
    if exif:
        real0.append((0x8769, 4, exif_off))
    if gps:
        real0.append((0x8825, 4, gps_off))
    items0, _ = _layout(real0, base, e)
    out = bytearray(b"II" + struct.pack("<HI", 42, base))
    out += _serialize(items0, e)
    if exif:
        items, _ = _layout(exif, exif_off, e)
        out += _serialize(items, e)
    if gps:
        items, _ = _layout(gps, gps_off, e)
        out += _serialize(items, e)
    return bytes(out)


def _dms_rational(value):
    """十进制度 -> [(度,1),(分,1),(秒,10000)]，精度 0.0001 角秒（约 3 毫米）。"""
    units = int(round(abs(value) * 3600 * 10000))
    d, rem = divmod(units, 3600 * 10000)
    m, s = divmod(rem, 60 * 10000)
    return [(d, 1), (m, 1), (s, 10000)]


def _parse_offset(offset):
    m = re.match(r"^\s*([+-])(\d{2}):?(\d{2})", offset or "")
    if not m:
        return timezone(timedelta(hours=8))
    sign = 1 if m.group(1) == "+" else -1
    return timezone(sign * timedelta(hours=int(m.group(2)), minutes=int(m.group(3))))


def _gps_utc(dt_str, offset):
    try:
        local = datetime.strptime(dt_str.strip(), "%Y:%m:%d %H:%M:%S")
    except Exception:
        return None
    return local.replace(tzinfo=_parse_offset(offset)).astimezone(timezone.utc)


def build_exif(meta, kind, point=None):
    """根据源信息 + 打点信息生成新的 EXIF TIFF 字节流。"""
    w, h = meta["w"], meta["h"]
    dt = (meta.get("dt") or "").strip()
    offset = (meta.get("offset") or DEFAULT_OFFSET).strip()

    ifd0 = [(0x0100, 4, w), (0x0101, 4, h)]
    if kind == "360":
        ifd0.append((0x010E, 2, "360 equirectangular panorama"))
    if meta.get("make"):
        ifd0.append((0x010F, 2, meta["make"]))
    if meta.get("model"):
        ifd0.append((0x0110, 2, meta["model"]))
    ifd0 += [
        (0x0112, 3, 1),
        (0x011A, 5, (72, 1)),
        (0x011B, 5, (72, 1)),
        (0x0128, 3, 2),
        (0x0131, 2, SOFTWARE),
    ]
    if dt:
        ifd0.append((0x0132, 2, dt))

    exif = [(0x9000, 7, b"0232")]
    if dt:
        exif += [
            (0x9003, 2, dt),
            (0x9004, 2, dt),
            (0x9010, 2, offset),
            (0x9011, 2, offset),
            (0x9012, 2, offset),
        ]
    if kind == "360":
        exif.append((0x9286, 7, b"ASCII\x00\x00\x00" + b"360 equirectangular panorama (GPano)"))
    for tag, key in ((0x9290, "subsec"), (0x9291, "subsec"), (0x9292, "subsec")):
        if meta.get(key):
            exif.append((tag, 2, meta[key]))
    exif += [
        (0xA000, 7, b"0100"),
        (0xA001, 3, 65535 if meta.get("icc") else 1),
        (0xA002, 4, w),
        (0xA003, 4, h),
    ]

    gps = []
    if point and point.get("lat") is not None and point.get("lng") is not None:
        lat = float(point["lat"])
        lng = float(point["lng"])
        lat_ref = "N" if lat >= 0 else "S"
        lng_ref = "E" if lng >= 0 else "W"
        gps += [
            (0x0000, 1, [2, 3, 0, 0]),
            (0x0001, 2, lat_ref),
            (0x0002, 5, _dms_rational(lat)),
            (0x0003, 2, lng_ref),
            (0x0004, 5, _dms_rational(lng)),
        ]
        alt = point.get("alt")
        if alt is not None and alt != "":
            try:
                alt_v = float(alt)
                gps += [
                    (0x0005, 1, 0 if alt_v >= 0 else 1),
                    (0x0006, 5, (int(round(abs(alt_v) * 100)), 100)),
                ]
            except Exception:
                pass
        utc = _gps_utc(dt, offset) if dt else None
        if utc is not None:
            sec = utc.second + utc.microsecond / 1e6
            gps += [
                (0x0007, 5, [(utc.hour, 1), (utc.minute, 1), (int(round(sec * 100)), 100)]),
                (0x001D, 2, utc.strftime("%Y:%m:%d")),
            ]
        gps += [
            (0x0012, 2, "WGS-84"),
            (0x001B, 7, b"ASCII\x00\x00\x00" + b"MANUAL"),
        ]

    return build_tiff(ifd0, exif=exif, gps=gps or None)


# ----------------------------------------------------------------------------
# XMP（Google Photo Sphere / GPano）
# ----------------------------------------------------------------------------
def build_xmp_360(w, h, heading=None):
    heading_line = ""
    if heading is not None and heading != "":
        try:
            heading_line = '      GPano:PoseHeadingDegrees="%.1f"\n' % (float(heading) % 360.0)
        except Exception:
            heading_line = ""
    xml = (
        '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 5.1.0-jc003">\n'
        '  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n'
        '    <rdf:Description rdf:about=""\n'
        '        xmlns:GPano="http://ns.google.com/photos/1.0/panorama/"\n'
        '        xmlns:GCamera="http://ns.google.com/photos/1.0/camera/"\n'
        '      GPano:UsePanoramaViewer="True"\n'
        '      GPano:IsPhotosphere="True"\n'
        '      GPano:ProjectionType="equirectangular"\n'
        '      GPano:CroppedAreaImageHeightPixels="%(h)d"\n'
        '      GPano:CroppedAreaImageWidthPixels="%(w)d"\n'
        '      GPano:FullPanoHeightPixels="%(h)d"\n'
        '      GPano:FullPanoWidthPixels="%(w)d"\n'
        '      GPano:CroppedAreaTopPixels="0"\n'
        '      GPano:CroppedAreaLeftPixels="0"\n'
        "%(heading)s"
        '      GPano:LargestValidInteriorRectLeft="0"\n'
        '      GPano:LargestValidInteriorRectTop="0"\n'
        '      GPano:LargestValidInteriorRectWidth="%(w)d"\n'
        '      GPano:LargestValidInteriorRectHeight="%(h)d">\n'
        "      <GCamera:SpecialTypeID>\n"
        "        <rdf:Bag>\n"
        "          <rdf:li>com.google.android.apps.camera.gallery.specialtype.SpecialType-PHOTOSPHERE</rdf:li>\n"
        "        </rdf:Bag>\n"
        "      </GCamera:SpecialTypeID>\n"
        "    </rdf:Description>\n"
        "  </rdf:RDF>\n"
        "</x:xmpmeta>\n"
    ) % {"w": w, "h": h, "heading": heading_line}
    return xml.encode("utf-8")


def xmp_set_gpano_heading(xmp_bytes, heading):
    """在已有 GPano XMP 中写入/替换 PoseHeadingDegrees。"""
    s = xmp_bytes.decode("utf-8", "replace")
    val = "%.1f" % (float(heading) % 360.0)
    pat = re.compile(r'(GPano:PoseHeadingDegrees=")[^"]*(")')
    if pat.search(s):
        s = pat.sub(lambda m: m.group(1) + val + m.group(2), s)
    else:
        anchor = "      <GCamera:SpecialTypeID>"
        line = '      GPano:PoseHeadingDegrees="%s"\n' % val
        if anchor in s:
            s = s.replace(anchor, line + anchor, 1)
        else:
            s = s.replace("    </rdf:Description>", line + "    </rdf:Description>", 1)
    return s.encode("utf-8")


# ----------------------------------------------------------------------------
# JPEG 段操作
# ----------------------------------------------------------------------------
APP0 = 0xE0
APP1 = 0xE1
EXIF_HDR = b"Exif\x00\x00"
XMP_HDR = b"http://ns.adobe.com/xap/1.0/\x00"
XMP_EXT_HDR = b"http://ns.adobe.com/xmp/extension/\x00"


def _mkseg(marker, payload):
    if len(payload) + 2 > 0xFFFF:
        raise ValueError("segment too large: %d" % len(payload))
    return bytes([0xFF, marker]) + struct.pack(">H", len(payload) + 2) + payload


def split_jpeg(data):
    """拆出 SOS 之前的所有段和 SOS 之后的尾部，返回 ([(marker, raw_segment)], tail)。"""
    if data[:2] != b"\xFF\xD8":
        raise ValueError("not a JPEG")
    segs = []
    i = 2
    n = len(data)
    while i < n:
        if data[i] != 0xFF:
            raise ValueError("bad marker at %d" % i)
        m = data[i + 1]
        if m == 0xFF:
            i += 1
            continue
        if m == 0xD9:
            raise ValueError("EOI before SOS")
        if m == 0xDA:
            return segs, data[i:]
        ln = struct.unpack(">H", data[i + 2:i + 4])[0]
        segs.append((m, data[i:i + 2 + ln]))
        i += 2 + ln
    raise ValueError("no SOS")


def inject_jpeg(data, exif_tiff, xmp=None, replace_xmp=False):
    """替换/注入 APP1 Exif（及可选 XMP），其余段原样保留。"""
    segs, tail = split_jpeg(data)
    kept = []
    for m, raw in segs:
        payload = raw[4:]
        if m == APP1 and payload.startswith(EXIF_HDR):
            continue
        if replace_xmp and m == APP1 and (payload.startswith(XMP_HDR) or payload.startswith(XMP_EXT_HDR)):
            continue
        kept.append((m, raw))
    new = [(APP1, _mkseg(APP1, EXIF_HDR + exif_tiff))]
    if xmp:
        new.append((APP1, _mkseg(APP1, XMP_HDR + xmp)))
    idx = 0
    while idx < len(kept) and kept[idx][0] == APP0:
        idx += 1
    out = bytearray(b"\xFF\xD8")
    for m, raw in kept[:idx]:
        out += raw
    for m, raw in new:
        out += raw
    for m, raw in kept[idx:]:
        out += raw
    out += tail
    return bytes(out)


# ----------------------------------------------------------------------------
# 源文件解析
# ----------------------------------------------------------------------------
def _webp_chunks(data):
    chunks = {}
    off = 12
    while off + 8 <= len(data):
        cid = data[off:off + 4]
        sz = struct.unpack("<I", data[off + 4:off + 8])[0]
        chunks[cid] = data[off + 8:off + 8 + sz]
        off += 8 + sz + (sz & 1)
    return chunks


def _guess_dt_from_name(name):
    # 截图类文件名形如 "PXL_20250823_183302102_2025-08-29_18-33-57_截图.jpg"，优先取截图时刻
    m = re.search(r"(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})", name)
    if m:
        return "%s:%s:%s %s:%s:%s" % m.groups()
    m = re.search(r"PXL_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})", name)
    if m:
        return "%s:%s:%s %s:%s:%s" % m.groups()
    return None


def _read_exif_fields(tiff_bytes):
    """用 PIL 的 Exif 解析器读取 TIFF（容错，仅取需要的字段）。"""
    out = {}
    try:
        e = Image.Exif()
        e.load(tiff_bytes)
        out["make"] = e.get(0x010F)
        out["model"] = e.get(0x0110)
        out["dt"] = e.get(0x0132)
        ifd = e.get_ifd(0x8769)
        if ifd.get(0x9003):
            out["dt"] = ifd.get(0x9003)
        if ifd.get(0x9010):
            out["offset"] = ifd.get(0x9010)
        if ifd.get(0x9290):
            out["subsec"] = str(ifd.get(0x9290))
    except Exception:
        pass
    for k in ("make", "model", "dt", "offset"):
        v = out.get(k)
        if isinstance(v, bytes):
            out[k] = v.decode("utf-8", "replace").strip("\x00 ")
        elif v is not None:
            out[k] = str(v).strip("\x00 ")
    return out


def read_source_meta(path):
    """读取源图基础信息；PIL 打不开的 WebP 走 RIFF 解析。"""
    name = os.path.basename(path)
    ext = os.path.splitext(name)[1].lower()
    st = os.stat(path)
    info = {
        "name": name,
        "ext": ext,
        "size": st.st_size,
        "mtime": st.st_mtime,
        "decoder": "pil",
        "make": None,
        "model": None,
        "dt": None,
        "offset": DEFAULT_OFFSET,
        "subsec": None,
        "icc": None,
        "xmp": None,
        "w": None,
        "h": None,
    }
    fields = {}
    if ext == ".webp":
        try:
            with Image.open(path) as im:
                info["w"], info["h"] = im.size
                info["icc"] = im.info.get("icc_profile") or None
                xmp = im.info.get("xmp")
                if xmp:
                    info["xmp"] = xmp if isinstance(xmp, bytes) else xmp.encode("utf-8")
                ex = im.getexif()
                if ex:
                    fields = _read_exif_fields(ex.tobytes()) if hasattr(ex, "tobytes") else {}
                    if not fields:
                        for k, key in ((0x010F, "make"), (0x0110, "model"), (0x0132, "dt")):
                            v = ex.get(k)
                            if v:
                                fields[key] = str(v).strip("\x00 ")
                        ifd = ex.get_ifd(0x8769)
                        if ifd.get(0x9010):
                            fields["offset"] = str(ifd.get(0x9010))
                        if ifd.get(0x9290):
                            fields["subsec"] = str(ifd.get(0x9290))
                        if ifd.get(0x9003):
                            fields["dt"] = str(ifd.get(0x9003))
        except Exception:
            info["decoder"] = "ffmpeg"
            data = open(path, "rb").read()
            chunks = _webp_chunks(data)
            if b"VP8X" in chunks:
                c = chunks[b"VP8X"]
                info["w"] = int.from_bytes(c[4:7], "little") + 1
                info["h"] = int.from_bytes(c[7:10], "little") + 1
            if b"ICCP" in chunks:
                info["icc"] = chunks[b"ICCP"]
            if b"EXIF" in chunks:
                ex = chunks[b"EXIF"]
                if ex.startswith(EXIF_HDR):
                    ex = ex[6:]
                fields = _read_exif_fields(ex)
    else:
        with Image.open(path) as im:
            info["w"], info["h"] = im.size
            info["icc"] = im.info.get("icc_profile") or None
            xmp = im.info.get("xmp")
            if xmp:
                info["xmp"] = xmp if isinstance(xmp, bytes) else xmp.encode("utf-8")
            ex = im.getexif()
            if ex:
                for k, key in ((0x010F, "make"), (0x0110, "model"), (0x0132, "dt")):
                    v = ex.get(k)
                    if v:
                        fields[key] = str(v).strip("\x00 ")
                ifd = ex.get_ifd(0x8769)
                if ifd.get(0x9003):
                    fields["dt"] = str(ifd.get(0x9003))
                if ifd.get(0x9010):
                    fields["offset"] = str(ifd.get(0x9010))
                if ifd.get(0x9290):
                    fields["subsec"] = str(ifd.get(0x9290))

    info["make"] = fields.get("make")
    info["model"] = fields.get("model")
    if fields.get("offset"):
        info["offset"] = fields["offset"]
    if fields.get("subsec"):
        info["subsec"] = fields["subsec"]
    dt = fields.get("dt") or _guess_dt_from_name(name)
    if not dt:
        dt = datetime.fromtimestamp(st.st_mtime).strftime("%Y:%m:%d %H:%M:%S")
    info["dt"] = dt
    info["dt_source"] = "exif" if fields.get("dt") else ("filename" if _guess_dt_from_name(name) else "mtime")
    return info


def classify(w, h):
    return "360" if abs(w / float(h) - 2.0) < 0.01 else "normal"


def _note_for(info, kind):
    name = info["name"]
    if kind == "360":
        return "360° 全景（等距柱状）· WebP 转 JPG" if info["ext"] == ".webp" else "360° 全景（等距柱状）· JPG"
    if "PHOTOSPHERE" in name.upper():
        return "普通图片 · 原名含 PHOTOSPHERE 但比例非 2:1"
    if "NIGHT" in name.upper():
        return "普通图片 · 夜景"
    if "截图" in name or "screenshot" in name.lower():
        return "普通图片 · 截图"
    return "普通图片"


def scan_sources(force=False):
    """扫描源目录并写入 items.json，返回条目列表。"""
    items = []
    names = sorted([f for f in os.listdir(SRC_DIR)
                    if os.path.splitext(f)[1].lower() in SRC_EXTS and
                    os.path.isfile(os.path.join(SRC_DIR, f))])
    for i, name in enumerate(names, 1):
        path = os.path.join(SRC_DIR, name)
        key = "%s|%d|%d|%d" % (name, os.path.getsize(path), int(os.path.getmtime(path)), ENGINE_VERSION)
        info = read_source_meta(path)
        kind = classify(info["w"], info["h"])
        info["idx"] = i
        info["kind"] = kind
        info["out"] = os.path.splitext(name)[0] + ".jpg"
        info["note"] = _note_for(info, kind)
        info["key"] = hashlib.sha1(key.encode("utf-8")).hexdigest()
        items.append(info)
    os.makedirs(DATA_DIR, exist_ok=True)
    public = [{k: v for k, v in it.items() if k not in ("xmp", "icc")} for it in items]
    with open(ITEMS_FILE, "w", encoding="utf-8") as f:
        json.dump({"scanned_at": time.time(), "src_dir": SRC_DIR, "out_dir": OUT_DIR,
                   "items": public}, f, ensure_ascii=False, indent=1)
    return items


def load_items():
    if not os.path.exists(ITEMS_FILE):
        return scan_sources()
    with open(ITEMS_FILE, "r", encoding="utf-8") as f:
        public = json.load(f)["items"]
    # 补回 xmp/icc 等非公开字段
    items = []
    for p in public:
        full = dict(p)
        try:
            m = read_source_meta(os.path.join(SRC_DIR, p["name"]))
            full.update({k: m[k] for k in ("xmp", "icc", "ext", "size", "mtime", "decoder")})
            key = "%s|%d|%d|%d" % (p["name"], m["size"], int(m["mtime"]), ENGINE_VERSION)
            full["key"] = hashlib.sha1(key.encode("utf-8")).hexdigest()
        except Exception:
            full["key"] = p.get("key") or hashlib.sha1(p["name"].encode("utf-8")).hexdigest()
        items.append(full)
    return items


# ----------------------------------------------------------------------------
# 解码 / 缓存
# ----------------------------------------------------------------------------
def _ffmpeg_decode(path):
    """PIL 解不开时的兜底：ffmpeg 解成 PNG 再交给 Pillow。"""
    tmp = os.path.join(tempfile.gettempdir(), "geotag_%d.png" % os.getpid())
    try:
        r = subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", path, "-frames:v", "1", tmp],
            capture_output=True,
        )
        if r.returncode != 0 or not os.path.exists(tmp):
            raise RuntimeError("ffmpeg decode failed: %s" % r.stderr.decode("utf-8", "replace")[:200])
        with Image.open(tmp) as im:
            im.load()
            return im.convert("RGB").copy()
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def open_decoded(info):
    path = os.path.join(SRC_DIR, info["name"])
    if info["ext"] == ".webp":
        if info.get("decoder") == "ffmpeg":
            return _ffmpeg_decode(path)
        with Image.open(path) as im:
            im.load()
            return im.convert("RGB").copy()
    with Image.open(path) as im:
        im.load()
        return im.convert("RGB").copy()


def _to_srgb(im, icc):
    if not icc or ImageCms is None:
        return im
    try:
        src = ImageCms.ImageCmsProfile(io.BytesIO(icc))
        dst = ImageCms.createProfile("sRGB")
        return ImageCms.profileToProfile(im, src, dst, outputMode="RGB")
    except Exception:
        return im


def build_cache_for(info):
    """生成某张图的缩略图 / 预览图 / 球面预览图（已存在则跳过）。"""
    idx = info["idx"]
    os.makedirs(THUMB_DIR, exist_ok=True)
    os.makedirs(PREVIEW_DIR, exist_ok=True)
    os.makedirs(PANO_DIR, exist_ok=True)
    tp = os.path.join(THUMB_DIR, "%03d.jpg" % idx)
    pp = os.path.join(PREVIEW_DIR, "%03d.jpg" % idx)
    np_ = os.path.join(PANO_DIR, "%03d.jpg" % idx)
    need_pano = info["kind"] == "360"
    if os.path.exists(tp) and os.path.exists(pp) and (not need_pano or os.path.exists(np_)):
        return False
    im = open_decoded(info)
    # 缩略图
    t = im.copy()
    t.thumbnail((480, 480), Image.LANCZOS)
    t = _to_srgb(t, info.get("icc"))
    t.save(tp, "JPEG", quality=84)
    # 平面预览
    p = im.copy()
    p.thumbnail((1600, 1600), Image.LANCZOS)
    p = _to_srgb(p, info.get("icc"))
    p.save(pp, "JPEG", quality=86)
    # 球面预览
    if need_pano:
        s = im.resize(PANO_PREVIEW, Image.LANCZOS)
        s = _to_srgb(s, info.get("icc"))
        s.save(np_, "JPEG", quality=82)
    im.close()
    return True


def build_cache(force=False, progress=None):
    if force:
        for d in (THUMB_DIR, PREVIEW_DIR, PANO_DIR):
            shutil.rmtree(d, ignore_errors=True)
    items = load_items()
    done = 0
    for it in items:
        changed = build_cache_for(it)
        done += 1
        if progress:
            progress(done, len(items), it["name"], changed)
    return True


# ----------------------------------------------------------------------------
# 写入图片
# ----------------------------------------------------------------------------
def _normalize_point(p):
    if not p:
        return None
    try:
        lat = float(p["lat"])
        lng = float(p["lng"])
    except Exception:
        return None
    if not (-90 <= lat <= 90 and -180 <= lng <= 180):
        return None
    out = {"lat": lat, "lng": lng}
    if p.get("alt") not in (None, ""):
        try:
            out["alt"] = float(p["alt"])
        except Exception:
            pass
    if p.get("heading") not in (None, ""):
        try:
            out["heading"] = float(p["heading"])
        except Exception:
            pass
    return out


def _atomic_write(path, data):
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def process_item(info, point):
    """生成带 EXIF/XMP/GPS 的 JPEG 字节流并写入 处理后。"""
    kind = info["kind"]
    w, h = info["w"], info["h"]
    src = os.path.join(SRC_DIR, info["name"])
    out_path = os.path.join(OUT_DIR, info["out"])
    os.makedirs(OUT_DIR, exist_ok=True)
    tiff = build_exif(info, kind, point)
    heading = point.get("heading") if point else None

    if info["ext"] in (".jpg", ".jpeg"):
        data = open(src, "rb").read()
        xmp = None
        replace = False
        if kind == "360":
            if info.get("xmp") and b"GPano" in info["xmp"]:
                if heading is not None:
                    xmp = xmp_set_gpano_heading(info["xmp"], heading)
                    replace = True
            else:
                xmp = build_xmp_360(w, h, heading=heading)
                replace = True
        out = inject_jpeg(data, tiff, xmp=xmp, replace_xmp=replace)
    else:
        im = open_decoded(info)
        xmp = build_xmp_360(w, h, heading=heading) if kind == "360" else None
        buf = io.BytesIO()
        save_kw = dict(format="JPEG", quality=JPEG_QUALITY, subsampling=0, optimize=False)
        if info.get("icc"):
            save_kw["icc_profile"] = info["icc"]
        im.save(buf, **save_kw)
        im.close()
        out = inject_jpeg(buf.getvalue(), tiff, xmp=xmp, replace_xmp=True)

    _atomic_write(out_path, out)
    return out_path


def apply_points(points, only_changed=True, progress=None, items=None):
    """把 points({文件名: {lat,lng,...}}) 写入所有图片。

    返回 {written, skipped, failed, total, with_gps, without_gps, errors, out_dir, names}
    """
    items = items or load_items()
    applied = {}
    if os.path.exists(APPLIED_FILE):
        try:
            applied = json.load(open(APPLIED_FILE, "r", encoding="utf-8"))
        except Exception:
            applied = {}
    os.makedirs(OUT_DIR, exist_ok=True)
    result = {"written": 0, "skipped": 0, "failed": 0, "total": len(items),
              "with_gps": 0, "without_gps": 0, "errors": [], "out_dir": OUT_DIR, "names": []}
    done = 0
    for info in items:
        done += 1
        pt = _normalize_point((points or {}).get(info["name"]))
        if pt:
            result["with_gps"] += 1
        else:
            result["without_gps"] += 1
        key = hashlib.sha1((info["key"] + "|" + json.dumps(pt, sort_keys=True)).encode("utf-8")).hexdigest()
        out_path = os.path.join(OUT_DIR, info["out"])
        exists = os.path.exists(out_path)
        if only_changed and exists and applied.get(info["name"]) == key:
            result["skipped"] += 1
            if progress:
                progress(done, len(items), info["name"], "skip")
            continue
        try:
            t0 = time.time()
            process_item(info, pt)
            applied[info["name"]] = key
            result["written"] += 1
            result["names"].append(info["out"])
            if progress:
                progress(done, len(items), info["name"], "written %.1fs" % (time.time() - t0))
        except Exception as e:  # noqa
            result["failed"] += 1
            result["errors"].append({"name": info["name"], "error": "%s: %s" % (type(e).__name__, e)})
            if progress:
                progress(done, len(items), info["name"], "FAILED %s" % e)
        # 每张都落盘进度，便于中断后继续
        with open(APPLIED_FILE, "w", encoding="utf-8") as f:
            json.dump(applied, f, ensure_ascii=False, indent=1)
    with open(APPLIED_FILE, "w", encoding="utf-8") as f:
        json.dump(applied, f, ensure_ascii=False, indent=1)
    return result


# ----------------------------------------------------------------------------
# 校验
# ----------------------------------------------------------------------------
def verify_outputs(points=None):
    """用 piexif 回读校验 处理后的所有输出。"""
    import piexif

    items = load_items()
    if points is None:
        points = {}
        if os.path.exists(POINTS_FILE):
            try:
                points = json.load(open(POINTS_FILE, "r", encoding="utf-8"))
            except Exception:
                points = {}
    report = {"total": len(items), "ok": 0, "bad": [], "details": []}
    dms_to_deg = lambda dms, ref: (dms[0][0] / dms[0][1] + dms[1][0] / dms[1][1] / 60.0 + dms[2][0] / dms[2][1] / 3600.0) * (-1 if ref in ("S", "W") else 1)
    for info in items:
        out_path = os.path.join(OUT_DIR, info["out"])
        problems = []
        if not os.path.exists(out_path):
            report["bad"].append({"name": info["out"], "problems": ["missing"]})
            continue
        try:
            ex = piexif.load(out_path)
        except Exception as e:
            report["bad"].append({"name": info["out"], "problems": ["piexif: %s" % e]})
            continue
        ifd0 = ex.get("0th", {})
        exif = ex.get("Exif", {})
        gps = ex.get("GPS", {})
        if ifd0.get(0x0112) != 1:
            problems.append("orientation!=1")
        if exif.get(0x9003) is None:
            problems.append("no DateTimeOriginal")
        if exif.get(0xA002) != info["w"] or exif.get(0xA003) != info["h"]:
            problems.append("pixel dims mismatch %r x %r" % (exif.get(0xA002), exif.get(0xA003)))
        with open(out_path, "rb") as f:
            raw = f.read()
        has_gpano = b"GPano:ProjectionType=\"equirectangular\"" in raw and b"GPano:FullPanoWidthPixels" in raw
        if info["kind"] == "360" and not has_gpano:
            problems.append("missing GPano XMP")
        if info["kind"] == "normal" and b"UsePanoramaViewer=\"True\"" in raw:
            problems.append("unexpected GPano XMP")
        if b"ICC_PROFILE" in raw[:8000] and info.get("icc"):
            pass
        pt = _normalize_point((points or {}).get(info["name"]))
        if pt:
            if 2 not in gps or 4 not in gps:
                problems.append("GPS missing")
            else:
                lat = dms_to_deg(gps[2], gps.get(1, b"N").decode())
                lng = dms_to_deg(gps[4], gps.get(3, b"E").decode())
                if abs(lat - pt["lat"]) > 2e-6 or abs(lng - pt["lng"]) > 2e-6:
                    problems.append("GPS mismatch got %.7f,%.7f want %.7f,%.7f" % (lat, lng, pt["lat"], pt["lng"]))
            if tuple(gps.get(0) or ()) != (2, 3, 0, 0):
                problems.append("GPSVersionID bad")
        else:
            if gps:
                problems.append("GPS present but no point")
        # 能否正常解码
        try:
            with Image.open(out_path) as im:
                im.load()
                if im.size != (info["w"], info["h"]):
                    problems.append("decode size mismatch")
        except Exception as e:
            problems.append("decode error: %s" % e)
        if has_gpano and info["kind"] == "360":
            m = re.search(rb'GPano:CroppedAreaImageWidthPixels="(\d+)"', raw)
            mh = re.search(rb'GPano:CroppedAreaImageHeightPixels="(\d+)"', raw)
            if not m or int(m.group(1)) != info["w"] or not mh or int(mh.group(1)) != info["h"]:
                problems.append("GPano size mismatch")
        if problems:
            report["bad"].append({"name": info["out"], "problems": problems})
        else:
            report["ok"] += 1
        report["details"].append({"name": info["out"], "kind": info["kind"], "ok": not problems,
                                  "has_gps": bool(gps), "has_gpano": has_gpano, "size": len(raw),
                                  "problems": problems})
    return report


# ----------------------------------------------------------------------------
# CLI
# ----------------------------------------------------------------------------
def _cli():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "info"
    if cmd == "info":
        items = scan_sources()
        for it in items:
            print("%3d  %-7s %5dx%-5d  %-6s %s  | %s" % (
                it["idx"], it["kind"], it["w"], it["h"],
                "%.1fMB" % (it["size"] / 1e6), it["name"][:58], it["note"]))
        n360 = sum(1 for i in items if i["kind"] == "360")
        print("总计 %d 张：360 全景 %d，普通 %d" % (len(items), n360, len(items) - n360))
    elif cmd == "cache":
        force = "--force" in sys.argv
        t0 = time.time()
        build_cache(force=force, progress=lambda d, t, n, c: print("[%d/%d] %s %s" % (d, t, n, "生成" if c else "已存在"), flush=True))
        print("cache done %.1fs" % (time.time() - t0))
    elif cmd == "apply":
        points = {}
        if os.path.exists(POINTS_FILE):
            points = json.load(open(POINTS_FILE, "r", encoding="utf-8"))
        if len(sys.argv) > 2:
            points = json.load(open(sys.argv[2], "r", encoding="utf-8"))
        only_changed = "--force" not in sys.argv
        t0 = time.time()
        res = apply_points(points, only_changed=only_changed,
                           progress=lambda d, t, n, s: print("[%d/%d] %s -> %s" % (d, t, n, s), flush=True))
        print(json.dumps({k: v for k, v in res.items() if k != "names"}, ensure_ascii=False, indent=1))
        print("elapsed %.1fs" % (time.time() - t0))
    elif cmd == "verify":
        rep = verify_outputs()
        print("OK %d / %d" % (rep["ok"], rep["total"]))
        for b in rep["bad"]:
            print("  BAD", b["name"], b["problems"])
    else:
        print(__doc__)


if __name__ == "__main__":
    _cli()
