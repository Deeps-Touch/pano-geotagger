# 全景打点台 · PanoGeoTagger

给照片批量加上 **GPS 坐标** 与 **360° 全景信息** 的小工具：上传照片 → 在地图上点一下打点 → 写入 EXIF / GPano XMP → 回读校验 → 打包下载。

**在线体验（GitHub Pages，打开即用，无需安装）**：<https://deeps-touch.github.io/pano-geotagger/>

**源码仓库**：<https://github.com/Deeps-Touch/pano-geotagger>

![界面预览](docs/assets/screenshot.png)

> 预览图中的照片为程序生成的演示素材。

## 它能做什么

- **自动识别 360° 全景**：宽高比 2:1 的照片识别为等距柱状全景，写入 Google 标准的 **GPano XMP**（`UsePanoramaViewer` / `IsPhotosphere` / `ProjectionType=equirectangular` / `CroppedArea*` / `FullPano*`），Google Photos、Windows 照片、Facebook、VR 全景播放器/看图软件可以直接识别成可旋转的球面全景。
- **WebP 自动转 JPG**：多数全景软件读不了 WebP 里的元数据，360° 的 WebP 会转成全分辨率 JPG（质量 93）再写全景信息；JPG 源文件只做 **无损段注入**，画面像素零改动。
- **GPS 写入 EXIF（WGS-84）**：度分秒（0.0001″ 精度）、南北纬/东西经、海拔、UTC 时间与日期、`GPSMapDatum=WGS-84`。
- **地图打点**：高德街道 / Esri 卫星影像双底图；坐标始终按 WGS-84 存储，高德底图显示时自动做 GCJ-02 ↔ WGS-84 换算，两种底图上图钉指向同一真实位置。
- **省事交互**：地图单击打点、拖图钉微调、输入/粘贴经纬度、复用上一张坐标、打点后自动跳下一张未标注、按 `N` 跳到下一张未标注、`↑/↓` 切换图片。
- **360° 球面预览**：内置 Pannellum，可拖动环视 360° 全景，也可切换平面展开查看。
- **回读校验**：每张输出都会重新解析 EXIF / GPS / GPano 与预期比对，并显示校验结果。
- **打包下载**：一键生成 ZIP（或单张下载 / 逐张下载），同名 `.jpg` 输出。
- **纯前端**：网页版所有处理都在浏览器本地完成，照片不会上传到任何服务器；打点进度保存在浏览器 `localStorage`，可导出/导入 `gps.json` 备份或迁移。

## 使用步骤

1. 打开在线版（或本地启动，见下文）。
2. 把照片拖进页面，或点「选择图片 / 选择整个文件夹」。
3. 左侧选图，右侧地图上单击打点；或直接在「纬度 / 经度」输入框填数字回车（纬度框支持直接粘贴 `22.543096, 114.057865`）。
4. 全部打完（或先打一部分）后点击右上角 **「下载处理后的图片」** → 「开始处理」→ 「下载 ZIP」。

### 处理规则

| 类型 | 判定 | 写入内容 | 输出 |
|---|---|---|---|
| 360° 全景 | 宽 ÷ 高 = 2.0 | EXIF（含 GPS）+ GPano 全景 XMP | `.jpg`（WebP/PNG 转码，JPG 无损注入） |
| 普通图片 | 其他比例 | EXIF（含 GPS），不写任何全景标记 | `.jpg`（同上） |

- 没打点的图片也会照常输出（保留全景/基础 EXIF，只是不含 GPS）；之后补标再点一次下载，只会重算坐标有变化的图片（结果有缓存）。
- 输出文件名与原图同名，扩展名统一为 `.jpg`；原文件不会被修改。

### 网页版限制（请留意）

- 需要支持 Canvas / WebGL 的现代浏览器，**建议桌面版 Chrome / Edge**。超大图（数千万像素 × 几十张）在手机浏览器上可能内存不足；单张超过浏览器画布上限会明确报错。
- 极少数**编码异常的 WebP**（例如由某些工具写坏文件头的）Chromium 内核无法解码，页面会把它标成「无法解码」并在导出时跳过并给出失败明细 —— 这类文件可用仓库里的 **桌面版**（走 ffmpeg 解码兜底）处理。
- WebP / PNG 转 JPG 时画面会经浏览器 Canvas 重编码（质量 0.93，不保留原 ICC）；JPG 源为无损注入、原 ICC 保留。
- 高德底图仅覆盖中国大陆；坐标在境外时会自动切换到卫星影像底图。底图需要联网，断网时仍可直接输入经纬度打点。

## 仓库结构

```
pano-geotagger/
├─ docs/                     ← GitHub Pages 站点（纯前端网页版，零依赖、零构建）
│  ├─ index.html / style.css / app.js     上传、打点、导出界面与逻辑
│  ├─ core.js                EXIF/TIFF、GPano XMP、JPEG 段注入与回读校验内核（浏览器 & Node 通用）
│  ├─ vendor/                Leaflet 1.9.4、Pannellum 2.5.6、JSZip 3.10.1（本地化，不走 CDN）
│  └─ assets/                README 截图
├─ desktop/                  ← 本地版（Python + 本机文件夹批处理，界面与网页版一致）
│  ├─ engine.py              分类、EXIF/XMP 写入、WebP→JPG、校验
│  ├─ server.py              本地 HTTP 服务（默认 127.0.0.1:8760）
│  ├─ index.html / style.css / app.js / vendor/
│  └─ README.txt             桌面版使用说明
├─ scripts/publish_github.py 可选：用 GitHub API 一键创建仓库并开启 Pages（见下）
├─ LICENSE
└─ THIRD_PARTY_NOTICES.md
```

### 两个版本怎么选

| | 网页版（docs/） | 桌面版（desktop/） |
|---|---|---|
| 运行位置 | 任意浏览器，GitHub Pages 直接打开 | 本机 Python（需 Pillow、piexif） |
| 输入 | 拖拽 / 选择文件 / 文件夹 | 读取本机「未处理」文件夹全部图片 |
| 输出 | ZIP 下载 / 单张下载 | 写入本机「处理后」文件夹（增量） |
| 异常 WebP | 浏览器解不了的文件会提示并跳过 | ffmpeg 兜底解码 |
| 适合 | 任何人直接用、分享给朋友 | 一次性处理大量本机照片、需要全自动 |

## 本地运行网页版

纯静态站点，任意静态服务器即可：

```bash
cd docs
python -m http.server 8790
# 打开 http://127.0.0.1:8790/
```

## 发布到 GitHub Pages

1. 在 GitHub 新建仓库（例如 `pano-geotagger`），把本目录推到 `main` 分支。
2. 仓库 **Settings → Pages → Build and deployment**：
   - Source 选 **Deploy from a branch**
   - Branch 选 **main**，目录选 **/docs** → Save
3. 等 1 分钟左右，访问 `https://<你的用户名>.github.io/pano-geotagger/`。

或者用脚本通过 API 自动完成（创建仓库 → 推送全部文件 → 开启 Pages）：

```bash
# Windows PowerShell:  $env:GITHUB_TOKEN="ghp_xxx" ;  python scripts/publish_github.py
# macOS / Linux:       GITHUB_TOKEN=ghp_xxx python scripts/publish_github.py
python scripts/publish_github.py --repo pano-geotagger --description "给照片批量写 GPS 与 360° 全景信息（纯前端）"
```

Token 需要 `repo` 权限（classic PAT）或对账户有创建仓库权限的 fine-grained PAT；脚本只读取环境变量或 `--token` 参数，不会写入任何文件。

## 桌面版（desktop/）

见 [desktop/README.txt](desktop/README.txt)。要点：把 `desktop/` 拷到照片目录旁（与「未处理」「处理后」同级）或按 README 修改 `engine.py` 顶部的 `SRC_DIR` / `OUT_DIR`；需要安装 `pillow`、`piexif`（`pip install pillow piexif`），Windows 上 ffmpeg 用于个别异常 WebP 的兜底解码。

## 技术说明

- **EXIF**：手写标准 TIFF（小端），IFD0 + ExifIFD + GPS IFD；`Orientation=1`、`ColorSpace` 按有无 ICC 取 65535/1、`DateTimeOriginal` 等保留源信息；GPS 秒保留 4 位小数（约 3 mm 精度），时间按拍摄时区换算为 UTC。
- **GPano XMP**：与 Google Camera 导出结构一致（`GPano` + `GCamera:SpecialTypeID`）；可选写入 `GPano:PoseHeadingDegrees`（界面里的「初始朝向」）。
- **JPEG 注入**：只重排 APP1 段，熵编码数据原样保留（JPG 源无损）；`docs/core.js` 与 `desktop/engine.py` 算法一致，均通过 `piexif` 回读校验。
- **坐标**：始终按 WGS-84 存储与写入；高德底图仅显示时换算 GCJ-02。
- 内置库全部本地化（`vendor/`），页面除地图瓦片外不请求任何外部资源。

## License

[MIT](LICENSE) © PanoGeoTagger contributors。第三方库许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
