/* ==========================================================================
 * 全景打点台 · 网页版（纯前端，无后端）
 * 上传照片 → 自动识别 360° / 普通 → 地图打点 → 生成 EXIF/XMP → 回读校验 → ZIP 下载
 * ========================================================================== */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const pad3 = (n) => String(n).padStart(3, '0');
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const core = window.PanoCore;
  const LS_KEY = 'pano-geotagger.points.v2';
  const $0 = (n) => (n === undefined || n === null ? '' : n);

  /* ---------------------------------------------------------------------
     坐标转换：WGS-84（EXIF 标准） <-> GCJ-02（高德底图）
     --------------------------------------------------------------------- */
  const PI = Math.PI, A = 6378245.0, EE = 0.00669342162296594323;
  function outOfChina(lng, lat) { return !(lng > 73.66 && lng < 135.05 && lat > 3.86 && lat < 53.55); }
  function tLat(x, y) {
    let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
    r += (20 * Math.sin(y * PI) + 40 * Math.sin(y / 3 * PI)) * 2 / 3;
    r += (160 * Math.sin(y / 12 * PI) + 320 * Math.sin(y * PI / 30)) * 2 / 3;
    return r;
  }
  function tLng(x, y) {
    let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
    r += (20 * Math.sin(x * PI) + 40 * Math.sin(x / 3 * PI)) * 2 / 3;
    r += (150 * Math.sin(x / 12 * PI) + 300 * Math.sin(x / 30 * PI)) * 2 / 3;
    return r;
  }
  function wgs2gcj(lng, lat) {
    if (outOfChina(lng, lat)) return [lng, lat];
    let dLat = tLat(lng - 105, lat - 35), dLng = tLng(lng - 105, lat - 35);
    const radLat = lat / 180 * PI;
    let magic = Math.sin(radLat); magic = 1 - EE * magic * magic;
    const sq = Math.sqrt(magic);
    dLat = (dLat * 180) / ((A * (1 - EE)) / (magic * sq) * PI);
    dLng = (dLng * 180) / (A / sq * Math.cos(radLat) * PI);
    return [lng + dLng, lat + dLat];
  }
  function gcj2wgs(lng, lat) {
    if (outOfChina(lng, lat)) return [lng, lat];
    let wLng = lng, wLat = lat;
    for (let i = 0; i < 6; i++) {
      const g = wgs2gcj(wLng, wLat);
      wLng -= g[0] - lng; wLat -= g[1] - lat;
    }
    return [wLng, wLat];
  }

  /* ---------------------------------------------------------------------
     全局状态
     --------------------------------------------------------------------- */
  const S = {
    items: [], byName: {}, points: {}, active: null, seq: 0,
    filter: 'all', q: '',
    base: 'amap', view: 'sphere', autoNext: true,
    map: null, tile: null, labels: null, markers: new Map(), activeMarker: null,
    pano: null, mediaToken: 0, modalBusy: false, saveTimer: null,
    listEls: new Map(), thumbQueue: [], thumbRunning: false,
    outCache: new Map(), lastResults: null, zipBusy: false,
  };

  const LAYERS = {
    amap: {
      url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
      subdomains: '1234', maxNativeZoom: 18, gcj: true, attr: '底图 &copy; 高德地图',
    },
    sat: {
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      subdomains: '', maxNativeZoom: 18, gcj: false, attr: '影像 &copy; Esri, Maxar, Earthstar Geographics',
    },
  };
  const SAT_LABELS = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}';

  /* ---------------------------------------------------------------------
     工具函数
     --------------------------------------------------------------------- */
  function toast(msg, kind, ms) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, ms || 2400);
  }
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtCoord(v, digits) { return Number(v).toFixed(digits == null ? 6 : digits); }
  function dms(v, pos, neg) {
    const a = Math.abs(v), d = Math.floor(a), mf = (a - d) * 60, m = Math.floor(mf), s = (mf - m) * 60;
    return (v >= 0 ? pos : neg) + ' ' + d + '°' + String(m).padStart(2, '0') + '′' + s.toFixed(2).padStart(5, '0') + '″';
  }
  function fmtDate(dt) { return (dt || '').replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3'); }
  function fmtBytes(n) {
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }
  function nowStamp() {
    const d = new Date(), p = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }
  function nowHMS() {
    const d = new Date(), p = (x) => String(x).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function disp(lat, lng) {
    if (LAYERS[S.base].gcj) { const g = wgs2gcj(lng, lat); return { lat: g[1], lng: g[0] }; }
    return { lat: lat, lng: lng };
  }
  function undisp(dlat, dlng) {
    if (LAYERS[S.base].gcj) { const w = gcj2wgs(dlng, dlat); return { lat: w[1], lng: w[0] }; }
    return { lat: dlat, lng: dlng };
  }
  function pointOf(item) { return item ? (S.points[item.name] || null) : null; }
  function presentPoints() {
    const out = {};
    S.items.forEach((it) => { if (S.points[it.name]) out[it.name] = S.points[it.name]; });
    return out;
  }
  function triggerDownload(url, filename) {
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
  }

  /* ---------------------------------------------------------------------
     本机存储
     --------------------------------------------------------------------- */
  function loadLocalPoints() {
    try {
      const d = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
      return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
    } catch (e) { return {}; }
  }
  function setSaveHint(text, busy) {
    $('#saveHint').textContent = text;
    const d = $('.okdot'); if (d) d.classList.toggle('busy', !!busy);
  }
  function scheduleSave() {
    setSaveHint('正在保存进度…', true);
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(S.points));
        setSaveHint('已保存到本机浏览器 ' + nowHMS());
      } catch (e) {
        setSaveHint('本机保存失败（浏览器存储不可用或已满）', true);
      }
    }, 250);
  }

  /* ---------------------------------------------------------------------
     添加文件 / 解析
     --------------------------------------------------------------------- */
  async function addFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) =>
      /\.(jpe?g|webp|png)$/i.test(f.name) || /^image\/(jpeg|webp|png)$/i.test(f.type));
    if (!files.length) { toast('没有找到支持的图片（JPG / WebP / PNG）', 'err'); return; }
    toast('正在读取 ' + files.length + ' 张图片…');
    await new Promise((r) => setTimeout(r, 30));
    let added = 0, dup = 0; const failed = [];
    const firstNewIdx = S.items.length;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      try {
        const exists = S.items.some((x) => x.origName === f.name && x.size === f.size);
        if (exists) { dup++; continue; }
        let name = uniqueName(f.name);
        const buf = new Uint8Array(await f.arrayBuffer());
        const info = core.readFileInfo(buf, f.name);
        if (!info.dt) {
          // 源文件没有拍摄时间：用文件修改时间（本机时区）兜底，保证输出 EXIF 完整
          const d = new Date(f.lastModified || Date.now()), p2 = (x) => String(x).padStart(2, '0');
          info.dt = d.getFullYear() + ':' + p2(d.getMonth() + 1) + ':' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
          const off = -d.getTimezoneOffset(), sg = off >= 0 ? '+' : '-', ao = Math.abs(off);
          info.offset = sg + p2(Math.floor(ao / 60)) + ':' + p2(ao % 60);
          info.dtSource = 'mtime';
        }
        let out = name.replace(/\.[^.]+$/, '') + '.jpg';
        out = uniqueOutName(out);
        const it = {
          id: ++S.seq, name, origName: f.name, file: f, bytes: buf, size: f.size,
          fmt: info.fmt, kind: info.kind, w: info.w, h: info.h,
          make: info.make, model: info.model, dt: info.dt, offset: info.offset, subsec: info.subsec,
          xmp: info.xmp, gpano: !!info.gpano, icc: !!info.icc,
          note: core.noteFor(info, f.name), out,
          thumbUrl: null, previewUrl: null, panoUrl: null, thumbTried: false, outErr: null,
        };
        S.items.push(it);
        added++;
      } catch (e) {
        failed.push(f.name + '：' + (e && e.message ? e.message : e));
      }
      if (i % 3 === 2) await new Promise((r) => setTimeout(r, 0));
    }
    S.items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    rebuildState();
    if (!S.items.length) { toast('没有可用的图片：' + (failed[0] || '格式不支持'), 'err', 4000); return; }
    refreshLayout();
    renderList();
    refreshCounts();
    pushThumbs(S.items.filter((it) => !it.thumbUrl && !it.thumbTried));
    if (added) {
      const target = S.items.find((it) => !S.points[it.name]) || S.items[Math.min(firstNewIdx, S.items.length - 1)] || S.items[0];
      select(target, { center: !!S.points[target.name], instant: true });
      if (S.map) setTimeout(() => S.map.invalidateSize(), 60);
    }
    let msg = '已添加 ' + added + ' 张图片';
    if (dup) msg += '，跳过 ' + dup + ' 张重复';
    if (failed.length) msg += '，' + failed.length + ' 张无法读取（' + failed[0] + '）';
    toast(msg, failed.length ? 'err' : 'ok', failed.length ? 4200 : 2400);
    if (failed.length) console.warn('addFiles failures:', failed);
  }

  function uniqueName(name) {
    if (!S.byName[name] && !S.items.some((x) => x.name === name)) return name;
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
    let k = 2;
    while (S.byName[base + ' (' + k + ')' + ext] || S.items.some((x) => x.name === base + ' (' + k + ')' + ext)) k++;
    return base + ' (' + k + ')' + ext;
  }
  function uniqueOutName(out) {
    if (!S.items.some((x) => x.out === out)) return out;
    const base = out.replace(/\.jpg$/i, '');
    let k = 2;
    while (S.items.some((x) => x.out === base + ' (' + k + ').jpg')) k++;
    return base + ' (' + k + ').jpg';
  }

  function rebuildState() {
    S.byName = {};
    S.items.forEach((it, i) => { it.idx = i + 1; S.byName[it.name] = it; });
  }

  function refreshLayout() {
    const has = S.items.length > 0;
    $('#landing').hidden = has;
    $('#workspace').hidden = !has;
    $('#progressWrap').hidden = !has;
    ['btnAdd', 'btnClearAll', 'btnImport', 'btnExport', 'btnDownload'].forEach((id) => { $('#' + id).hidden = !has; });
    if (has && !S.map) {
      const first = S.items.find((it) => S.points[it.name]) || null;
      initMap(first ? S.points[first.name] : null);
    }
  }

  function clearAll() {
    if (S.modalBusy) return;
    if (!S.items.length) return;
    if (!confirm('清空当前列表？\n\n你的原文件不会被删除；已打的坐标保留在本机浏览器里，再次添加同名照片会自动套用。')) return;
    S.items.forEach((it) => {
      [it.thumbUrl, it.previewUrl, it.panoUrl].forEach((u) => { if (u) URL.revokeObjectURL(u); });
    });
    destroyPano();
    S.items = []; S.byName = {}; S.active = null; S.thumbQueue = []; S.outCache.clear(); S.lastResults = null;
    S.listEls.clear(); S.q = ''; S.filter = 'all'; $('#search').value = ''; $('#searchClear').hidden = true;
    syncChips();
    if (S.markers) { S.markers.forEach((m) => S.map && S.map.removeLayer(m)); S.markers.clear(); }
    if (S.activeMarker && S.map) { S.map.removeLayer(S.activeMarker); S.activeMarker = null; }
    S.mediaToken++; destroyPano();
    refreshLayout();
    updateGpsCard(); refreshCounts();
    setSaveHint('打点进度自动保存在本机浏览器');
    toast('已清空列表，可以重新添加图片');
  }

  /* ---------------------------------------------------------------------
     缩略图后台队列
     --------------------------------------------------------------------- */
  function pushThumbs(list) {
    list.forEach((it) => { if (S.thumbQueue.indexOf(it) < 0) S.thumbQueue.push(it); });
    pumpThumbs();
  }
  async function pumpThumbs() {
    if (S.thumbRunning) return;
    S.thumbRunning = true;
    try {
      while (S.thumbQueue.length) {
        const it = S.thumbQueue.shift();
        if (it.thumbUrl || it.thumbTried) continue;
        it.thumbTried = true;
        try {
          const src = await decodeImage(it.file);
          const tw = 360, th = Math.max(1, Math.round(src.height * tw / src.width));
          const cv = document.createElement('canvas'); cv.width = tw; cv.height = th;
          cv.getContext('2d').drawImage(src, 0, 0, tw, th);
          if (src.close) src.close();
          const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.82));
          cv.width = cv.height = 0;
          if (!blob) continue;
          it.thumbUrl = URL.createObjectURL(blob);
          const el = S.listEls.get(it.name);
          if (el) {
            const img = el.querySelector('.thumb img');
            img.onload = () => img.classList.add('loaded');
            img.src = it.thumbUrl;
          }
        } catch (e) {
          console.warn('thumb failed', it.name, e);
          it.decodeError = '浏览器无法解码（文件数据异常）';
          const el = S.listEls.get(it.name);
          if (el) { el.classList.add('bad'); refreshItemSub(it); }
          if (S.active && S.active.name === it.name) renderInfoBar(it);
        }
        await new Promise((r) => setTimeout(r, 0));
      }
    } finally { S.thumbRunning = false; }
  }
  async function decodeImage(file) {
    if (typeof createImageBitmap === 'function') {
      return await createImageBitmap(file);   // 解码失败直接抛出，由调用方提示（不再静默出黑图）
    }
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      if (img.decode) await img.decode(); else await new Promise((res, rej) => { img.onload = res; img.onerror = rej; });
      return img;
    } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }

  /* ---------------------------------------------------------------------
     左侧列表
     --------------------------------------------------------------------- */
  function shortName(name) {
    return name.replace(/\.(webp|jpg|jpeg|png)$/i, '').replace(/\.PHOTOSPHERE/i, '');
  }
  function renderList() {
    const list = $('#list');
    list.innerHTML = '';
    S.listEls.clear();
    S.items.forEach((it) => {
      const el = document.createElement('div');
      el.className = 'item';
      el.dataset.idx = it.idx;
      el.title = it.name;
      el.innerHTML =
        '<div class="thumb"><img loading="lazy" alt=""><span class="tload"></span></div>' +
        '<div class="meta"><div class="nm"></div><div class="sub"></div></div>' +
        '<span class="idx">' + pad3(it.idx) + '</span>';
      $('.nm', el).textContent = shortName(it.name);
      el.addEventListener('click', () => select(it, { center: !!S.points[it.name] }));
      list.appendChild(el);
      S.listEls.set(it.name, el);
      const img = $('.thumb img', el);
      if (it.thumbUrl) { img.onload = () => img.classList.add('loaded'); img.src = it.thumbUrl; }
      refreshItemSub(it);
      el.classList.toggle('active', S.active && S.active.name === it.name);
    });
  }

  function refreshItemSub(it) {
    const el = S.listEls.get(it.name); if (!el) return;
    const sub = $('.sub', el);
    const p = S.points[it.name];
    const badge = it.kind === '360'
      ? '<span class="badge b360">360°</span>'
      : '<span class="badge bn">普通</span>';
    if (it.decodeError) {
      sub.innerHTML = badge + '<span class="badge berr" title="' + escapeHtml(it.decodeError) + '">无法解码</span><span>' + it.w + '×' + it.h + '</span>';
    } else if (p) {
      sub.innerHTML = badge + '<span class="co">' + fmtCoord(p.lat) + ', ' + fmtCoord(p.lng) + '</span>';
    } else {
      sub.innerHTML = badge + '<span class="no">未标注</span><span>·</span><span>' + it.w + '×' + it.h + '</span>';
    }
  }

  function applyFilter() {
    const q = S.q.trim().toLowerCase();
    let visible = 0;
    S.items.forEach((it) => {
      const el = S.listEls.get(it.name); if (!el) return;
      const p = S.points[it.name];
      let ok = true;
      if (S.filter === 'untagged') ok = !p;
      else if (S.filter === 'tagged') ok = !!p;
      else if (S.filter === '360') ok = it.kind === '360';
      else if (S.filter === 'normal') ok = it.kind !== '360';
      if (ok && q) {
        const hay = (it.name + ' ' + (it.model || '') + ' ' + (it.dt || '') + ' ' + it.note).toLowerCase();
        ok = hay.indexOf(q) >= 0;
      }
      el.style.display = ok ? '' : 'none';
      if (ok) visible++;
    });
    let empty = $('#listEmpty');
    if (!visible) {
      if (!empty) {
        empty = document.createElement('div');
        empty.id = 'listEmpty'; empty.className = 'list-empty';
        empty.textContent = '没有符合条件的图片';
        $('#list').appendChild(empty);
      }
    } else if (empty) { empty.remove(); }
  }

  function visibleItems() {
    return S.items.filter((it) => { const el = S.listEls.get(it.name); return el && el.style.display !== 'none'; });
  }

  /* ---------------------------------------------------------------------
     选中 / 预览
     --------------------------------------------------------------------- */
  function select(it, opts) {
    opts = opts || {};
    if (!it) return;
    S.active = it;
    S.listEls.forEach((el, name) => el.classList.toggle('active', name === it.name));
    const cur = S.listEls.get(it.name);
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
    renderInfoBar(it);
    updateGpsCard();
    if (S.map) syncMarkers();
    const p = S.points[it.name];
    if (p && S.map) {
      if (S.base === 'amap' && outOfChina(p.lng, p.lat)) {
        setBase('sat');
        toast('该坐标位于境外，已切换为卫星影像底图');
      }
      const d = disp(p.lat, p.lng);
      if (opts.center && S.map.getZoom() < 14) S.map.setView([d.lat, d.lng], 15, { animate: !opts.instant });
      else if (opts.center || !opts.noPan) S.map.panTo([d.lat, d.lng], { animate: !opts.instant });
    }
    loadMedia(it);
  }

  function renderInfoBar(it) {
    $('#infoName').textContent = it.name;
    $('#infoName').title = it.name;
    const bits = [];
    bits.push(it.w + ' × ' + it.h);
    bits.push('比例 ' + (it.w / it.h).toFixed(3));
    if (it.dt) bits.push('拍摄 ' + fmtDate(it.dt));
    if (it.make || it.model) bits.push(((it.make || '') + ' ' + (it.model || '')).trim());
    $('#infoSub').textContent = bits.join('  ·  ') + '  ·  ' + it.note;

    const chips = [];
    if (it.kind === '360') chips.push('<span class="tag v">360° 等距柱状 · GPano</span>');
    else chips.push('<span class="tag">普通图片 · 仅 EXIF</span>');
    if (it.decodeError) {
      chips.length = 0;
      chips.push('<span class="tag" style="color:#ffb3b3;border-color:rgba(255,107,107,.45);background:rgba(255,107,107,.08)" title="文件数据异常，Chromium 内核无法解码；桌面版工具可以处理">无法解码 · 网页版跳过</span>');
    }
    if (S.points[it.name]) chips.push('<span class="tag g">含 GPS</span>');
    if (it.fmt !== 'jpeg') chips.push('<span class="tag">输出 JPG</span>');
    chips.push('<button class="btn tiny" id="btnDlOne" title="立即生成这张并下载">下载这张</button>');
    $('#infoChips').innerHTML = chips.join('');
    const b = $('#btnDlOne');
    if (b) b.addEventListener('click', () => downloadOne(it));

    const kt = $('#stageKind');
    kt.textContent = it.kind === '360' ? '360° 全景 · ' + it.w + '×' + it.h : '普通图片 · ' + it.w + '×' + it.h;
    kt.className = 'kindtag' + (it.kind === '360' ? ' k360' : '');
    $('#viewSeg').hidden = it.kind !== '360';
    updateViewSeg();
  }

  function updateViewSeg() {
    $$('#viewSeg button').forEach((b) => b.classList.toggle('on', b.dataset.v === S.view));
  }

  function destroyPano() {
    if (S.pano) { try { S.pano.destroy(); } catch (e) { /* ignore */ } S.pano = null; }
  }

  async function ensurePreviewUrl(it) {
    if (it.previewUrl) return it.previewUrl;
    const src = await decodeImage(it.file);
    const max = 1600, sc = Math.min(1, max / Math.max(src.width, src.height));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(src.width * sc)); cv.height = Math.max(1, Math.round(src.height * sc));
    const ctx = cv.getContext('2d'); ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, cv.width, cv.height);
    if (src.close) src.close();
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.86));
    cv.width = cv.height = 0;
    if (!blob) throw new Error('图片过大，浏览器无法缩放预览');
    it.previewUrl = URL.createObjectURL(blob);
    return it.previewUrl;
  }

  async function ensurePanoUrl(it) {
    if (it.panoUrl) return it.panoUrl;
    const src = await decodeImage(it.file);
    const cv = document.createElement('canvas'); cv.width = 4096; cv.height = 2048;
    const ctx = cv.getContext('2d'); ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, 4096, 2048);
    if (src.close) src.close();
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.82));
    cv.width = cv.height = 0;
    if (!blob) throw new Error('图片过大，浏览器无法生成球面预览');
    it.panoUrl = URL.createObjectURL(blob);
    return it.panoUrl;
  }

  function showStageError(msg) {
    destroyPano();
    $('#flatWrap').style.display = 'none';
    const panoWrap = $('#panoWrap');
    panoWrap.hidden = false;
    const mask = $('#panoMask');
    mask.classList.remove('hide');
    mask.textContent = msg;
  }

  function loadMedia(it) {
    const token = ++S.mediaToken;
    destroyPano();
    if (it.decodeError) {
      showStageError('无法在浏览器中解码这张图片（' + it.decodeError + '）。\n请改用桌面版工具处理，或先把它转成 JPG 后重新上传。');
      return;
    }
    const is360 = it.kind === '360';
    const useSphere = is360 && S.view === 'sphere';
    const flatWrap = $('#flatWrap'), panoWrap = $('#panoWrap'), img = $('#flatImg');

    if (useSphere) {
      flatWrap.style.display = 'none';
      panoWrap.hidden = false;
      const mask = $('#panoMask');
      mask.classList.remove('hide');
      mask.textContent = '球面预览载入中…';
      ensurePanoUrl(it).then((url) => {
        if (token !== S.mediaToken) return;
        try {
          S.pano = window.pannellum.viewer('pano', {
            type: 'equirectangular', panorama: url, autoLoad: true, showControls: false,
            hfov: 100, minHfov: 25, maxHfov: 120, backgroundColor: [10, 16, 25],
          });
          S.pano.on('load', () => { if (token === S.mediaToken) mask.classList.add('hide'); });
          S.pano.on('error', (msg) => { mask.textContent = '球面预览载入失败：' + msg; });
        } catch (e) { mask.textContent = '球面预览不可用：' + e.message; }
      }).catch((e) => {
        if (token !== S.mediaToken) return;
        it.decodeError = '浏览器无法解码（文件数据异常）';
        refreshItemSub(it);
        showStageError('无法在浏览器中解码这张图片（' + it.decodeError + '）。请改用桌面版工具处理，或先把它转成 JPG 后重新上传。');
      });
      img.classList.remove('ready');
    } else {
      panoWrap.hidden = true;
      flatWrap.style.display = 'flex';
      img.classList.remove('ready');
      ensurePreviewUrl(it).then((url) => {
        if (token !== S.mediaToken) return;
        img.onload = () => { if (token === S.mediaToken) img.classList.add('ready'); };
        img.onerror = () => { if (token === S.mediaToken) toast('预览加载失败', 'err'); };
        img.src = url;
      }).catch((e) => {
        if (token !== S.mediaToken) return;
        it.decodeError = '浏览器无法解码（文件数据异常）';
        refreshItemSub(it);
        showStageError('无法在浏览器中解码这张图片（' + it.decodeError + '）。请改用桌面版工具处理，或先把它转成 JPG 后重新上传。');
      });
    }
  }

  /* ---------------------------------------------------------------------
     地图
     --------------------------------------------------------------------- */
  const PIN_HTML = '<div class="pin"><span class="pulse"></span><div class="body"></div></div>';
  let pinIcon = null;

  function initMap(startPoint) {
    pinIcon = L.divIcon({ className: '', html: PIN_HTML, iconSize: [30, 32], iconAnchor: [15, 30] });
    S.map = L.map('map', {
      zoomControl: false, attributionControl: true, minZoom: 3, maxZoom: 19, worldCopyJump: true, zoomSnap: 0.5,
    }).setView([34.2, 108.9], 4);
    L.control.zoom({ position: 'bottomright' }).addTo(S.map);
    S.map.createPane('labelsPane');
    S.map.getPane('labelsPane').style.zIndex = 460;
    S.map.getPane('labelsPane').style.pointerEvents = 'none';
    setBase('amap', true);
    if (startPoint) {
      const d = disp(startPoint.lat, startPoint.lng);
      S.map.setView([d.lat, d.lng], 15, { animate: false });
    }
    S.map.on('click', (e) => {
      if (!S.active) { toast('请先在左侧选择一张图片'); return; }
      const w = undisp(e.latlng.lat, e.latlng.lng);
      setActivePoint(w.lat, w.lng);
    });
    S.map.on('mousemove', (e) => {
      const w = undisp(e.latlng.lat, e.latlng.lng);
      $('#cursorInfo').textContent = fmtCoord(w.lat) + ', ' + fmtCoord(w.lng);
    });
    window.addEventListener('resize', () => { if (S.map) S.map.invalidateSize(); });
    syncMarkers();
  }

  function setBase(key, silent) {
    S.base = key;
    if (!S.map) return;
    if (S.tile) { S.map.removeLayer(S.tile); S.tile = null; }
    if (S.labels) { S.map.removeLayer(S.labels); S.labels = null; }
    const cfg = LAYERS[key];
    const opts = { maxZoom: 19, maxNativeZoom: cfg.maxNativeZoom, attribution: cfg.attr };
    if (cfg.subdomains) opts.subdomains = cfg.subdomains;
    S.tile = L.tileLayer(cfg.url, opts).addTo(S.map);
    if (key === 'sat') {
      S.labels = L.tileLayer(SAT_LABELS, { maxZoom: 19, maxNativeZoom: 18, pane: 'labelsPane', opacity: 0.85, attribution: '' }).addTo(S.map);
    }
    $$('#baseSeg button').forEach((b) => b.classList.toggle('on', b.dataset.b === key));
    if (!silent) syncMarkers();
  }

  function syncMarkers() {
    if (!S.map) return;
    const pts = presentPoints();
    for (const [name, m] of Array.from(S.markers.entries())) {
      if (!pts[name]) { S.map.removeLayer(m); S.markers.delete(name); }
    }
    for (const name of Object.keys(pts)) {
      const p = pts[name];
      const d = disp(p.lat, p.lng);
      let m = S.markers.get(name);
      if (!m) {
        m = L.circleMarker([d.lat, d.lng], { radius: 5, color: '#9cc0ff', weight: 1.5, fillColor: '#4c8dff', fillOpacity: 0.95 });
        m.on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          const it = S.byName[name];
          if (it) select(it, { center: true });
        });
        m.addTo(S.map);
        S.markers.set(name, m);
      } else {
        m.setLatLng([d.lat, d.lng]);
      }
      const isActive = S.active && S.active.name === name;
      m.setStyle({ weight: isActive ? 2.5 : 1.5, color: isActive ? '#ffffff' : '#9cc0ff' });
    }
    const ap = pointOf(S.active);
    if (ap) {
      const d = disp(ap.lat, ap.lng);
      if (!S.activeMarker) {
        S.activeMarker = L.marker([d.lat, d.lng], { icon: pinIcon, draggable: true, zIndexOffset: 1000 }).addTo(S.map);
        S.activeMarker.on('dragend', () => {
          const ll = S.activeMarker.getLatLng();
          const w = undisp(ll.lat, ll.lng);
          setActivePoint(w.lat, w.lng, { fromDrag: true });
        });
      } else {
        S.activeMarker.setLatLng([d.lat, d.lng]);
        if (!S.map.hasLayer(S.activeMarker)) S.activeMarker.addTo(S.map);
      }
    } else if (S.activeMarker) {
      S.map.removeLayer(S.activeMarker);
    }
  }

  /* ---------------------------------------------------------------------
     打点逻辑
     --------------------------------------------------------------------- */
  function setActivePoint(lat, lng, opts) {
    opts = opts || {};
    const it = S.active; if (!it) return;
    lat = Number(lat); lng = Number(lng);
    if (!isFinite(lat) || !isFinite(lng)) { toast('坐标无效', 'err'); return; }
    lat = clamp(lat, -90, 90);
    lng = ((((lng + 180) % 360) + 360) % 360) - 180;
    lat = Math.round(lat * 1e7) / 1e7; lng = Math.round(lng * 1e7) / 1e7;
    const prev = S.points[it.name] || {};
    const p = { lat: lat, lng: lng };
    if (prev.alt != null) p.alt = prev.alt;
    if (prev.heading != null) p.heading = prev.heading;
    S.points[it.name] = p;
    afterPointChange(it, opts);
  }

  function afterPointChange(it, opts) {
    updateGpsCard();
    refreshItemSub(it);
    refreshCounts();
    applyFilter();
    syncMarkers();
    renderInfoBar(it);
    scheduleSave();
    if (S.autoNext && !(opts && (opts.fromInput || opts.silent || opts.fromDrag))) {
      setTimeout(() => { if (S.active === it) gotoNextUntagged(true); }, 240);
    }
  }

  function clearActivePoint() {
    const it = S.active; if (!it) return;
    if (!S.points[it.name]) return;
    delete S.points[it.name];
    afterPointChange(it, { silent: true });
    toast('已清除该图片的坐标');
  }

  function gotoNextUntagged(onlyAfter) {
    const n = S.items.length; if (!n) return false;
    const start = S.active ? S.items.indexOf(S.active) : -1;
    for (let k = 1; k <= n; k++) {
      const it = S.items[(start + k + n) % n];
      if (it === S.active) continue;
      if (!S.points[it.name]) {
        const vis = visibleItems();
        if (vis.indexOf(it) < 0) {
          S.filter = 'all'; S.q = ''; $('#search').value = ''; $('#searchClear').hidden = true;
          syncChips(); applyFilter();
        }
        select(it, { center: false, instant: true });
        return true;
      }
    }
    if (!onlyAfter) toast('所有图片都已标注完成，可以点击「下载处理后的图片」了', 'ok', 3000);
    return false;
  }

  /* ---------------------------------------------------------------------
     GPS 卡片
     --------------------------------------------------------------------- */
  function updateGpsCard() {
    const it = S.active;
    const p = pointOf(it);
    const lat = $('#inLat'), lng = $('#inLng'), alt = $('#inAlt'), hd = $('#inHeading');
    [lat, lng, alt, hd].forEach((el) => el.classList.remove('dirty'));
    if (!it) {
      lat.value = lng.value = alt.value = hd.value = '';
      $('#gpsPill').className = 'pill'; $('#gpsPill').textContent = '未标注';
      $('#dmsLine').textContent = '尚未打点';
      $('#btnClear').disabled = true; $('#btnCopy').disabled = true;
      return;
    }
    const is360 = it.kind === '360';
    hd.disabled = !is360;
    hd.placeholder = is360 ? '—' : '仅 360 全景可用';
    if (p) {
      lat.value = fmtCoord(p.lat, 7); lng.value = fmtCoord(p.lng, 7);
      alt.value = p.alt != null ? p.alt : '';
      hd.value = p.heading != null ? p.heading : '';
      $('#gpsPill').className = 'pill on'; $('#gpsPill').textContent = '已标注';
      $('#dmsLine').textContent = dms(p.lat, 'N', 'S') + '  ' + dms(p.lng, 'E', 'W') + '  ·  WGS-84';
    } else {
      lat.value = lng.value = alt.value = hd.value = '';
      $('#gpsPill').className = 'pill'; $('#gpsPill').textContent = '未标注';
      $('#dmsLine').textContent = '尚未打点 —— 在右侧地图单击即可';
    }
    $('#btnClear').disabled = !p;
    $('#btnCopy').disabled = !p;
  }

  function applyInputs(opts) {
    const it = S.active; if (!it) return false;
    let latS = $('#inLat').value.trim(), lngS = $('#inLng').value.trim();
    const altS = $('#inAlt').value.trim(), hdS = $('#inHeading').value.trim();

    if (latS && /[\s,，;；]/.test(latS)) {
      const parts = latS.split(/[\s,，;；]+/).filter(Boolean);
      if (parts.length >= 2) { latS = parts[0]; lngS = parts[1]; $('#inLng').value = lngS; }
    }
    if (!latS || !lngS) {
      if (!latS && !lngS) { clearActivePoint(); return true; }
      toast('纬度和经度都需要填写', 'err'); return false;
    }
    const lat = Number(latS), lng = Number(lngS);
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      toast('坐标格式或范围不正确（纬度 ±90，经度 ±180）', 'err'); return false;
    }
    const p = { lat: Math.round(lat * 1e7) / 1e7, lng: Math.round(lng * 1e7) / 1e7 };
    if (altS !== '') { if (isFinite(Number(altS))) p.alt = Number(altS); else { toast('海拔需为数字', 'err'); return false; } }
    if (it.kind === '360' && hdS !== '') { if (isFinite(Number(hdS))) p.heading = Number(hdS); else { toast('朝向需为数字（度）', 'err'); return false; } }
    S.points[it.name] = p;
    afterPointChange(it, Object.assign({ fromInput: true }, opts));
    if (S.map) {
      let d = disp(p.lat, p.lng);
      if (S.base === 'amap' && outOfChina(p.lng, p.lat)) { setBase('sat'); d = disp(p.lat, p.lng); }
      if (S.map.getZoom() < 14) S.map.setView([d.lat, d.lng], 15, { animate: false });
      else S.map.panTo([d.lat, d.lng], { animate: true });
    }
    return true;
  }

  /* ---------------------------------------------------------------------
     计数 / 进度
     --------------------------------------------------------------------- */
  function refreshCounts() {
    const total = S.items.length;
    const tagged = S.items.filter((it) => S.points[it.name]).length;
    const n360 = S.items.filter((it) => it.kind === '360').length;
    $('#progText').textContent = '已标注 ' + tagged + ' / ' + total;
    $('#progSub').textContent = '360° 全景 ' + n360 + ' · 普通图片 ' + (total - n360);
    $('#progBar').style.width = total ? (tagged / total * 100).toFixed(1) + '%' : '0%';
    $('#cAll').textContent = total;
    $('#cUntagged').textContent = total - tagged;
    $('#cTagged').textContent = tagged;
    $('#c360').textContent = n360;
    $('#cNormal').textContent = total - n360;
  }
  function syncChips() {
    $$('#chips .chip').forEach((c) => c.classList.toggle('on', c.dataset.f === S.filter));
  }

  /* ---------------------------------------------------------------------
     弹窗
     --------------------------------------------------------------------- */
  const modalMask = $('#modalMask');
  const ICON_DL = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 3v11m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_OK = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M5 12.5l4.2 4.2L19 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_ERR = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 7v6m0 4h.01M12 3l9.5 17h-19L12 3z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function openModal(html) {
    $('#modalIco').className = 'modal-ico' + (html.icoClass ? ' ' + html.icoClass : '');
    $('#modalIco').innerHTML = html.ico || ICON_DL;
    $('#modalTitle').textContent = html.title || '';
    $('#modalDesc').textContent = html.desc || '';
    $('#modalBody').innerHTML = html.body || '';
    $('#modalFoot').innerHTML = html.foot || '';
    $('#modalClose').hidden = html.closable === false;
    S.modalBusy = !!html.busy;
    modalMask.hidden = false;
  }
  function closeModal() {
    if (S.modalBusy) return;
    modalMask.hidden = true;
  }
  function modalIsOpen() { return !modalMask.hidden; }

  /* ---------------------------------------------------------------------
     生成输出（单张 / 批量）
     --------------------------------------------------------------------- */
  async function encodeCanvasJpeg(it) {
    let src;
    try { src = await decodeImage(it.file); }
    catch (e) { throw new Error('浏览器无法解码此图片（文件数据异常或格式不受支持）'); }
    const cv = document.createElement('canvas');
    cv.width = it.w; cv.height = it.h;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, it.w, it.h);
    ctx.drawImage(src, 0, 0, it.w, it.h);
    if (src.close) src.close();
    let blob = null;
    try { blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.93)); } catch (e) { blob = null; }
    cv.width = cv.height = 0;
    if (!blob) throw new Error('图片尺寸超出浏览器画布上限，无法编码（建议桌面版 Chrome / Edge）');
    return new Uint8Array(await blob.arrayBuffer());
  }

  async function buildOne(it, point) {
    const t0 = performance.now();
    const pt = core.normalizePoint(point);
    let jpegBytes = null;
    if (it.fmt !== 'jpeg') jpegBytes = await encodeCanvasJpeg(it);
    const outBytes = core.produceOutput(it, pt, jpegBytes);
    const verify = core.verifyOutput(outBytes, it, pt);
    const blob = new Blob([outBytes], { type: 'image/jpeg' });
    return { id: it.id, name: it.out, srcName: it.name, kind: it.kind, blob, verify, bytes: outBytes.length, point: pt, ms: Math.round(performance.now() - t0) };
  }

  function cacheSig(it, pt) {
    return it.id + '|' + it.w + 'x' + it.h + '|' + it.fmt + '|' + JSON.stringify(pt || null);
  }

  async function downloadOne(it) {
    if (S.modalBusy) return;
    const pt = core.normalizePoint(S.points[it.name]);
    const sig = cacheSig(it, pt);
    const cached = S.outCache.get(it.id);
    if (cached && cached.sig === sig) {
      triggerDownload(URL.createObjectURL(cached.blob), cached.name);
      toast('已开始下载：' + cached.name, 'ok');
      return;
    }
    toast('正在生成 ' + it.out + ' …');
    try {
      const rec = await buildOne(it, pt);
      rec.sig = sig;
      S.outCache.set(it.id, rec);
      triggerDownload(URL.createObjectURL(rec.blob), rec.name);
      toast('已开始下载：' + rec.name + (rec.verify.ok ? '' : '（校验有异常）'), rec.verify.ok ? 'ok' : 'err');
    } catch (e) {
      toast('生成失败：' + (e.message || e), 'err', 4000);
    }
  }

  /* ---------------------------------------------------------------------
     批量处理 + 下载弹窗
     --------------------------------------------------------------------- */
  function openDownloadConfirm() {
    const total = S.items.length;
    if (!total) return;
    const tagged = S.items.filter((it) => S.points[it.name]).length;
    const n360 = S.items.filter((it) => it.kind === '360').length;
    const untagged = total - tagged;
    const body =
      '<div class="sum-grid">' +
      '<div class="sum-cell"><b>' + total + '</b><span>图片总数</span></div>' +
      '<div class="sum-cell g"><b>' + tagged + '</b><span>已标注 GPS</span></div>' +
      '<div class="sum-cell' + (untagged ? ' w' : '') + '"><b>' + untagged + '</b><span>尚无 GPS</span></div>' +
      '<div class="sum-cell"><b>' + n360 + '</b><span>360° 全景</span></div>' +
      '</div>' +
      '<ul class="notes">' +
      '<li><b>360° 全景（2:1，' + n360 + ' 张）</b>：写入 GPano 全景 XMP（UsePanoramaViewer / ProjectionType=equirectangular / 裁剪区与全景尺寸），相册、Facebook、VR 全景播放器可直接识别成可旋转的 360°；WebP / PNG 源会转为全分辨率 JPG（质量 93），JPG 源只做无损注入、画面不动。</li>' +
      '<li><b>普通图片（' + (total - n360) + ' 张）</b>：只写 EXIF（相机、拍摄时间、GPS），不附加任何全景标记；JPG 无损，WebP / PNG 转 JPG。</li>' +
      '<li><b>GPS</b>：以 WGS-84 写入 EXIF GPS（度分秒、南北纬 / 东西经、海拔、UTC 时间与日期）。</li>' +
      (untagged ? '<li>尚未标注的 ' + untagged + ' 张也会照常输出，但不含 GPS；关闭后再打点并重新点击「下载处理后的图片」，只会重算有变化的图片。</li>' : '') +
      '<li>全部在浏览器本地完成，结束后会逐张回读校验，再打包成 ZIP 供你保存。</li>' +
      '</ul>';
    openModal({
      title: '下载处理后的图片',
      desc: '将写入 EXIF / 全景信息 / GPS，并逐张回读校验',
      body: body,
      foot: '<button class="btn ghost" id="mCancel">取消</button><button class="btn primary" id="mGo">开始处理</button>',
      closable: true,
    });
    $('#mCancel').addEventListener('click', closeModal);
    $('#mGo').addEventListener('click', runExport);
  }

  function setLog(logEl, lines) {
    logEl.textContent = lines.join('\n');
    logEl.scrollTop = logEl.scrollHeight;
  }

  async function runExport() {
    S.modalBusy = true;
    $('#modalClose').hidden = true;
    const total = S.items.length;
    $('#modalBody').innerHTML =
      '<div class="mbar"><i id="mBar" style="width:0%"></i></div>' +
      '<div class="mlog" id="mLog">准备处理 ' + total + ' 张图片…</div>' +
      '<div class="muted-line" id="mStage"></div>';
    $('#modalFoot').innerHTML = '<button class="btn ghost" disabled><span class="spinner"></span>&nbsp;正在处理…</button>';
    const logLines = [];
    const log = $('#mLog'), bar = $('#mBar');
    const pts = presentPoints();
    const results = [];
    let written = 0, cachedN = 0, failed = 0, verifyOk = 0, withGps = 0;

    for (let i = 0; i < S.items.length; i++) {
      const it = S.items[i];
      const pt = core.normalizePoint(pts[it.name] || null);
      const sig = cacheSig(it, pt);
      const cached = S.outCache.get(it.id);
      try {
        let rec;
        if (cached && cached.sig === sig) {
          rec = cached; rec._new = false; cachedN++;
          logLines.push('[' + (i + 1) + '/' + total + '] ' + it.out + ' — 复用上次结果');
        } else {
          rec = await buildOne(it, pt);
          rec.sig = sig; rec._new = true;
          S.outCache.set(it.id, rec);
          logLines.push('[' + (i + 1) + '/' + total + '] ' + it.out + ' — ' + (it.fmt === 'jpeg' ? '无损注入' : '转码 JPG') + ' ' + (rec.ms / 1000).toFixed(1) + 's');
        }
        results.push(rec);
        if (rec._new) written++;
        if (rec.point) withGps++;
        if (rec.verify.ok) verifyOk++;
      } catch (e) {
        failed++;
        results.push({ id: it.id, name: it.out, srcName: it.name, kind: it.kind, error: (e && e.message) || String(e), verify: { ok: false, problems: [] } });
        logLines.push('[' + (i + 1) + '/' + total + '] ' + it.out + ' — 失败：' + ((e && e.message) || e));
      }
      if (logLines.length > 80) logLines.shift();
      setLog(log, logLines);
      bar.style.width = ((i + 1) / total * 100).toFixed(1) + '%';
      $('#mStage').textContent = '已处理 ' + (i + 1) + ' / ' + total + '（新生成 ' + written + '，复用 ' + cachedN + (failed ? '，失败 ' + failed : '') + '）';
      await new Promise((r) => setTimeout(r, 0));
    }

    S.lastResults = results;
    S.modalBusy = false;
    showExportResult(results, { total: total, written: written, cached: cachedN, failed: failed, verifyOk: verifyOk, withGps: withGps });
  }

  function showExportResult(results, stat) {
    const okOnes = results.filter((r) => !r.error);
    const totalBytes = okOnes.reduce((s, r) => s + r.bytes, 0);
    const badGen = okOnes.length - stat.verifyOk;
    const verOk = badGen === 0;
    let verText;
    if (badGen === 0 && stat.failed === 0) verText = '回读校验通过：' + stat.verifyOk + ' / ' + okOnes.length + ' 张的 EXIF、GPS、GPano 全景信息全部正确';
    else if (badGen === 0) verText = '回读校验通过：已生成的 ' + okOnes.length + ' 张全部正确（另有 ' + stat.failed + ' 张无法生成，见下方明细）';
    else verText = '回读校验：通过 ' + stat.verifyOk + ' / ' + okOnes.length + ' 张，异常 ' + badGen + ' 张（明细见下方）';
    const rows = results.map((r, i) => {
      if (r.error) {
        return '<div class="file-row"><span class="fn" title="' + escapeHtml(r.name) + '">' + escapeHtml(r.name) + '</span>' +
          '<span class="fk ' + (r.kind === '360' ? 'k360' : 'kn') + '">' + (r.kind === '360' ? '360°' : '普通') + '</span>' +
          '<span class="vv bad">失败</span></div>';
      }
      return '<div class="file-row"><span class="fn" title="' + escapeHtml(r.name) + '">' + escapeHtml(r.name) + '</span>' +
        '<span class="fk ' + (r.kind === '360' ? 'k360' : 'kn') + '">' + (r.kind === '360' ? '360°' : '普通') + '</span>' +
        '<span class="fs">' + fmtBytes(r.bytes) + '</span>' +
        '<span class="vv' + (r.verify.ok ? '' : ' bad') + '" title="' + escapeHtml((r.verify.problems || []).join('；')) + '">' + (r.verify.ok ? '校验通过' : '校验异常') + '</span>' +
        '<button class="dl" data-i="' + i + '">下载</button></div>';
    }).join('');

    const body =
      '<div class="sum-grid">' +
      '<div class="sum-cell g"><b>' + okOnes.length + '</b><span>已生成</span></div>' +
      '<div class="sum-cell"><b>' + stat.withGps + '</b><span>含 GPS</span></div>' +
      '<div class="sum-cell' + ((stat.total - stat.withGps) ? ' w' : '') + '"><b>' + (stat.total - stat.withGps) + '</b><span>无 GPS</span></div>' +
      '<div class="sum-cell' + (stat.failed ? ' w' : '') + '"><b>' + stat.failed + '</b><span>失败</span></div>' +
      '</div>' +
      '<div class="verline' + (verOk ? '' : ' bad') + '">' + verText + '</div>' +
      '<div class="files" id="filesBox">' + rows + '</div>' +
      '<div class="muted-line">' + (stat.total - stat.withGps ? '还有 ' + (stat.total - stat.withGps) + ' 张没有 GPS（照常输出）。关闭本窗口补标后再下载，只会重算有变化的图片。' : '全部图片均已带 GPS。') + '</div>';

    openModal({
      title: '处理完成，可以下载了', desc: '共 ' + okOnes.length + ' 张 · 合计 ' + fmtBytes(totalBytes) + ' · 打包为 ZIP',
      ico: ICON_OK, icoClass: 'ok', body: body, closable: true,
      foot: '<button class="btn ghost" id="mClose2">关闭</button>' +
        '<button class="btn primary big-dl" id="mZip" style="width:auto;padding:0 22px">' +
        '<svg viewBox="0 0 24 24" width="17" height="17"><path d="M12 3v11m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
        ' 下载 ZIP（' + fmtBytes(totalBytes) + '）</button>',
    });
    $('#mClose2').addEventListener('click', closeModal);
    $('#mZip').addEventListener('click', () => downloadZip(okOnes, stat));
    $$('#filesBox .dl').forEach((btn) => {
      btn.addEventListener('click', () => {
        const r = results[+btn.dataset.i];
        if (!r || !r.blob) return;
        const url = URL.createObjectURL(r.blob);
        triggerDownload(url, r.name);
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        toast('已开始下载：' + r.name, 'ok');
      });
    });
  }

  async function downloadZip(results, stat) {
    if (S.zipBusy) return;
    const btn = $('#mZip');
    if (!results.length) { toast('没有可下载的文件', 'err'); return; }
    S.zipBusy = true;
    const oldHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>&nbsp;正在打包 0%';
    try {
      const zip = new JSZip();
      results.forEach((r) => zip.file(r.name, r.blob));
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (meta) => {
        const pct = Math.min(100, Math.round(meta.percent));
        if (btn.isConnected) btn.innerHTML = '<span class="spinner"></span>&nbsp;正在打包 ' + pct + '%';
      });
      const url = URL.createObjectURL(blob);
      const fname = 'pano-geotagged_' + nowStamp() + '.zip';
      triggerDownload(url, fname);
      setTimeout(() => URL.revokeObjectURL(url), 120000);
      toast('已开始下载 ' + fname + '（' + fmtBytes(blob.size) + '）', 'ok', 3500);
      if (btn.isConnected) { btn.disabled = false; btn.innerHTML = oldHtml; }
    } catch (e) {
      toast('打包失败：' + (e.message || e), 'err', 4200);
      if (btn.isConnected) { btn.disabled = false; btn.innerHTML = oldHtml; }
    } finally { S.zipBusy = false; }
  }

  /* ---------------------------------------------------------------------
     坐标导出 / 导入
     --------------------------------------------------------------------- */
  function exportPoints() {
    const pts = presentPoints();
    const blob = new Blob([JSON.stringify(pts, null, 1)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    triggerDownload(url, 'gps_' + nowStamp() + '.json');
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast('已导出 ' + Object.keys(pts).length + ' 个坐标', 'ok');
  }

  async function importPointsFile(file) {
    try {
      const data = JSON.parse(await file.text());
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('格式不正确，应为 { "文件名": {"lat":..,"lng":..} }');
      const clean = {}; let skipped = 0;
      Object.keys(data).forEach((name) => {
        if (!S.byName[name]) { skipped++; return; }
        const np = core.normalizePoint(data[name]);
        if (!np) { skipped++; return; }
        clean[name] = np;
      });
      const n = Object.keys(clean).length;
      if (!n) { toast('文件中没有与当前列表匹配的坐标', 'err'); return; }
      if (!confirm('导入 ' + n + ' 个坐标' + (skipped ? '（忽略 ' + skipped + ' 个不匹配 / 无效项）' : '') + '？\n将覆盖这些图片当前的坐标。')) return;
      Object.keys(clean).forEach((name) => { S.points[name] = clean[name]; });
      S.items.forEach((it) => refreshItemSub(it));
      refreshCounts(); applyFilter(); updateGpsCard(); syncMarkers(); renderInfoBar(S.active);
      scheduleSave();
      toast('已导入 ' + n + ' 个坐标', 'ok');
    } catch (err) {
      toast('导入失败：' + (err.message || err), 'err', 3600);
    }
  }

  /* ---------------------------------------------------------------------
     事件绑定
     --------------------------------------------------------------------- */
  function bindUI() {
    // 选择文件
    const pick = () => $('#filePick').click();
    const pickDir = () => $('#fileDir').click();
    $('#btnPickLanding').addEventListener('click', pick);
    $('#btnPickDirLanding').addEventListener('click', pickDir);
    $('#btnAdd').addEventListener('click', pick);
    $('#filePick').addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []); e.target.value = '';
      if (files.length) await addFiles(files);
    });
    $('#fileDir').addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []); e.target.value = '';
      if (files.length) await addFiles(files);
    });
    $('#btnClearAll').addEventListener('click', clearAll);

    // 拖拽
    const overlay = $('#dropOverlay'), drop = $('#drop');
    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0;
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); dragDepth++;
      if (!S.modalBusy) { overlay.hidden = false; if (drop) drop.classList.add('drag'); }
    });
    window.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    window.addEventListener('dragleave', () => {
      if (dragDepth <= 0) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) { overlay.hidden = true; if (drop) drop.classList.remove('drag'); }
    });
    window.addEventListener('blur', () => { dragDepth = 0; overlay.hidden = true; if (drop) drop.classList.remove('drag'); });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); dragDepth = 0; overlay.hidden = true; if (drop) drop.classList.remove('drag');
      if (S.modalBusy) return;
      if (e.dataTransfer.files && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
    });

    // 过滤
    $$('#chips .chip').forEach((c) => c.addEventListener('click', () => {
      S.filter = c.dataset.f; syncChips(); applyFilter();
    }));
    // 搜索
    const search = $('#search');
    search.addEventListener('input', () => {
      S.q = search.value; $('#searchClear').hidden = !S.q; applyFilter();
    });
    $('#searchClear').addEventListener('click', () => {
      S.q = ''; search.value = ''; $('#searchClear').hidden = true; applyFilter(); search.focus();
    });
    // 自动下一张
    const an = $('#autoNext');
    an.addEventListener('change', () => { S.autoNext = an.checked; });
    $('#btnJump').addEventListener('click', () => gotoNextUntagged(false));

    // 预览模式
    $$('#viewSeg button').forEach((b) => b.addEventListener('click', () => {
      S.view = b.dataset.v; updateViewSeg();
      if (S.active) loadMedia(S.active);
    }));

    // 底图
    $$('#baseSeg button').forEach((b) => b.addEventListener('click', () => {
      if (S.base === b.dataset.b) return;
      setBase(b.dataset.b);
      const p = pointOf(S.active);
      if (p && S.map) { const d = disp(p.lat, p.lng); S.map.panTo([d.lat, d.lng]); }
    }));

    // GPS 输入
    ['inLat', 'inLng', 'inAlt', 'inHeading'].forEach((id) => {
      const el = $('#' + id);
      el.addEventListener('input', () => el.classList.add('dirty'));
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyInputs(); el.blur(); } });
    });
    $('#btnApplyCoord').addEventListener('click', () => applyInputs());
    $('#btnClear').addEventListener('click', clearActivePoint);

    $('#btnReuse').addEventListener('click', () => {
      const it = S.active; if (!it) return;
      const i = S.items.indexOf(it);
      let src = null;
      for (let k = i - 1; k >= 0; k--) { if (S.points[S.items[k].name]) { src = S.items[k]; break; } }
      if (!src) src = S.items.find((x) => S.points[x.name] && x.name !== it.name) || null;
      if (!src) { toast('还没有任何已标注的图片'); return; }
      const p = S.points[src.name];
      const np = { lat: p.lat, lng: p.lng };
      if (p.alt != null) np.alt = p.alt;
      if (it.kind === '360' && p.heading != null) np.heading = p.heading;
      S.points[it.name] = np;
      afterPointChange(it, {});
      toast('已复用「' + shortName(src.name).slice(0, 22) + '」的坐标');
    });

    $('#btnCopy').addEventListener('click', async () => {
      const p = pointOf(S.active); if (!p) return;
      const txt = fmtCoord(p.lat, 7) + ', ' + fmtCoord(p.lng, 7);
      try { await navigator.clipboard.writeText(txt); toast('已复制：' + txt, 'ok'); }
      catch (e) { toast('复制失败，请手动选择输入框内容', 'err'); }
    });

    // 动作按钮
    $('#btnDownload').addEventListener('click', openDownloadConfirm);
    $('#btnExport').addEventListener('click', exportPoints);
    $('#btnImport').addEventListener('click', () => $('#fileImport').click());
    $('#fileImport').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0]; e.target.value = '';
      if (f) await importPointsFile(f);
    });

    // 弹窗
    $('#modalClose').addEventListener('click', closeModal);
    modalMask.addEventListener('mousedown', (e) => { if (e.target === modalMask && !S.modalBusy) closeModal(); });

    // 键盘
    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName || '').toLowerCase();
      const typing = tag === 'input' || tag === 'textarea';
      if (e.key === 'Escape') {
        if (modalIsOpen() && !S.modalBusy) closeModal();
        else if (typing) e.target.blur();
        return;
      }
      if (typing || modalIsOpen() || !S.items.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'j' || e.key === 'k') {
        e.preventDefault();
        const list = visibleItems(); if (!list.length) return;
        const i = list.indexOf(S.active);
        let ni = i + ((e.key === 'ArrowDown' || e.key === 'j') ? 1 : -1);
        if (ni < 0) ni = list.length - 1; if (ni >= list.length) ni = 0;
        select(list[ni], { center: !!S.points[list[ni].name] });
      } else if (e.key === 'n' || e.key === 'N') {
        e.preventDefault(); gotoNextUntagged(false);
      }
    });
  }

  /* ---------------------------------------------------------------------
     启动
     --------------------------------------------------------------------- */
  function boot() {
    S.points = loadLocalPoints();
    bindUI();
    refreshLayout();
  }
  document.addEventListener('DOMContentLoaded', boot);
})();
