/* ==========================================================================
   全景打点台 · app.js
   ========================================================================== */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const pad3 = (n) => String(n).padStart(3, '0');
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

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
    items: [], byName: {}, points: {}, active: null,
    filter: 'all', q: '',
    base: 'amap', view: 'sphere', autoNext: true,
    map: null, tile: null, labels: null, markers: new Map(), activeMarker: null,
    pano: null, mediaToken: 0, modalBusy: false, pollTimer: null, saveTimer: null,
    listEls: new Map(),
  };

  const LAYERS = {
    amap: {
      url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
      subdomains: '1234', maxNativeZoom: 18, gcj: true,
      attr: '底图 &copy; 高德地图',
    },
    sat: {
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      subdomains: '', maxNativeZoom: 18, gcj: false,
      attr: '影像 &copy; Esri, Maxar, Earthstar Geographics',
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
    toast._t = setTimeout(() => { el.hidden = true; }, ms || 2200);
  }
  function fmtCoord(v, digits) { return Number(v).toFixed(digits == null ? 6 : digits); }
  function dms(v, pos, neg) {
    const a = Math.abs(v), d = Math.floor(a), mf = (a - d) * 60, m = Math.floor(mf), s = (mf - m) * 60;
    return (v >= 0 ? pos : neg) + ' ' + d + '°' + String(m).padStart(2, '0') + '′' + s.toFixed(2).padStart(5, '0') + '″';
  }
  function fmtDate(dt) { return (dt || '').replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3'); }
  function disp(lat, lng) {
    if (LAYERS[S.base].gcj) { const g = wgs2gcj(lng, lat); return { lat: g[1], lng: g[0] }; }
    return { lat: lat, lng: lng };
  }
  function undisp(dlat, dlng) {
    if (LAYERS[S.base].gcj) { const w = gcj2wgs(dlng, dlat); return { lat: w[1], lng: w[0] }; }
    return { lat: dlat, lng: dlng };
  }
  function pointOf(item) { return item ? S.points[item.name] : null; }
  function taggedCount() { return Object.keys(S.points).length; }

  /* ---------------------------------------------------------------------
     启动
     --------------------------------------------------------------------- */
  async function boot() {
    try {
      const res = await fetch('/api/bootstrap', { cache: 'no-store' });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'bootstrap failed');
      S.items = data.items || [];
      S.points = data.points || {};
      S.items.forEach((it) => { S.byName[it.name] = it; });
      buildList();
      initMap();
      bindUI();
      refreshCounts();
      if (!S.items.length) {
        $('#stageEmpty').classList.add('show');
        $('#progSub').textContent = '未在「未处理」目录中发现图片';
        return;
      }
      const firstUntagged = S.items.find((it) => !S.points[it.name]);
      select(firstUntagged || S.items[0], { center: !!S.points[(firstUntagged || S.items[0]).name], instant: true });
      updateSaveHint('已从本地读取进度');
    } catch (e) {
      console.error(e);
      $('#progSub').textContent = '载入失败：' + e.message;
      toast('载入失败：' + e.message, 'err', 4000);
    }
  }

  /* ---------------------------------------------------------------------
     左侧列表
     --------------------------------------------------------------------- */
  function buildList() {
    const list = $('#list');
    list.innerHTML = '';
    S.listEls.clear();
    S.items.forEach((it) => {
      const el = document.createElement('div');
      el.className = 'item';
      el.dataset.idx = it.idx;
      el.title = it.name;
      el.innerHTML =
        '<div class="thumb"><img loading="lazy" alt="" src="/thumbs/' + pad3(it.idx) + '.jpg"></div>' +
        '<div class="meta"><div class="nm"></div><div class="sub"></div></div>' +
        '<span class="idx">' + pad3(it.idx) + '</span>';
      $('.nm', el).textContent = shortName(it.name);
      el.addEventListener('click', () => select(it, { center: !!S.points[it.name] }));
      list.appendChild(el);
      S.listEls.set(it.idx, el);
      refreshItemSub(it);
    });
    applyFilter();
  }

  function shortName(name) {
    return name.replace(/\.(webp|jpg|jpeg)$/i, '').replace(/\.PHOTOSPHERE/i, '');
  }

  function refreshItemSub(it) {
    const el = S.listEls.get(it.idx);
    if (!el) return;
    const sub = $('.sub', el);
    const p = S.points[it.name];
    const badge = it.kind === '360'
      ? '<span class="badge b360">360°</span>'
      : '<span class="badge bn">普通</span>';
    if (p) {
      sub.innerHTML = badge + '<span class="co">' + fmtCoord(p.lat) + ', ' + fmtCoord(p.lng) + '</span>';
    } else {
      sub.innerHTML = badge + '<span class="no">未标注</span><span>·</span><span>' + it.w + '×' + it.h + '</span>';
    }
  }

  function applyFilter() {
    const q = S.q.trim().toLowerCase();
    let visible = 0;
    S.items.forEach((it) => {
      const el = S.listEls.get(it.idx);
      if (!el) return;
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
        empty.id = 'listEmpty';
        empty.className = 'list-empty';
        empty.textContent = '没有符合条件的图片';
        $('#list').appendChild(empty);
      }
    } else if (empty) { empty.remove(); }
  }

  /* ---------------------------------------------------------------------
     选中 / 预览
     --------------------------------------------------------------------- */
  function select(it, opts) {
    opts = opts || {};
    if (!it) return;
    S.active = it;
    S.listEls.forEach((el, idx) => el.classList.toggle('active', idx === it.idx));
    const cur = S.listEls.get(it.idx);
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
    renderInfoBar(it);
    updateGpsCard();
    syncMarkers();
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
    const ratio = (it.w / it.h).toFixed(3);
    bits.push('比例 ' + ratio);
    if (it.dt) bits.push('拍摄 ' + fmtDate(it.dt));
    if (it.make || it.model) bits.push(((it.make || '') + ' ' + (it.model || '')).trim());
    $('#infoSub').textContent = bits.join('  ·  ') + '  ·  ' + it.note;

    const chips = [];
    if (it.kind === '360') chips.push('<span class="tag v">360° 等距柱状 · GPano</span>');
    else chips.push('<span class="tag">普通图片 · 仅 EXIF</span>');
    if (S.points[it.name]) chips.push('<span class="tag g">已写入 GPS</span>');
    if (it.ext === '.webp') chips.push('<span class="tag">输出 JPG</span>');
    $('#infoChips').innerHTML = chips.join('');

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

  function loadMedia(it) {
    const token = ++S.mediaToken;
    destroyPano();
    const is360 = it.kind === '360';
    const useSphere = is360 && S.view === 'sphere';
    const flatWrap = $('#flatWrap'), panoWrap = $('#panoWrap'), img = $('#flatImg');

    if (useSphere) {
      flatWrap.style.display = 'none';
      panoWrap.hidden = false;
      const mask = $('#panoMask');
      mask.classList.remove('hide');
      mask.textContent = '球面预览载入中…';
      requestAnimationFrame(() => {
        if (token !== S.mediaToken) return;
        try {
          S.pano = window.pannellum.viewer('pano', {
            type: 'equirectangular',
            panorama: '/pano/' + pad3(it.idx) + '.jpg',
            autoLoad: true,
            showControls: false,
            hfov: 100, minHfov: 25, maxHfov: 120,
            backgroundColor: [10, 16, 25],
          });
          S.pano.on('load', () => { if (token === S.mediaToken) mask.classList.add('hide'); });
          S.pano.on('error', (msg) => { mask.textContent = '球面预览载入失败：' + msg; });
        } catch (e) {
          mask.textContent = '球面预览不可用：' + e.message;
        }
      });
      img.classList.remove('ready');
    } else {
      panoWrap.hidden = true;
      flatWrap.style.display = 'flex';
      img.classList.remove('ready');
      img.onload = () => { if (token === S.mediaToken) img.classList.add('ready'); };
      img.onerror = () => { if (token === S.mediaToken) img.classList.remove('ready'); };
      img.src = '/preview/' + pad3(it.idx) + '.jpg';
    }
  }

  /* ---------------------------------------------------------------------
     地图
     --------------------------------------------------------------------- */
  const PIN_HTML = '<div class="pin"><span class="pulse"></span><div class="body"></div></div>';
  let pinIcon = null;

  function initMap() {
    pinIcon = L.divIcon({ className: '', html: PIN_HTML, iconSize: [30, 32], iconAnchor: [15, 30] });
    S.map = L.map('map', {
      zoomControl: false, attributionControl: true, minZoom: 3, maxZoom: 19, worldCopyJump: true, zoomSnap: 0.5,
    }).setView([34.2, 108.9], 4);
    L.control.zoom({ position: 'bottomright' }).addTo(S.map);

    S.map.createPane('labelsPane');
    S.map.getPane('labelsPane').style.zIndex = 460;
    S.map.getPane('labelsPane').style.pointerEvents = 'none';

    setBase('amap', true);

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
  }

  function setBase(key, silent) {
    S.base = key;
    if (S.tile) { S.map.removeLayer(S.tile); S.tile = null; }
    if (S.labels) { S.map.removeLayer(S.labels); S.labels = null; }
    const cfg = LAYERS[key];
    const opts = { maxZoom: 19, maxNativeZoom: cfg.maxNativeZoom, attribution: cfg.attr, crossOrigin: false };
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
    for (const [name, m] of Array.from(S.markers.entries())) {
      if (!S.points[name]) { S.map.removeLayer(m); S.markers.delete(name); }
    }
    for (const name of Object.keys(S.points)) {
      const p = S.points[name];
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
      m.setStyle({ weight: S.active && S.active.name === name ? 2.5 : 1.5, color: S.active && S.active.name === name ? '#ffffff' : '#9cc0ff' });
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
    const it = S.active;
    if (!it) return;
    lat = Number(lat); lng = Number(lng);
    if (!isFinite(lat) || !isFinite(lng)) { toast('坐标无效', 'err'); return; }
    lat = clamp(lat, -90, 90); lng = ((((lng + 180) % 360) + 360) % 360) - 180;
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
    const list = visibleItems();
    const n = S.items.length;
    if (!n) return false;
    let start = S.active ? S.items.indexOf(S.active) : -1;
    for (let k = 1; k <= n; k++) {
      const it = S.items[(start + k + n) % n];
      if (it === S.active) continue;
      if (!S.points[it.name]) {
        if (list.indexOf(it) < 0) { S.filter = 'all'; S.q = ''; $('#search').value = ''; $('#searchClear').hidden = true; syncChips(); applyFilter(); }
        select(it, { center: false, instant: true });
        return true;
      }
    }
    if (!onlyAfter) toast('所有图片都已标注完成，可以点击「写入图片」了', 'ok', 3000);
    return false;
  }

  function visibleItems() {
    return S.items.filter((it) => S.listEls.get(it.idx) && S.listEls.get(it.idx).style.display !== 'none');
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

    // 支持把 "22.5431, 114.0579" 整段粘贴进纬度框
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
    // 手动输入坐标后把地图带到该点，方便核对或微调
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
     保存
     --------------------------------------------------------------------- */
  function updateSaveHint(text, busy) {
    $('#saveHint').textContent = text;
    const d = $('.okdot');
    if (d) d.classList.toggle('busy', !!busy);
  }
  function scheduleSave() {
    updateSaveHint('正在保存…', true);
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(saveNow, 380);
  }
  async function saveNow() {
    try {
      const res = await fetch('/api/state', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ points: S.points }),
      });
      const d = await res.json();
      if (!d.ok) throw new Error(d.error || 'save failed');
      const t = new Date();
      updateSaveHint('已保存到本地 ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0') + ':' + String(t.getSeconds()).padStart(2, '0'));
    } catch (e) {
      updateSaveHint('保存失败：服务可能已停止', true);
      toast('保存失败：' + e.message, 'err', 3000);
    }
  }

  /* ---------------------------------------------------------------------
     事件绑定
     --------------------------------------------------------------------- */
  function bindUI() {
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
      if (p) { const d = disp(p.lat, p.lng); S.map.panTo([d.lat, d.lng]); }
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
      for (let k = i - 1; k >= 0; k--) {
        const p = S.points[S.items[k].name];
        if (p) {
          const np = { lat: p.lat, lng: p.lng };
          if (p.alt != null) np.alt = p.alt;
          if (it.kind === '360' && p.heading != null) np.heading = p.heading;
          S.points[it.name] = np;
          afterPointChange(it, {});
          toast('已复用上一张已标注图片的坐标');
          return;
        }
      }
      // 没有上一张，就找任意已标注的
      const any = S.items.find((x) => S.points[x.name] && x.name !== it.name);
      if (!any) { toast('还没有任何已标注的图片'); return; }
      const p = S.points[any.name];
      S.points[it.name] = { lat: p.lat, lng: p.lng };
      afterPointChange(it, {});
      toast('已复用最近一张已标注图片的坐标');
    });

    $('#btnCopy').addEventListener('click', async () => {
      const p = pointOf(S.active); if (!p) return;
      const txt = fmtCoord(p.lat, 7) + ', ' + fmtCoord(p.lng, 7);
      try { await navigator.clipboard.writeText(txt); toast('已复制：' + txt, 'ok'); }
      catch (e) { toast('复制失败，请手动选择输入框内容', 'err'); }
    });

    // 导入 / 导出
    $('#btnExport').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(S.points, null, 1)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      const d = new Date(); const ts = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '_' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
      a.download = 'gps_' + ts + '.json';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      toast('已导出 ' + Object.keys(S.points).length + ' 个坐标', 'ok');
    });
    $('#btnImport').addEventListener('click', () => $('#fileImport').click());
    $('#fileImport').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0]; if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('格式不正确');
        const clean = {}; let skipped = 0;
        Object.keys(data).forEach((name) => {
          if (!S.byName[name]) { skipped++; return; }
          const p = data[name]; const lat = Number(p.lat), lng = Number(p.lng);
          if (!isFinite(lat) || !isFinite(lng)) { skipped++; return; }
          const np = { lat: Math.round(lat * 1e7) / 1e7, lng: Math.round(lng * 1e7) / 1e7 };
          if (p.alt != null && isFinite(Number(p.alt))) np.alt = Number(p.alt);
          if (p.heading != null && isFinite(Number(p.heading))) np.heading = Number(p.heading);
          clean[name] = np;
        });
        const n = Object.keys(clean).length;
        if (!n) { toast('文件中没有可用的坐标', 'err'); return; }
        if (!confirm('导入 ' + n + ' 个坐标点' + (skipped ? '（忽略 ' + skipped + ' 个不匹配项）' : '') + '？\n将覆盖当前已有的打点记录。')) return;
        S.points = clean;
        S.items.forEach((it) => refreshItemSub(it));
        refreshCounts(); applyFilter(); updateGpsCard(); syncMarkers(); renderInfoBar(S.active); scheduleSave();
        select(S.active, {});
        toast('已导入 ' + n + ' 个坐标', 'ok');
      } catch (err) {
        toast('导入失败：' + err.message, 'err', 3000);
      } finally { e.target.value = ''; }
    });

    // 写入
    $('#btnApply').addEventListener('click', openApplyConfirm);

    // 弹窗
    $('#modalClose').addEventListener('click', closeModal);
    $('#modalMask').addEventListener('mousedown', (e) => { if (e.target === $('#modalMask') && !S.modalBusy) closeModal(); });

    // 键盘
    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName || '').toLowerCase();
      const typing = tag === 'input' || tag === 'textarea';
      if (e.key === 'Escape') {
        if (!$('#modalMask').hidden && !S.modalBusy) closeModal();
        else if (typing) e.target.blur();
        return;
      }
      if (typing || !$('#modalMask').hidden) return;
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
     写入弹窗
     --------------------------------------------------------------------- */
  const modalMask = $('#modalMask');
  function openModal(html) {
    $('#modalIco').className = 'modal-ico' + (html.icoClass ? ' ' + html.icoClass : '');
    $('#modalIco').innerHTML = html.ico || '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 3v11m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    $('#modalTitle').textContent = html.title || '';
    $('#modalDesc').textContent = html.desc || '';
    $('#modalBody').innerHTML = html.body || '';
    $('#modalFoot').innerHTML = html.foot || '';
    $('#modalClose').hidden = html.closable === false;
    modalMask.hidden = false;
    S.modalBusy = !!html.busy;
  }
  function closeModal() {
    if (S.modalBusy) return;
    modalMask.hidden = true;
    if (S.pollTimer) { clearInterval(S.pollTimer); S.pollTimer = null; }
  }

  const ICON_OK = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M5 12.5l4.2 4.2L19 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_ERR = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 7v6m0 4h.01M12 3l9.5 17h-19L12 3z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function openApplyConfirm() {
    const total = S.items.length;
    const tagged = S.items.filter((it) => S.points[it.name]).length;
    const n360 = S.items.filter((it) => it.kind === '360').length;
    const html =
      '<div class="sum-grid">' +
      '<div class="sum-cell"><b>' + total + '</b><span>图片总数</span></div>' +
      '<div class="sum-cell g"><b>' + tagged + '</b><span>已标注 GPS</span></div>' +
      '<div class="sum-cell' + (total - tagged ? ' w' : '') + '"><b>' + (total - tagged) + '</b><span>尚无 GPS</span></div>' +
      '<div class="sum-cell"><b>' + n360 + '</b><span>360° 全景</span></div>' +
      '</div>' +
      '<ul class="notes">' +
      '<li><b>360° 全景（2:1，' + n360 + ' 张）</b>：WebP 转为全分辨率 JPG，并写入 GPano 全景 XMP（UsePanoramaViewer / ProjectionType=equirectangular / 裁剪区与全景尺寸），其他软件可直接识别为可旋转的 360° 球面全景。</li>' +
      '<li><b>普通图片（' + (total - n360) + ' 张）</b>：只写入 EXIF（相机信息、原始拍摄时间、GPS），画面像素不做任何改动，不附加全景标记。</li>' +
      '<li><b>GPS</b>：以 WGS-84 写入 EXIF GPS IFD（度分秒、半球、海拔、UTC 时间、GPS 日期）。</li>' +
      '<li>尚未标注的 ' + (total - tagged) + ' 张也会输出，但不含 GPS；之后补标再点一次「写入图片」，只增量重写有变化的图片。</li>' +
      '<li>输出位置：' + '处理后' + ' 文件夹（同名 .jpg，原「未处理」文件夹不会被修改）。</li>' +
      '</ul>';
    openModal({
      title: '写入图片',
      desc: '将把 EXIF / 全景信息 / GPS 写入图片并输出到「处理后」',
      body: html,
      foot: '<button class="btn ghost" id="mCancel">取消</button><button class="btn primary" id="mGo">开始写入</button>',
      ico: '',
    });
    $('#mCancel').addEventListener('click', closeModal);
    $('#mGo').addEventListener('click', startApply);
  }

  async function startApply() {
    S.modalBusy = true;
    $('#modalClose').hidden = true;
    $('#modalBody').innerHTML =
      '<div class="mbar"><i id="mBar"></i></div>' +
      '<div class="mlog" id="mLog">正在启动…</div>';
    $('#modalFoot').innerHTML = '<button class="btn ghost" disabled>正在写入…</button>';
    try {
      const res = await fetch('/api/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ points: S.points }) });
      const d = await res.json();
      if (!d.ok) throw new Error(d.error || '启动失败');
      pollApply();
    } catch (e) {
      showApplyError(e.message);
    }
  }

  function pollApply() {
    if (S.pollTimer) clearInterval(S.pollTimer);
    S.pollTimer = setInterval(async () => {
      try {
        const r = await fetch('/api/apply/status', { cache: 'no-store' });
        const d = await r.json();
        const job = d.job || {};
        const bar = $('#mBar'), log = $('#mLog');
        if (!bar || !log) return;
        const total = job.total || 1;
        if (job.phase === 'verifying') {
          bar.style.width = '100%';
          appendLog('全部输出完成，正在回读校验 EXIF / XMP…');
        } else if (job.result) {
          const res = job.result;
          bar.style.width = Math.min(100, (res.written + res.skipped) / total * 100) + '%';
          appendLog('写入 ' + res.written + ' · 跳过 ' + res.skipped + ' · 失败 ' + res.failed);
        } else if (job.current) {
          bar.style.width = Math.min(100, job.done / total * 100) + '%';
          appendLog('[' + job.done + '/' + job.total + '] ' + job.current + ' — ' + job.status);
        }
        if (!job.running && job.phase !== 'idle') {
          clearInterval(S.pollTimer); S.pollTimer = null;
          S.modalBusy = false;
          if (job.phase === 'error') showApplyError(job.error || '未知错误');
          else showApplyResult(job);
        }
      } catch (e) { /* 忽略瞬时网络错误 */ }
    }, 300);
  }

  const LOG_LINES = [];
  function appendLog(line) {
    const log = $('#mLog'); if (!log) return;
    LOG_LINES.push(line);
    if (LOG_LINES.length > 60) LOG_LINES.shift();
    log.textContent = LOG_LINES.join('\n');
    log.scrollTop = log.scrollHeight;
  }

  function showApplyError(msg) {
    S.modalBusy = false;
    openModal({
      title: '写入失败', desc: '服务端返回错误', ico: ICON_ERR, icoClass: 'err',
      body: '<div class="verline bad">' + escapeHtml(msg) + '</div>',
      foot: '<button class="btn ghost" id="mClose2">关闭</button>',
      closable: true,
    });
    $('#mClose2').addEventListener('click', closeModal);
  }

  function showApplyResult(job) {
    const res = job.result || {};
    const ver = job.verify || {};
    const secs = Math.max(0, ((job.finished_at || 0) - (job.started_at || 0))).toFixed(1);
    let html =
      '<div class="sum-grid">' +
      '<div class="sum-cell g"><b>' + (res.written || 0) + '</b><span>本次写入</span></div>' +
      '<div class="sum-cell"><b>' + (res.skipped || 0) + '</b><span>未变化跳过</span></div>' +
      '<div class="sum-cell' + ((res.failed || 0) ? ' w' : '') + '"><b>' + (res.failed || 0) + '</b><span>失败</span></div>' +
      '<div class="sum-cell' + ((res.without_gps || 0) ? ' w' : ' g') + '"><b>' + (res.with_gps || 0) + '</b><span>含 GPS</span></div>' +
      '</div>';
    if (ver && ver.total) {
      const okAll = ver.ok === ver.total;
      html += '<div class="verline' + (okAll ? '' : ' bad') + '">' +
        (okAll ? '回读校验通过：' + ver.ok + ' / ' + ver.total + ' 张 EXIF、GPS、全景 XMP 全部正确' : '回读校验：通过 ' + ver.ok + ' / ' + ver.total + '，异常 ' + (ver.total - ver.ok) + ' 张') + '</div>';
      if (!okAll && ver.bad && ver.bad.length) {
        html += '<div class="mlog">' + ver.bad.map((b) => escapeHtml(b.name + ' → ' + (b.problems || []).join('; '))).join('\n') + '</div>';
      }
    }
    if (res.errors && res.errors.length) {
      html += '<div class="mlog">' + res.errors.map((e) => escapeHtml(e.name + ' → ' + e.error)).join('\n') + '</div>';
    }
    html += '<ul class="notes">' +
      '<li>已输出到 <b>处理后</b> 文件夹，共 ' + (res.total || 0) + ' 张 JPG；其中 ' + (res.with_gps || 0) + ' 张包含 GPS，' + (res.without_gps || 0) + ' 张尚未打点、仅含全景/基础信息。</li>' +
      '<li>360° 全景已写入 GPano XMP，可在 Google Photos、Windows 照片、VR 看图/全景播放器、Facebook 等软件中直接识别为 360°。</li>' +
      (res.without_gps ? '<li>还有 ' + res.without_gps + ' 张没有 GPS，补标后再点「写入图片」即可增量补写（只需几秒）。</li>' : '<li>全部图片均已带 GPS，可以交付啦。</li>') +
      '</ul>';
    openModal({
      title: '写入完成', desc: '用时 ' + secs + ' 秒 · 输出到「处理后」',
      ico: ICON_OK, icoClass: 'ok', body: html,
      foot: '<button class="btn ghost" id="mOpen">打开输出文件夹</button><button class="btn primary" id="mDone">完成</button>',
      closable: true,
    });
    $('#mDone').addEventListener('click', closeModal);
    $('#mOpen').addEventListener('click', async () => {
      try {
        const r = await fetch('/api/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'out' }) });
        const d = await r.json();
        if (!d.ok) toast('打开失败：' + (d.error || ''), 'err');
      } catch (e) { toast('打开失败', 'err'); }
    });
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
