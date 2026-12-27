# 每周数据刷新

目的：每周一次，把 `veggie-map/data/` 里的店铺、公交时刻表和核对信息更新一遍，结果以 pull request 的形式交给人审，不直接改主分支。

文件：

- `refresh.sh`：按顺序跑下面的步骤，只写 `veggie-map/data/` 和一个临时工作目录，不提交、不推送。在仓库根目录运行：`bash veggie-server/jobs/refresh.sh`。
- `refresh.yml.example`：GitHub Actions 草稿。故意没放在 `.github/workflows/` 里，所以现在什么都不会运行。要启用时复制过去（说明写在文件开头）。

## 步骤

| 步骤 | 命令 | 写出 | 来源 / 许可 | 大约耗时 |
| --- | --- | --- | --- | --- |
| 1. OSM 店铺 | `python3 -I tools/fetch_osm.py` | `data/osm-venues.json` | Overpass API，ODbL | 1 到 3 分钟 |
| 2. GTFS 时刻表 | 下载 `IDFM-gtfs.zip`，`python3 -I tools/build_transit.py --zip ... --feed-date ...` | `data/transit/network.json`、`bus.json`、`SOURCES.md` | IDFM，Licence Mobilités | 下载约 100 MB，处理 5 到 15 分钟 |
| 3a. Overture 新店 | `tools/freshness/overture.py --refresh`（要 duckdb，匿名读 S3） | 工作目录 `out/overture.json` | Overture Maps，CDLA-Permissive-2.0 | 几分钟 |
| 3b. SIRENE 关店 | `tools/freshness/sirene.py` | `out/sirene.json` | INSEE Sirene，Licence Ouverte | 视店数，接口有限速 |
| 3c. 卫生检查 | `tools/freshness/hygiene.py --refresh` | `out/hygiene.json` | Alim'confiance，Licence Ouverte | 1 分钟 |
| 3d. 官网关键词 | `tools/freshness/websites.py --max 300` | `out/websites.json` | 店铺自己的官网，只记事实不抄内容 | 5 到 10 分钟（每秒最多一个站） |
| 3e. 合并 | `tools/freshness/build.py` | `data/freshness.json` | 上面四步 | 秒级 |
| 4. 检查 | `tools/check_map_data.py` | 无（失败时退出码 1） | | 1 分钟 |

所有 Python 工具都用 `-I`（隔离模式）运行，因为它们读的是下载来的数据。工作目录通过 `FRESHNESS_WORK` 指给 freshness 工具。

不每周跑的：`build_greater_map.py`、`build_map_data.py`、`build_walk_net.py`、`build_buildings.py`（底图、街道和楼的形状，变化慢，每季度手动跑一次就够）。`build_demo_data.py` 是示例数据，不用刷新。

## 时间安排

- 每周一 03:17 UTC。IDFM 的 GTFS 一般在周末前后更新（以 `SOURCES.md` 里记下的 Last-Modified 为准，跑几周后再调整）。
- 整个任务限 90 分钟。

## 审核 PR 时看什么

- 店铺数量的变化：一周内少了几十家以上，多半是 Overpass 没返回完整结果，不要合并，重跑。
- `network.json` 里 `service_date` 和 `feed.published` 有没有更新；文件大小变化超过 20% 要看一下原因。
- `freshness.json` 里标记关店的数量有没有突然暴增。
- `check_map_data.py` 必须通过；server 的测试（`node --test veggie-server/test/`）也要过，它会检查 app 的意见选项和确认人数有没有被改得和服务器不一致。

## 和服务器的关系

服务器本身不参与刷新。以后如果要把用户的意见和核对结果也用进来（比如"两人以上说关门了"的店在刷新时标出来），可以在步骤 3 后面加一步：调用 `GET /api/checks?venue=...` 和 `GET /api/feedback/summary?venue=...`（只有数字），写进 `freshness.json` 的新字段。那需要一个只读的管理接口和 token，现在没有做。

## 出错时

- Overpass 超时或 429：`fetch_osm.py` 会重试；还不行就等下周，或者手动换 Overpass 实例。
- GTFS 下载失败：保留上周的文件，PR 里只会有其他变化。
- 任何一步失败，整个脚本停止（`set -e`），不会开 PR。
