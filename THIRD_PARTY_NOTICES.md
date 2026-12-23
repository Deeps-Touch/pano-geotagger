# Third-party notices

本项目在 `docs/vendor/` 与 `desktop/vendor/` 中内置了以下开源库（未修改其代码，仅原样分发）：

| 库 | 版本 | 许可证 | 用途 | 来源 |
|---|---|---|---|---|
| Leaflet | 1.9.4 | BSD-2-Clause | 地图交互 | https://github.com/Leaflet/Leaflet |
| Pannellum | 2.5.6 | MIT | 360° 全景球面预览 | https://github.com/mpetroff/pannellum |
| JSZip | 3.10.1 | MIT (or GPLv3) | 浏览器端打包 ZIP | https://github.com/Stuk/jszip |

桌面版（`desktop/`）运行时另需以下 Python 包（不随仓库分发）：

| 包 | 许可证 | 用途 |
|---|---|---|
| Pillow | MIT-CMU (HPND) | 图片解码 / 编码、缩略图 |
| piexif | MIT | 输出 EXIF / GPS 回读校验 |

各库完整许可证文本见其上游仓库的 `LICENSE` 文件。
