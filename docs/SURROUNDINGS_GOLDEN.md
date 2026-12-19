# Surroundings goldens (PR-2, PR #54 & PR #55A)

`src/test/surroundings-plan.test.ts` kiểm tra SHA-256 của `JSON.stringify(planSurroundings(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, tier))` cho từng mức chi tiết. Gói `3b02f761…19c7` có 138 tuyến OSM và 931 mặt bằng nhà trong khu vực 300 m, gồm 368 OSM, 7 Overture `2026-11-18.0`, 541 Overture/Google Open Buildings `2026-11-18.0` và 15 công trình khảo sát. Tệp `src/world/data/homeNeighborhood.enrichment.json` dùng phiên bản `osm-surroundings-2026-11-13`, `midFactor = 0.25` và hạt giống `20261113`.

| Tier | Trees | Props | SHA-256                                                            |
| ---- | ----: | ----: | ------------------------------------------------------------------ |
| low  |   150 |    80 | `33929f7c48e901e782f44bb7c83dc33dd88470eda3f4f183bc6f76edbf2a21df` |
| mid  |   229 |   200 | `db81cd5c5e219ebb08de305ffa1e4a73e9a716ae53083719e4f13275fbdc7fcb` |
| high |   229 |   319 | `c691074d19c803232f4da1d0596472a37ae505ec63093f957aa5e1f2058ecf1f` |

Ở mức `mid`, mô hình gồm 228 cây tạo theo quy tắc, 1 cây từ OSM và 200 vật thể trang trí. Cả 229 vị trí cây đều đáp ứng khoảng cách với đường và nằm trong giới hạn 400 cây của `mid`, nên `mid` và `high` có cùng số cây.

_PR #55A cập nhật mốc ngày 16/12/2026 sau khi bổ sung bước phục hồi polygon gốc trong `pipeline/src/rebuild-home-300m.ts` (cắt phần lấn mặt đường/làn xe mặt đất với khoảng hở `0,05 m` và tỉa tường chung `< 25 %` an toàn chuỗi với khoảng hở `0,02 m` qua `pipeline/src/clip-polygon.ts`). Cả 15 công trình khảo sát, gồm `building-focal-home` (#58), giữ nguyên từng byte._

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

Bài thử `src/test/planMassing.test.ts` đối chiếu SHA-256 của JSON chuẩn hóa từ `planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT)` với gói `3b02f761…19c7` và lớp bổ sung dùng hạt giống `20261113`, `floorHeight = 3.3`, `levelsWeights = [3, 4, 2, 1]`, `roofWeights = { corrugated: 4, flat: 3, terrace_tum: 3 }`, `homeExclusionRadius = 12`, `homeDominanceRadius = 30`, `homeMaxNeighbourLevels = 3`, cùng trần tầng hậu inset (`minWidth < 2,2 m`, `minLocalNeck < 0,5 m` hoặc `area < 20 m²` → tối đa 1 tầng `3,3 m`; `area < 32 m²` → tối đa 2 tầng).

| Plan          | Items | Skipped (known / sourced heights) | SHA-256                                                            |
| ------------- | ----: | --------------------------------: | ------------------------------------------------------------------ |
| `planMassing` |   916 |                                15 | `5fdefc32e4ab599d18ed6896e507546bb0271688febab0accad6ac0cad44976e` |

Bộ dựng khối ước tính bỏ qua 15 công trình khảo sát đã được chủ dự án cho phép sử dụng (`source: "survey"`, có thông tin xác minh về chiều cao hoặc từng phần). Trong 916 khối `origin: "estimated_procedural"` còn lại, bước thu biên bảo toàn hình học lùi `0,08 m` cho 905 khối, `0,04 m` cho 5 khối, `0,02 m` cho 5 khối và giữ nguyên `0,00 m` cho 1 khối để tránh giao nhau hoặc nhấp nháy ở tường chung. Đối chiếu với 931 công trình cho 0 trường hợp khối ước tính chồng lấn.

## Mốc đối chiếu chi tiết đường phố và vỉa hè nổi (PR-5, PR #54 & PR #55A)

`src/test/worldMesh.test.ts` tính SHA-256 sau khi dùng `JSON.stringify` cho kết quả của `planProceduralStreetTrim(HOME_NEIGHBORHOOD)` và `planRaisedSidewalks(HOME_NEIGHBORHOOD)` trên 138 tuyến OSM và 931 mặt bằng công trình.

| Phương án | Tứ giác vạch làn | Tứ giác viền ngõ | Đoạn vỉa hè nổi | SHA-256 |
| -------------------------- | -----------------: | ---------------: | -------------------: | ------------------------------------------------------------------ |
| `planProceduralStreetTrim` |               1102 |               83 |                    — | `2be6fda7293d9f6e0eab2a9ee34019de3671f8c05d40ecdf05b9de5daeda1969` |
| `planRaisedSidewalks`      |                  — |                — |                  413 | `77c717e1006d369c1d58d7459641c18d5320d8e88f0bba93381a5b674ee0440c` |

138 tuyến có `surface: "unknown"` được minh họa bằng 35 `primary_asphalt`, 26 `secondary_asphalt`, 20 `residential_asphalt` (11 `residential` và 9 `unknown`), 39 `service_pavement` và 18 `alley_concrete`. Bộ sinh mặc định tạo 1.185 tứ giác. Cảnh G1 dùng số làn riêng của từng nhánh giao lộ ngay cả khi thiếu lớp khối nhà, nên có 1.028 tứ giác vạch làn và 83 tứ giác viền ngõ. Cả 1.111 tứ giác dùng chung `street-trim:instanced`, tắt nhận bóng và bỏ qua thao tác chọn.

Bật `setConfidenceVisible(true)` sẽ hiện vỉa hè có nguồn `raised-sidewalks:source` (`origin: "source"`) và ẩn vỉa hè ước tính `raised-sidewalks:mesh` (`origin: "estimated_procedural"`, một lưới trong `HOME_NEIGHBORHOOD`). Mặt vỉa hè cao 0,14 m, dải bó vỉa rộng 0,18 m nằm trong bề rộng vỉa hè. Các cạnh sắc có pháp tuyến hướng ra ngoài. Dốc dài 0,6 m hạ bằng mặt đường tại chỗ qua đường. Khoảng trống được kiểm từ mép bó vỉa đến hết mặt sau, với 0 trường hợp giao nhà.

## Procedural massing facades golden (PR-6)

`src/test/planMassing.test.ts` pins the canonical-JSON SHA-256 of `planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT))` (`balconyProbability = 0.6`, `shopProbabilityOnPrimary = 0.5`, `floorHeight = 3.3`):

| Plan                 | Balcony buildings | Primary-road shop buildings | Box instances | SHA-256                                                            |
| -------------------- | ----------------: | --------------------------: | ------------: | ------------------------------------------------------------------ |
| `planMassingFacades` |               160 |                          25 |           557 | `6ae238c060ce13afa5f5c25004c85082987d7518c1a79cf16c3770ef2f3b2d30` |

Các mặt tiền ước tính dùng chung một `InstancedMesh` tên `estimated-facades:instanced`, tắt đổ bóng và nhận bóng, bỏ qua `raycast` và ẩn khi bật `setConfidenceVisible(true)`. Đối chiếu với 931 công trình cho 0 trường hợp mặt tiền giao với công trình bên cạnh.

## Mốc đối chiếu các khối nhà minh họa của PR #54 & PR #55A

Bài thử `src/test/planUrbanInfill.test.ts` kiểm tra SHA-256 của kết quả `planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT)` sau khi chuẩn hóa JSON. Thuật toán `v1` đặt nhà trong bán kính tối đa 280 m. Mỗi khối rộng 4–5,5 m, sâu 12–16 m, cao 2–4 tầng với 3,2 m mỗi tầng.

| Phương án         | Số khối | Phân vùng (`NW_cvl / SW_cvl / NW_out / SW_out / NE_out / SE_out`) | SHA-256                                                            |
| ----------------- | ----: | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| `planUrbanInfill` |   116 | `13 / 34 / 11 / 11 / 17 / 30`                                   | `77f0934798c4284f4fdc01cab37437fbb4e2c51c9fec59884aef4658d14bb5a2` |

Các khối mang nhãn `origin: "estimated_infill"` chỉ dùng làm cảnh nền và được vẽ trong tối đa hai nhóm `InstancedMesh`. `planMassing` xử lý công trình nguồn riêng. Công cụ chọn bỏ qua các khối nền và `setConfidenceVisible(true)` ẩn chúng khi xem độ tin cậy.
