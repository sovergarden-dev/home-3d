# Nguồn dữ liệu và giấy phép

- Đạo cụ và âm thanh tổng hợp vẫn do code tạo; hình học khu phố không lấy từ ảnh bản đồ.
- Ứng dụng dùng OSM ODbL 1.0 cho đường và footprints trong khu phố. Credit hiển thị trong giao diện và được ghi dưới đây.
- Không dùng Google Maps/Street View hoặc ảnh người dùng để dựng hình học. Gói 300 m kết hợp OSM, Overture và Google Open Buildings; xem bảng nguồn ở cuối trang.
- Three.js và OrbitControls: MIT, https://github.com/mrdoob/three.js.
- React, Zustand, TanStack và các thư viện UI: theo giấy phép của từng dependency. Không thay đổi giấy phép nguồn.
- Font UI của app Lovable vẫn là Be Vietnam Pro và Lora từ Google Fonts; bản HTML portable dùng font hệ thống khi không có sẵn. Google Fonts không phải Google Maps và không được dùng làm nguồn model.

[© OpenStreetMap contributors](https://www.openstreetmap.org/copyright). Dữ liệu OpenStreetMap được cấp phép theo ODbL 1.0.

## Khu vực trước rạp Đại Quang

Ngày 19/12/2026, dự án đối chiếu các mặt bằng còn khuyết, thuộc tính làn xe và phân loại lối đi qua OpenStreetMap API 0.6 và các tệp nguồn đã ghim. Hình minh họa dùng cạnh nhà trong gói cùng các đường bao của [© OpenStreetMap contributors, ODbL 1.0](https://www.openstreetmap.org/copyright) và [Google Open Buildings, CC BY 4.0](https://sites.research.google/open-buildings/). Hai đường bao bên hông và sau nhà hàng là mục 475 và 502, đếm từ 0 trong mảng `features` của `open-buildings-350m.offsets.json`. Các phần minh họa đã được thu vào theo nhà có sẵn. [Chi tiết từng góc và nguồn của từng tuyến](DECISIONS.md#các-khoảng-trống-ở-bốn-góc-và-luồng-xe-qua-ngã-tư-19122026)

Ngày 18/12/2026, dự án đối chiếu cạnh tiếp giáp của ngân hàng với dãy phố và các nút sang đường bằng bản OSM đã ghim cùng OpenStreetMap API 0.6. Dữ liệu thuộc [© OpenStreetMap contributors, ODbL 1.0](https://www.openstreetmap.org/copyright). Cánh nhà phía sau, cách chia nhịp, tầng ở, vật liệu và biển cửa hàng là minh họa. [Đối tượng và giới hạn sử dụng](DECISIONS.md#mặt-phố-và-các-lối-sang-đường-tại-ngã-tư-18122026)

Ngày 18/12/2026, dự án đối chiếu thuộc tính khu đất, số làn, hướng lưu thông, phương tiện và tiện ích trạm xe buýt qua OpenStreetMap API 0.6. Dữ liệu thuộc [© OpenStreetMap contributors, ODbL 1.0](https://www.openstreetmap.org/copyright). Hình dáng nhà chờ, dải cây, cổng và hàng rào do mã dựng cảnh tạo ra. [Danh sách đối tượng OSM và cách sử dụng](DECISIONS.md#sân-đông-bắc-và-đường-trước-rạp-đại-quang-18122026)

## Snapshot OSM ban đầu (trước gói 300 m)

Snapshot OSM ban đầu do chủ dự án cung cấp. Gói gốc có SHA-256 `cd4f0146fd3399d0995111bd19a46751c86e0347a56d3e2a770a4832852a7ce3`, 138 đoạn đường và 317 footprints; không có lots, cây hoặc props. Các footprints chỉ có chiều cao tường mặc định suy luận; không có số tầng/cao độ khảo sát đáng tin. `src/world/data/homeNeighborhood.georef.json` giữ companion G1 khớp chính xác với byte gói nguồn. Tâm được chủ nhà chấp nhận tạm thời; ranh lô và hiện trạng vẫn `REAL_WORLD_NOT_VERIFIED`.

Mọi đường và footprint của gói này thuộc OSM ODbL 1.0. Ghi công hiển thị trong app trỏ tới copyright của OpenStreetMap. Không dùng Google Maps hoặc Street View để trace, đo hay bổ sung hình học. Overture/Open Buildings chưa được trộn vào snapshot này.

## PR-2 — Lớp surroundings (OSM + procedural)

`src/world/data/homeNeighborhood.enrichment.json` là Derivative Database của OpenStreetMap theo ODbL 1.0 §4.4, công khai cùng repo theo ODbL. Nó chỉ chứa fact OSM đã lọc tag (cây, cột điện, đèn đường, ghế, số tầng/kiểu mái của footprint đã có) ở toạ độ ENU cục bộ, cùng tham số generator; không tên, địa chỉ hay thông tin liên lạc. Header ghi nguồn Overpass, thời điểm tải, `osm_base`, template truy vấn và dòng "© OpenStreetMap contributors. Data available under the Open Database License (ODbL 1.0)". Cây, cột, đèn, xe máy đậu và xe đẩy sinh thêm là procedural trong mã dự án (Produced Work), không lấy từ Google Maps/Street View/Earth/3D Tiles hay asset bên ngoài.

## P9 — Tác nhân và âm thanh

Mọi hình tác nhân (xe máy/ô tô/bus/ba gác/xe đạp/người/hàng rong/chó/mèo/gà), đèn xe và fixture P9 đều procedural/tổng hợp được tạo trong mã dự án; không asset bên ngoài, ảnh người, biển số, nội dung Google hoặc bản thu phố thật. WebAudio noise/tone/loop tự tổng hợp, không file loop/asset audio mới để phân phối. Không dependency mới; dùng lại Three.js MIT và `BufferGeometryUtils.mergeGeometries` trong gói đã khóa. Clip local do người xem chọn chỉ ở phiên, không phải asset phát hành; file audio-local bị gitignore. Không sao chép âm thanh bên thứ ba hoặc yêu cầu micro.

## P10 — kỷ niệm tổng hợp

Ba ghim mẫu, nhật ký demo, ảnh metadata/12 MP và UI bằng chứng được tạo bằng mã từ hình/màu giả lập, không dựa khu thật/ảnh cá nhân. Sentinel đều tổng hợp. Pin dùng hình học Three.js hiện hữu; không ảnh Google, nhạc/model/asset tải về hay dependency mới; giữ giấy phép thư viện sẵn có.

P10 giữ đúng ba liên kết Google Fonts của main cho Be Vietnam Pro và Lora; các harness P10 chỉ abort request tới `fonts.googleapis.com`/`fonts.gstatic.com`, không cho phép host ngoài. Không đóng gói/copy tệp font; Google Fonts không phải Google Maps và không phải nguồn model.

## M2 — Công cụ coverage (dev-only)

Không thêm dependency runtime. Các package mới để đo coverage, giữ guard 24 giờ và kiểm lifecycle/native:

| Package                 | Version  | License      |
| ----------------------- | -------- | ------------ |
| `@bcoe/v8-coverage`     | `1.0.2`  | MIT          |
| `@vitest/coverage-v8`   | `4.1.11` | MIT          |
| `ast-v8-to-istanbul`    | `1.0.7`  | MIT          |
| `html-escaper`          | `2.0.2`  | MIT          |
| `istanbul-lib-coverage` | `3.2.2`  | BSD-3-Clause |
| `istanbul-lib-report`   | `3.0.1`  | BSD-3-Clause |
| `istanbul-reports`      | `3.2.0`  | BSD-3-Clause |
| `js-tokens`             | `10.0.0` | MIT          |
| `magicast`              | `0.5.5`  | MIT          |
| `make-dir`              | `4.0.0`  | MIT          |

Nguồn và thời gian phát hành đã kiểm từ npm registry, ghi trong `docs/assets/qa/codex/m2/dependency-review.json`. Gitleaks CLI 8.30.1 dùng giấy phép MIT từ dự án gitleaks/gitleaks, không vào dependency hoặc bundle app.

M2 giữ công thức scalar clamp/lerp tương đương `three/src/math/MathUtils.js` (MIT) trong camera pose thuần để vỏ không import Three.js. Hàm dựng Vector3 vẫn ở engine lazy. Không thêm asset/runtime dependency cho thay đổi này.

## M3 — Font cục bộ

Be Vietnam Pro (Copyright 2021 The Be Vietnam Pro Project Authors) và Lora (Copyright 2011 The Lora Project Authors, Reserved Font Name Lora), SIL Open Font License1.1. Giữ nguyên file WOFF2 từ nguồn phân phối Google Fonts, chỉ chọn subset Vietnamese/Latin và face đã dùng; không sửa tên hoặc glyph. OFL nguyên văn và bảng SHA256/URL nguồn nằm ở `src/assets/fonts/`. Google Fonts không phải Maps và không dùng làm nguồn hình học.

Ứng dụng bỏ stylesheet/preconnect Google Fonts và dùng URL asset do Vite phát sinh. Các phép kiểm production và axe chạy với font cục bộ; CI đầy đủ ba browser ở head cuối PR #11 và main `beacd9b` đạt. Lighthouse trên máy NVIDIA ở main `5e6aec5`, PR #13 `2c21b54` và head mã `07fc66e` chạy với font cục bộ, không request ngoài; Performance mobile `NOT_MET`, desktop ở `2c21b54` và `07fc66e` `MET`. Lượt `a948321` trên Intel UHD có Performance `NOT_MET`.

### Kiểm a11y M3

axe-core 4.14.0 (MPL-2.0), công cụ dev để kiểm WCAG trong browser; không vào bundle runtime. Metadata công khai phát hành 05/10/2026, không có dependency/install script. Tarball đã kiểm integrity và không có install script/native; bằng chứng ở docs/assets/qa/codex/m3/dependency-review.json.

### M5 — Open Buildings Temporal và pipeline

[Google Research Open Buildings 2.5D Temporal v1](https://sites.research.google/gr/open-buildings/temporal/) được dùng theo CC-BY-4.0, có dữ liệu Copernicus Sentinel-2. Catalogue hiện có 2016–2023, độ phân giải hiệu dụng 4 m dù raster phát hành 0,5 m. building_height là mét trên nền đất; dùng cùng building_presence như ngưỡng xếp hạng, không phải xác suất. Không dùng Google Maps/Street View làm nguồn model. Chỉ code và fixture tự tạo đã được kiểm; chưa mở tile khu thật.

Dependency chỉ thuộc package pipeline, không vào browser bundle. Tarball khớp integrity, mọi version qua 24 giờ, không native OS binary hay install script. LERC/zstd có WebAssembly portable; không cài driver/native addon.

| Package              | Version | Giấy phép            |
| -------------------- | ------- | -------------------- |
| @petamoriken/float16 | 3.9.3   | MIT                  |
| geotiff              | 3.0.5   | MIT                  |
| lerc                 | 3.0.0   | Apache-2.0           |
| mgrs                 | 1.0.0   | MIT                  |
| pako                 | 2.2.0   | (MIT AND Zlib)       |
| parse-headers        | 2.0.6   | MIT                  |
| proj4                | 2.22.0  | MIT                  |
| quick-lru            | 6.1.2   | MIT                  |
| web-worker           | 1.5.0   | Apache-2.0           |
| wkt-parser           | 1.6.0   | MIT                  |
| xml-utils            | 1.10.2  | CC0-1.0              |
| zstddec              | 0.2.0   | MIT AND BSD-3-Clause |

Chi tiết: `docs/assets/qa/codex/m5/dependency-review.json`.

### Công cụ QA riêng, không vào build Lovable

Lighthouse 13.5.0 và chrome-launcher 1.2.2 (Apache-2.0) chỉ thuộc toolchain QA. Wrangler 4.151.3 (MIT OR Apache-2.0), Miniflare 5.20261019.1-beta (MIT) và Workerd 1.20261019.1 (Apache-2.0) dùng để dry-run và kiểm native Worker cục bộ/CI. Toolchain này cài với guard 24 giờ và --ignore-scripts; Workerd có script postinstall trong metadata nhưng không chạy script đó. Native executable nằm ngoài dependency app; không đăng nhập hay deploy. Version, giấy phép và hash lock được ghi ở docs/assets/qa/codex/m3/qa-toolchain.json.

## PR #54 & PR #55A — Gói 300 m đa nguồn, phục hồi polygon gốc, vỉa hè nổi và khối lấp nền ước lượng (2026-12-16)

`src/world/data/homeNeighborhood.json` (`packageSha256: 3b02f761ea3459d6eb5f0e40867cc7f2abb5305c503593408cce4070b1ad19c7`, revision `h6-osm-overture-focal-300m-2026-12-02`) được dựng hoàn toàn offline từ bộ input ghim trong `pipeline/data/home-300m/` quanh tâm ENU trong companion georef đã ghim (truy vấn hộp `350 m` và giữ nguyên khối nhà chạm đĩa `300 m` theo khoảng cách polygon thực cùng đủ `138` tuyến đường). `building-focal-home` (#58, SHA-256 `29ff79f01050d310f13d61aebe0bfd3b7b4c8cca9b3706da37cccaaffd2af4ac`) và `15` công trình cụm tâm được giữ nguyên vẹn; phương án sửa hình học nhà #58 (đã đập bỏ và đang xây lại) được chủ dự án hoãn tường minh sang bản cập nhật sau.

| Nguồn                                                                 | Phiên bản / Phát hành       | Giấy phép          | Số công trình giữ lại | SHA-256 đầu vào                                                    |
| --------------------------------------------------------------------- | --------------------------- | ------------------ | --------------------: | ------------------------------------------------------------------ |
| Cụm tâm chủ dự án                                                     | `owner-focal-block-2026-11` | `Owner-Authorized` |                    15 | `796d5f9825938539547200d63145bab98968b6a5bcadbf01fa88bfe75bd0e8f1` |
| OpenStreetMap (`osm-api-0.6`)                                         | `2026-12-02T02:38:01Z`      | `ODbL-1.0`         |                   368 | `e0e7ee36c56877f58a9d9c91d0b9c37372d602b97119690a7c1d7725ee755f9e` |
| Overture Maps (Microsoft branch)                                      | `2026-11-18.0`              | `ODbL-1.0`         |                     7 | `10d777604568bb44adfef59c1790ba5f32af084244021e166f5dcc7bbc8c5185` |
| Google Open Buildings (qua Overture `2026-11-18.0`, confidence ≥ 0.7) | `2026-11-18.0`              | `CC-BY-4.0`        |                   541 | `650ff6ec2e9f929afb9b8cf6879fb7c2a3fa0d566ede7336fe950b2407e0582e` |

- Tổng `931` công trình (`114.835,79 m²`) theo vành khoảng cách: `0–180 m` `333` nhà (`37.632,61 m²`; `NE 112 · NW 75 · SE 73 · SW 73`), `180–280 m` `429` nhà (`52.292,54 m²`), `280–300 m` `127` nhà (`13.920,22 m²`), chạm rìa `> 300 m` theo tâm `42` nhà (`10.990,42 m²`); theo 4 góc phần tư toàn khu: `NE 309 · NW 184 · SE 220 · SW 218`.
- Chính sách phục hồi polygon gốc và gộp (`rebuild-home-300m.ts`, `clip-polygon.ts`, `conflateWorlds`): thứ tự ưu tiên `survey > osm > overture > open_buildings`, dùng phần giao polygon thực (tính cả lỗ sân trong) trong ENU. Quy tắc cách ly lòng đường tính diện tích hợp (union) của mọi dải mặt đường + hull nút giao, loại footprint có tâm nằm trong đường, giao ≥ 35 % diện tích, có diện tích giao vỉa hè cầu > `10⁻⁴ m²` (`bridgeSidewalkOverlapAreaM2 > 1e-4`, kiểm tra độc lập ngay cả khi tâm và tỷ lệ giao lòng đường dưới ngưỡng và không chạm làn xe cơ giới — ở cả bước lọc sơ bộ lẫn kiểm tra hậu massing), hoặc chạm làn xe/đường rẽ cơ giới (trừ sượt nhẹ `< 1 m²` ở hẻm / đường nội bộ với `roadClass` là `alley` hoặc `service`, kể cả đoạn nối chỉ giữa `alley`/`service`, để giữ các tổ hợp sân trong như `relation-20361202` 5 lỗ). Với công trình đơn khối bị cách ly lòng đường mặt đất (vẫn loại cứng mọi khối chạm cầu vượt, hầm hoặc vỉa hè cầu), Chặng 1 cắt trừ chính xác phần giao với dải mặt đường + làn xe mặt đất với khoảng hở `0,05 m` (`121` công trình phục hồi: `61` OSM, `60` Open Buildings), chỉ nhận khi đạt kiểm định topo fail-closed, diện tích `≥ 14 m²`, giữ lại `≥ 25 %` diện tích gốc, bề rộng định hướng `≥ 1,8 m`, cổ hẹp cục bộ `≥ 0,5 m`, ngoài vùng loại trừ `12 m` quanh #58 và `15` công trình cụm tâm, và `0` xâm lấn lòng đường/làn xe. Trước khi gộp, Chặng 2 tỉa tường chung `< 25 %` với khoảng hở `0,02 m` khỏi các công trình ưu tiên cao hơn đã chốt sống sót (tính lại từ hình học Chặng 1 khi hội tụ loại bỏ để không sinh mảnh cắt ma; tổng giữ lại tích lũy cả hai chặng `≥ 50 %` diện tích gốc, `≥ 14 m²`, bề rộng `≥ 1,8 m`, cổ hẹp `≥ 0,5 m`; `162` công trình được tỉa: `7` OSM, `1` Overture, `154` Open Buildings), gắn `attributes.geometry.quality = "inferred"` mà không nâng độ tin cậy chiều cao (`wallHeight` giữ `"unknown"`). Trong `conflateWorlds`, chỉ tự động loại trùng 1-1 đối ứng khác nguồn khi footprint đạt IoU ≥ 0,75 và phần giao phủ ≥ 0,85 mỗi footprint cùng cổng chiều cao/3D (`buildingVolumeOverlapMetrics` / `sharesUniformBaseElevation`); trùng còn lại được chốt thành `62` quy tắc (`61` `suppress` + `1` `keep-both`, `conflation-rules.json` SHA-256 `6c8d541954937e3a6032d968475a17b22e77a63cfc49402917c0c1c38e5a11f8`), `0` xung đột treo.
- Nghĩa vụ phân phối kết hợp: gói kết hợp chứa dữ liệu OpenStreetMap/Overture dưới `ODbL-1.0` cùng hình học Google Open Buildings dưới `CC-BY-4.0`, cần giữ đủ notice ODbL + CC BY 4.0 khi phân phối; không sử dụng Google Maps/Street View/Earth/3D Tiles hay dữ liệu thương mại. `413` đoạn vỉa hè suy luận thiếu trong nguồn (`planRaisedSidewalks`) và `116` khối `estimated_infill` (`planUrbanInfill.ts`, dành sẵn hành lang đi bộ dọc mép đường và tránh cầu vượt theo cao độ) chỉ là cảnh quan nền minh họa tạo bằng mã từ các vùng mask đã rà soát (`NW_across_cvl`, `SW_across_cvl` và vành `180–280 m`), không phải ranh lô đất hay thông tin cửa hàng thật.
- Quy trình tái dựng offline & kiểm tra: chạy `bun pipeline/src/rebuild-home-300m.ts` để xác minh khớp cả 6 SHA-256 đầu vào (5 tệp nguồn/quy tắc và hash `enrichmentMassingInputsSha256` của `generator`/`buildingFacts` trong `src/world/data/homeNeighborhood.enrichment.json`, độc lập với `basePackageSha256`), header `source`/`licence` của snapshot OSM (`OpenStreetMap API v0.6 map.json`, `ODbL-1.0`) lẫn `inputReleases` trong `pipeline/data/home-300m/manifest.json` và tạo lại `src/world/data/homeNeighborhood.json` (mỗi snapshot Overture / Google Open Buildings tự mang header `release` và `licence` dùng khi chuẩn hóa; sau khi làm mới snapshot nguồn, nếu snapshot OSM phát sinh cặp trùng ngoại vi đa giác chưa có quyết định `STANDALONE_OUTER_REQUIRES_REVIEW` thì `--write-candidates --allow-unpinned-inputs` sẽ dừng sớm với lỗi `REBUILD_UNRESOLVED_OSM_REVIEW` liệt kê các cặp `[idA, idB]` trước khi xuất ứng viên — cần ghi sẵn quyết định `suppress` hoặc `keep-both` cho các cặp đó vào `pipeline/data/home-300m/conflation-rules.json` trước rồi mới chạy lại `--write-candidates --allow-unpinned-inputs` để xuất `conflation-rules.candidates.json` mà không đụng file gói/pin hiện hành và rà duyệt phần còn lại sang `conflation-rules.json`, hoặc dùng `--write-candidates` trên bộ input đang ghim, rồi chạy `--update-manifest` sau khi chốt rule; nếu `packageSha256` thay đổi, phải đồng bộ cả `src/world/data/homeNeighborhood.enrichment.json` (`basePackageSha256`), `src/world/enrichment/homeNeighborhood.enrichment.schema.json` (`basePackageSha256.const`), `src/world/enrichment/schema.ts` (`G1_PACKAGE_SHA256`), `src/test/g1-pin.test.ts`, `src/test/surroundings-snapshot.test.ts` và các hash golden trong `docs/SURROUNDINGS_GOLDEN.md`, `src/test/planMassing.test.ts`, `src/test/surroundings-plan.test.ts`, `src/test/worldMesh.test.ts`, `src/test/planUrbanInfill.test.ts`), rồi chạy `bun run test` (`g1-pin.test.ts`). Vì `sin`/`cos` của libm khác nhau giữa các máy, bản dựng chỉ lệch gói ghim ở các đỉnh footprint OSM/Overture/Open Buildings chiếu sang ENU tối đa `10⁻⁹ m` (cấu trúc, thứ tự khóa và mọi giá trị khác trùng khớp, đầu vào và chính sách vẫn đúng pin) được coi là khớp và gói ghim được giữ nguyên; thêm `--exact-floats` để bắt buộc tái lập từng bit (xem `docs/DECISIONS.md`). Để làm mới riêng snapshot **OSM** đầu vào (chỉ giữ allowlist tag hình học tòa nhà) khi ngoài mạng nội bộ, dùng `bun pipeline/src/fetch-home-300m-inputs.ts`; Overture / Google Open Buildings cập nhật độc lập từ bản phát hành GeoParquet đã ghim (cập nhật đồng thời header `release`/`licence` trong GeoJSON trước khi chạy `--update-manifest`).

### Bản lưu nguồn dùng để tái dựng ngoại tuyến

Lưu các bản xuất GeoJSON gốc của Google Open Buildings và Overture ở thư mục riêng ngoài kho mã. Với mỗi nguồn, chọn đúng mục trong bảng kê và chạy lệnh sau với một tệp đầu ra riêng.

```sh
bun pipeline/src/encode-home-source.ts <private-source-file> <staging-output.offsets.json>
```

Bộ mã hóa in SHA-256 của dữ liệu gốc. Đối chiếu giá trị này với mã băm của nguồn trong bảng kê trước khi sử dụng tệp độ lệch. Quá trình tái dựng ngoại tuyến đọc các tệp độ lệch trong kho. Giấy phép và yêu cầu ghi nguồn của mỗi nhà cung cấp áp dụng cho cả bản chuyển đổi.

Các tệp dưới đây nằm trong `pipeline/data/home-300m/`. Mỗi khóa trong `manifest.json` chứa SHA-256 của các byte nguồn trước khi mã hóa.

| Nguồn | Tệp độ lệch | Khóa trong `inputs` |
| --- | --- | --- |
| OpenStreetMap | `osm-buildings-350m.offsets.json` | `osmBuildingsSha256` |
| Overture Maps, nhánh Microsoft | `overture-ms-350m.offsets.json` | `overtureMsSha256` |
| Google Open Buildings | `open-buildings-350m.offsets.json` | `openBuildingsSha256` |

Giải mã tệp trung gian bằng `decodeHomeSource` với mốc tham chiếu của gói rồi so sánh từng byte với bản gốc. Nếu mã băm trùng với bảng kê, có thể dùng tệp đã kiểm để tái lập đúng phiên bản. Nếu khác, giữ riêng tệp trung gian để duyệt thay đổi nguồn, giấy phép và các cặp công trình trùng trước khi cập nhật gói. Ba bản gốc luôn lưu ngoài kho mã. Tệp độ lệch cùng mốc tham chiếu cho phép khôi phục vị trí.
