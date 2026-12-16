# Surroundings goldens (PR-2 & PR #54)

`src/test/surroundings-plan.test.ts` kiểm tra SHA-256 của `JSON.stringify(planSurroundings(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, tier))` cho từng mức chi tiết. Gói `778326b8…975a` có 138 tuyến OSM và 742 mặt bằng nhà trong khu vực 300 m, gồm 307 OSM, 6 Overture `2026-11-18.0`, 414 Overture/Google Open Buildings `2026-11-18.0` và 15 công trình khảo sát. Tệp `src/world/data/homeNeighborhood.enrichment.json` dùng phiên bản `osm-surroundings-2026-11-13`, `midFactor = 0.25` và hạt giống `20261113`.

| Tier | Trees | Props | SHA-256                                                            |
| ---- | ----: | ----: | ------------------------------------------------------------------ |
| low  |   150 |    80 | `5ed4c1dc0e12d4d4b6d06f93bdf6bbd1052c049867bccbc11a3b5a338b6123ce` |
| mid  |   240 |   200 | `d8e51c1dba6c0e990287ce00a3f30d81bd661086d5df83c82c3a40cd828be12f` |
| high |   240 |   333 | `807186274079c103bc3819f9880f5d31d80ba6e3edd6bc8cb3e02d9244aebb33` |

Ở mức `mid`, mô hình gồm 239 cây tạo theo quy tắc, 1 cây từ OSM và 200 vật thể trang trí. Cả 240 vị trí cây đều đáp ứng khoảng cách với đường và nằm trong giới hạn 400 cây của `mid`, nên `mid` và `high` có cùng số cây.

_PR #54 cập nhật mốc ngày 02/12/2026 sau khi dựng lại `homeNeighborhood.json` ngoại tuyến từ OSM, Overture và Open Buildings trong bán kính 300 m theo hệ ENU. Cả 15 công trình khảo sát, gồm `building-focal-home`, khớp dữ liệu trước khi dựng lại._

## What changes a golden

Any of these changes the hashes and must be an explicit, reviewed update of this file and the test literals, never a silent regeneration:

- the generator code in `src/world/enrichment/planSurroundings.ts` (spacing, offsets, rejection rules, PRNG keys, tier caps in `src/world/enrichment/schema.ts`);
- `generator` parameters or `pointFacts` in the layer file;
- re-running `scripts/osm-surroundings-snapshot.ts` (the OSM `sourceRevision` is part of each fact's provenance);
- gói dữ liệu chuẩn. Khi thay đổi gói này, cần có phê duyệt để cập nhật đồng bộ mốc G1 và toàn bộ bảng chuẩn trong tệp này. Thực hiện đầy đủ quy trình dựng lại ngoại tuyến và kiểm tra các mốc trong [hướng dẫn nguồn dữ liệu](./ATTRIBUTION.md). Dữ liệu `building-focal-home` #58 phải khớp từng byte.

The same test also checks that the plan is identical across repeated runs and under shuffled road/building order, and that `low ⊆ mid ⊆ high`.

## What it does not guard

Surroundings are decoration only. They are not colliders and are never passed to `buildPovRoute` or to life solids, so the POV route golden in `docs/POV_ROUTE_GOLDEN.md` is unaffected by construction (and is still asserted by `p9-pov-route-golden.test.ts`).

## Estimated building massing golden (PR-3)

Bài thử `src/test/planMassing.test.ts` đối chiếu SHA-256 của JSON chuẩn hóa từ `planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT)` với gói `778326b8…975a` và lớp bổ sung dùng hạt giống `20261113`, `floorHeight = 3.3`, `levelsWeights = [3, 4, 2, 1]`, `roofWeights = { corrugated: 4, flat: 3, terrace_tum: 3 }`, `homeExclusionRadius = 12`, `homeDominanceRadius = 30`, `homeMaxNeighbourLevels = 3`.

| Plan          | Items | Skipped (known / sourced heights) | SHA-256                                                            |
| ------------- | ----: | --------------------------------: | ------------------------------------------------------------------ |
| `planMassing` |   727 |                                15 | `0a3f26c4630a986fac6ab890be53a8901e0fb0b7cb3dae99847590fdaeb4e6ad` |

Bộ dựng khối ước tính bỏ qua 15 công trình khảo sát đã được chủ dự án cho phép sử dụng (`source: "survey"`, có thông tin xác minh về chiều cao hoặc từng phần). Mỗi khối trong số 727 khối còn lại mang `origin: "estimated_procedural"` và lùi 0,08 m vào trong đường bao để tránh giao nhau hoặc nhấp nháy ở tường chung. Đối chiếu với 742 công trình cho 0 trường hợp khối ước tính chồng lấn.

## Mốc đối chiếu chi tiết đường phố và vỉa hè nổi (PR-5 và PR #54)

`src/test/worldMesh.test.ts` tính SHA-256 sau khi dùng `JSON.stringify` cho kết quả của `planProceduralStreetTrim(HOME_NEIGHBORHOOD)` và `planRaisedSidewalks(HOME_NEIGHBORHOOD)` trên 138 tuyến OSM và 742 mặt bằng công trình.

| Phương án | Tứ giác vạch làn | Tứ giác viền ngõ | Đoạn vỉa hè nổi | SHA-256 |
| -------------------------- | -----------------: | ---------------: | -------------------: | ------------------------------------------------------------------ |
| `planProceduralStreetTrim` |               1102 |               83 |                    — | `2be6fda7293d9f6e0eab2a9ee34019de3671f8c05d40ecdf05b9de5daeda1969` |
| `planRaisedSidewalks`      |                  — |                — |                  404 | `cdc3a7d839f972d5deb7a9ec619bb1edc06ca9ad2c5968db9db471c557ee33c4` |

138 tuyến có `surface: "unknown"` được minh họa bằng 35 `primary_asphalt`, 26 `secondary_asphalt`, 20 `residential_asphalt` (11 `residential` và 9 `unknown`), 39 `service_pavement` và 18 `alley_concrete`. Cả 1.185 tứ giác chi tiết dùng chung `street-trim:instanced`, tắt nhận bóng và bỏ qua thao tác chọn.

Bật `setConfidenceVisible(true)` sẽ hiện vỉa hè có nguồn `raised-sidewalks:source` (`origin: "source"`) và ẩn vỉa hè ước tính `raised-sidewalks:mesh` (`origin: "estimated_procedural"`, một lưới trong `HOME_NEIGHBORHOOD`). Mặt vỉa hè cao 0,14 m, dải bó vỉa rộng 0,18 m nằm trong bề rộng vỉa hè. Các cạnh sắc có pháp tuyến hướng ra ngoài. Dốc dài 0,6 m hạ bằng mặt đường tại chỗ qua đường. Khoảng trống được kiểm từ mép bó vỉa đến hết mặt sau, với 0 trường hợp giao nhà.

## Procedural massing facades golden (PR-6)

`src/test/planMassing.test.ts` pins the canonical-JSON SHA-256 of `planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT))` (`balconyProbability = 0.6`, `shopProbabilityOnPrimary = 0.5`, `floorHeight = 3.3`):

| Plan                 | Balcony buildings | Primary-road shop buildings | Box instances | SHA-256                                                            |
| -------------------- | ----------------: | --------------------------: | ------------: | ------------------------------------------------------------------ |
| `planMassingFacades` |               171 |                          20 |           600 | `26902ea95bab5efc536c9c78cb15bf9d1bc0432360a6e84b310cbdf125fdc4c2` |

Các mặt tiền ước tính dùng chung một `InstancedMesh` tên `estimated-facades:instanced`, tắt đổ bóng và nhận bóng, bỏ qua `raycast` và ẩn khi bật `setConfidenceVisible(true)`. Đối chiếu với 742 công trình cho 0 trường hợp mặt tiền giao với công trình bên cạnh.

## Mốc đối chiếu các khối nhà minh họa của PR #54

Bài thử `src/test/planUrbanInfill.test.ts` kiểm tra SHA-256 của kết quả `planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT)` sau khi chuẩn hóa JSON. Thuật toán `v1` đặt nhà trong bán kính tối đa 280 m. Mỗi khối rộng 4–5,5 m, sâu 12–16 m, cao 2–4 tầng với 3,2 m mỗi tầng.

| Phương án         | Số khối | Phân vùng (`NW_cvl / SW_cvl / NW_out / SW_out / NE_out / SE_out`) | SHA-256                                                            |
| ----------------- | ----: | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| `planUrbanInfill` |   148 | `25 / 40 / 17 / 15 / 19 / 32`                                   | `cc069f2708dbe25a413d7b2ffd022ae922f93b213bb83d8ba6e955a4d2912c0e` |

Các khối mang nhãn `origin: "estimated_infill"` chỉ dùng làm cảnh nền và được vẽ trong tối đa hai nhóm `InstancedMesh`. `planMassing` xử lý công trình nguồn riêng. Công cụ chọn bỏ qua các khối nền và `setConfidenceVisible(true)` ẩn chúng khi xem độ tin cậy.
