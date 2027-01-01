# veggie-server：素食地图的小后端

`veggie-map/` 是纯静态原型，没有服务器。下面五件事离开服务器做不了，这个文件夹就是为它们准备的：

1. 「给我们提意见」：现在只存在用户自己的设备上（`state.myFeedback`），我们看不到。
2. 「还开着吗 / 还是素的吗」：现在只有用户自己的回答（`state.myChecks`），"两个人说了才算确认"的规则没法真正生效。
3. 公交实时下一班：要调用 IDFM 的 PRIM 接口，需要 API key，key 绝不能放进浏览器。由服务器统一去拉，用户只读服务器里的数据，所以用户再多，PRIM 调用次数也不会变（见下面的「实时数据：中心拉取」和 `LOADTEST.md`）。
4. 每周刷新数据（OSM 店铺、GTFS 时刻表、核对信息），见 `jobs/refresh.md`。
5. 店铺列表每天自动更新：服务器每天向 Overpass 发一次查询，app 从服务器拿列表，用户从不直接调用 OpenStreetMap 的服务（见下面的「店铺列表：每天更新一次」）。
6. 用户报告和店家更正：店铺页上一键报告「今天没开」等，店主提交更正；更正必须经人工审核才显示（见下面的「店家更正和用户报告」）。
7. 店家官网的营业时间、电话和节假日休息通知：服务器每晚按固定规则去看店家自己的网站（见下面的「店家官网：定时抓取」）。

只用 Node 22 自带的模块（`node:http`、`node:sqlite`、`node:crypto`），没有任何 npm 依赖，不用 `npm install`。

## 本地运行

需要 Node 22.5 或更新（本机测过 v22.24.0）。`node:sqlite` 在 Node 22 里还标着"实验性"，启动时会打印一行 ExperimentalWarning，不影响使用。

```sh
cd veggie-server
HASH_SECRET=随便一长串本地用的字 node src/server.js
# 另开一个终端
curl http://127.0.0.1:8787/healthz
```

跑测试（在仓库根目录）：

```sh
node --test veggie-server/test/
```

共 87 个测试（其中 11 个是店家官网的定时抓取：时段分布、robots.txt、调度、304 和同样内容、Retry-After 退避、robots 禁止和 Crawl-delay 间隔、失败计数和放慢、每晚预算和开关、/api/site-facts 的 ETag，以及调用真实 Python 读取器的端到端；14 个是用户报告和店家更正：每个接口、按设备和按 IP 的限流、显示门槛、「今天没开」只算当天、邮箱 90 天删除、审核通过和驳回；8 个是每天的店铺列表：和 `tools/fetch_osm.py` 同样的查询框和字段、正常更新和变化记录、规定时间前不查、429 后换第二个实例、每天最多 3 次（重启也不会多）、缩水保护、坏回复、gzip 和 ETag/304）：输入校验、和 app 常量是否一致、限流、CORS、请求体大小、两人确认规则、时间窗口、过期删除、SIRI 解析（含一条真实 PRIM 返回）、中心拉取的调度（间隔、热门站的过期和上限、按站拉、失败后 10 秒不再问、熔断、开关、每秒最多 4 次且同时最多 2 个、夜间放慢、按 PRIM 配额头摊平和分级、两种 429、计数重启后不丢）、对着假 PRIM 服务器的配额倒数和缓存命中、用户请求绝不触发 PRIM 调用、ETag 和 304、过期标记、SSE 推送、单独线程解析、旧的按需代理。测试不联网，PRIM 换成假服务器（`test/fake-prim.js`）。

## 接口

所有接口收发 JSON。POST 必须带 `Content-Type: application/json`，请求体最大 `MAX_BODY_BYTES`（默认 4 KB），超了回 413。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/healthz`（或 `/api/health`） | 健康检查：数据库是否正常、PRIM key 是否配置、今天用了多少次 PRIM |
| POST | `/api/feedback` | 收一条意见 |
| GET | `/api/feedback/summary?venue=n123` | 某家店的意见数量（只有数字，不返回文字）；`venue=` 为空表示关于 app 本身的意见 |
| POST | `/api/checks` | 记下一台设备对「还开着吗 / 还是素的吗」的回答，返回汇总 |
| GET | `/api/checks?venue=n123` | 这家店的汇总 |
| GET | `/api/departures?stop=IDFM:473921` | 某个站的下一班车（从服务器的快照里读，不会触发 PRIM 调用） |
| GET | `/api/departures/stream?stops=IDFM:1,IDFM:2` | 可选：用 Server-Sent Events 推送最多 10 个站的更新（默认关闭） |
| GET | `/api/venues` | 每天更新的店铺列表（服务器存的最后一份合格列表，不会触发 Overpass 调用） |
| GET | `/api/venues/changes` | 最近 30 天每天新增、删除、改动的店铺 id |
| GET | `/api/site-facts` | 从店家官网读到的营业时间、电话和休息通知（格式同 `veggie-map/data/site-facts.json`，强 ETag、gzip、304，同 `/api/venues`） |
| POST | `/api/reports` | 一条一键报告（今天没开、永久关门了、营业时间不对、电话不对、能吃素、其实不能吃素） |
| GET | `/api/reports/summary?venue=n123` | 某家店的报告汇总（只给过了门槛的部分）；不带 `venue` 时是所有店的精简汇总（带 ETag） |
| POST | `/api/owner-updates` | 店主提交的更正，进审核队列，绝不自动公开 |
| GET | `/api/overrides` | 已审核通过的店家更正（带 ETag），app 叠加在店铺数据上 |

### POST /api/feedback

```json
{"venueId": "n123", "issues": ["hours", "veg"], "note": "周一不开门", "appVersion": "0.3.0"}
```

- `venueId`：OSM 店铺 id（`n`/`w`/`r` 加数字）或 Overture 新店 id（`ovt:` 加 UUID）；空字符串表示关于 app 本身。示例店（假数据）的 id 会被拒绝。
- `issues`：只能是 `place`、`hours`、`closed`、`veg`、`other`，和 `veggie-map/js/store.js` 的 `FEEDBACK_ISSUES` 一样（测试会检查两边是否一致）。不能重复；关于 app 的意见不能带 issues。
- `note`：去掉首尾空格后最多 500 字（`FEEDBACK_LIMITS.note`）。issues 和 note 至少要有一个。
- app 收到不认识的选项会悄悄丢掉；服务器更严格，直接回 400 和错误码（例如 `unknown_issue`、`note_too_long`、`empty`），方便发现客户端出了问题。
- 店名不收（有 id 就够了）。
- 成功回 `201 {"ok": true, "id": 1}`。同一个 IP 每小时最多 `FEEDBACK_PER_HOUR` 条（默认 6），超了回 429 和 `Retry-After`。

### POST /api/checks

```json
{"venue": "n123", "device": "随机生成的设备号", "open": "yes", "veg": null}
```

- `device`：app 第一次用时自己随机生成的一串字（16 到 64 个字母、数字、`-`、`_`），比如 `crypto.randomUUID()`。它不对应任何人，服务器只存它的哈希。
- `open` / `veg`：`"yes"`、`"no"`，或 `null`（撤回之前的回答，对应 app 里"再点一次就撤回"）。不写这个字段表示不改。
- 每台设备每个问题只留最新的一条回答，所以同一台设备点十次也只算一个人。
- 汇总只算最近 `CHECK_WINDOW_DAYS`（默认 90 天）内的回答。一个答案算"社区确认"的条件：至少 2 台不同设备（`CONFIRMS_NEEDED`，和 `veggie-map/js/trust.js` 一致）给了这个答案，而且给这个答案的设备比给相反答案的多。
- 返回：

```json
{"venue": "n123", "needed": 2, "windowDays": 90,
 "open": {"yes": 2, "no": 0, "confirmed": "yes", "last": "2027-01-19T08:00:00.000Z"},
 "veg":  {"yes": 1, "no": 0, "confirmed": null, "last": "2027-01-19T08:00:00.000Z"}}
```

- 每个 IP 每小时最多 `CHECKS_PER_HOUR` 次（默认 60）。

### GET /api/departures

- `stop` 可以是 PRIM 的写法 `STIF:StopPoint:Q:<数字>:`（站台）、`STIF:StopArea:SP:<数字>:`（站），也可以是 IDFM GTFS 的写法 `IDFM:<数字>`、`IDFM:monomodalStopPlace:<数字>`，服务器会换成 PRIM 的写法。GTFS id 和 PRIM id 的对应关系是按 PRIM 文档"Identification des objets"页推的。真实 key 已经确认 `STIF:StopPoint:Q:22364:` 和 `STIF:StopArea:SP:71264:` 能用，但 GTFS 的 `IDFM:<数字>` 和它们的对应还要多核对几个站。
- 有数据时返回：

```json
{"stop": "IDFM:473921", "at": "2027-01-19T08:00:05.120Z", "fetchedAt": "2027-01-19T08:00:05.300Z",
 "stale": false, "source": "stop",
 "credit": "Île-de-France Mobilités (PRIM), Licence Mobilités",
 "departures": [{"line": "IDFM:C01371", "direction": "Château de Vincennes",
                 "expected": "2027-01-19T08:01:30.000Z", "aimed": null, "status": "onTime"}]}
```

  - `line` 已经从 SIRI 的 `STIF:Line::C01371:` 换成 GTFS 的 `IDFM:C01371`，可以直接对上 GTFS 的 route_id。最多 20 班，按时间排，已经开走超过 1 分钟的去掉。
  - `at` 是 PRIM 返回数据的时间（PRIM 有时从自己的缓存回答，可能已经旧了约 30 秒）；`fetchedAt` 是我们服务器拿到它的时间，"过期"按它算。`stale: true` 表示超过 3 个拉取间隔没更新了。旧数据最多保留 `STALE_KEEP_MINUTES`（30）分钟，期间照样返回（标 `stale`），用户不用等。Licence Mobilités 要求显示更新时间，过期数据要标出来，所以 app 要显示"更新于 hh:mm"，`stale` 时写"可能不是最新"。
  - `source`：`stop` 来自单站请求，`global` 来自全网请求。
  - `credit` 是许可证要求的署名，app 的实时面板和"数据来源"页要显示。
- 还没有数据时返回 200：`{"pending": true, "covered": true, "hint": "timetable", "departures": []}`，表示调度器几秒内会去拉，app 先显示时刻表，5 秒后再问。`covered: false` 表示这个站暂时不会有实时数据，app 显示时刻表；`reason` 说明原因：`full`（热门站满了）、`not_in_feed`（全网返回里没有它）、`quota`（PRIM 配额快用完，停止自动调用到重置）、`breaker`（PRIM 连续出错，暂停 60 秒）、`off`（开关关了）。有旧数据但因为这些原因不刷新时，也会带 `reason`。
- 响应头：`ETag`，带 `If-None-Match` 再问时没变就回 304；`Cache-Control: public, max-age=15, stale-while-revalidate=30, stale-if-error=300`。浏览器和 CDN 15 秒内直接用，之后 30 秒内可以先给旧的、后台再问，我们出错时 5 分钟内继续给旧的。数据过期时是 `max-age=5, stale-if-error=300`，还没数据时是 `max-age=5`（pending）或 `max-age=15`。
- 前面放 Cloudflare 时：**不要加 `s-maxage`**，Cloudflare 看到它就不再给旧数据（stale-while-revalidate 失效）。边缘缓存时间用 Cloudflare 的 Cache Rules 单独设成约 20 秒，缓存键只用路径和 `stop` 参数。CloudFront、Fastly 可以直接认 `max-age`。CDN 保护的是我们的服务器；PRIM 配额靠下面的调度器保护，和 CDN 无关。
- 用户请求从来不会触发 PRIM 调用，只是告诉调度器"有人在看这个站"。
- 没配 `PRIM_API_KEY`：回 503 `no_key`。
- key 只放在服务器发给 PRIM 的 `apikey` 请求头里，从不写进返回内容和日志。
- 每个 IP 每分钟最多 `DEPARTURES_PER_MINUTE` 次（默认 30）。前面有 CDN 时，这里看到的是 CDN 的 IP，要靠 CDN 自己限流。

### GET /api/departures/stream（可选，默认关闭）

`STREAMS_MAX` 大于 0 才打开。`?stops=` 最多 `STREAM_MAX_STOPS`（10）个站，逗号分隔。回的是 `text/event-stream`：已经有数据的站马上发一条 `event: departures`（`data` 和上面的 JSON 一样），之后快照里这个站一变就再发一条；每 25 秒发一行 `: ping` 保持连接，同时让这些站保持"有人在看"。每个 IP 最多 `STREAMS_PER_IP`（4）条，满了回 429；总数满了回 503。

为什么默认关闭：数据源本身每 60 到 90 秒才变一次，app 每 30 秒用普通 GET 问一次，新鲜度一样。普通 GET 可以被 CDN 缓存，SSE 不行，而且每个用户要一直占一条连接。以后做"实时看板"一类的页面再打开。

### GET /api/venues

```json
{"meta": {"updatedAt": "2027-01-19T04:10:02.000Z", "source": "OpenStreetMap contributors (ODbL)", "count": 2189,
          "osmBase": "2027-01-19T03:59:00Z", "attribution": "© OpenStreetMap contributors"},
 "venues": [{"id": "n11708469020", "name": "...", "lat": 48.860766, "lon": 2.345498, "kind": "vegetarian", "...": "..."}]}
```

- `venues` 和 `veggie-map/data/osm-venues.json` 的 `venues` 完全同样的格式（同样的字段名、`n123`/`w123` id、`dep`/`commune`/`arr`、`hours`、`website`、`phone`、`edited`……，同样的排序）。
- `updatedAt` 是服务器最后一次成功更新的时间；`osmBase` 是 Overpass 说的 OSM 数据时间。还没成功更新过时，返回 app 自带的 `osm-venues.json`（`updatedAt` 用它的 `fetched`）。
- 客户端带 `Accept-Encoding: gzip` 时回 gzip（2189 家约 157 KB，未压缩约 0.9 MB）。强 ETag，gzip 和未压缩各一个；带 `If-None-Match` 再问时没变就回 304。`Cache-Control: public, max-age=3600, stale-while-revalidate=86400`，`Vary: Accept-Encoding`。
- 没有任何列表（没有上次的文件，`VENUES_SEED_FILE` 也读不到）时回 503 `no_venues`。

`GET /api/venues/changes` 返回 `{"days": [{"day": "2027-01-19", "at": "...", "osmBase": "...", "count": 2189, "added": ["n1"], "removed": [], "changed": ["n5324631705"]}]}`，新的在前，只留 30 天。`changed` 指这条记录的任何字段变了（营业时间、网站、`edited` 日期等）。

### 旧的按需代理（只用于开发）

`PRIM_MODE=ondemand` 时恢复旧做法：用户请求一个站，服务器就去问 PRIM（每站缓存 `PRIM_CACHE_SECONDS` 秒，同一时刻多个请求只问一次）。调用量随用户涨（100 万日活约每天 510 万次，见 `LOADTEST.md`），不要在正式环境用。这个模式下 `PRIM_DAILY_LIMIT` 大于 0 才有我们自己的上限，默认没有。

## 实时数据：中心拉取

服务器里有一个调度器（`src/poller.js`），它是唯一会调用 PRIM 的地方，按自己的时间表把结果放进内存里的快照（`src/snapshot.js`）。用户只读快照。所以每天的 PRIM 调用次数由设置决定，和用户数无关。

三种做法，用 `PRIM_MODE` 选：

| 模式 | 做法 | 每天调用 PRIM | 现状 |
| --- | --- | --- | --- |
| `hot`（默认） | 只拉最近 `HOT_WINDOW_MINUTES`（15）分钟有人看过的站，每站每 `POLL_STOP_SECONDS`（60）秒一次，同时最多 `HOT_MAX_STOPS`（300）个站。调用均匀分散，两次之间至少隔 1/`PRIM_MAX_PER_SECOND`（4）秒，也就是 250 毫秒，同时最多 `PRIM_MAX_CONCURRENT`（2）个 | 最多 min(300/60, 4) × 86,400 = 345,600；夜间放慢（默认开）时最多 307,800；再受 PRIM 配额限制（见下） | 已用真实 key 测过单站接口。需要先把单站配额提到每天 100 万次 |
| `global` | 每 `POLL_GLOBAL_SECONDS`（90）秒拉一次全网（estimated-timetable），夜间 `NIGHT_START`–`NIGHT_END`（01:30–05:00，巴黎时间）每 `NIGHT_POLL_SECONDS`（300）秒一次。在单独的线程里解析，不卡用户请求 | 20.5 小时 × 3600 / 90 + 3.5 小时 × 3600 / 300 = 862 | 要等 IDFM 回复：不带参数调用时车次列表是空的，`LineRef=ALL` 是猜的 |
| `hybrid` | 全网为主，全网返回里没有的站再用单站请求补上 | 862 + 补的站 | 同上 |

计算每天调用次数的公式：

- 全网：86,400 ÷ 间隔秒数（有夜间放慢时，夜里的部分改用夜间间隔）。每 60 秒是 1,440 次，每 90 秒是 960 次，每 90 秒加夜间放慢是 862 次。
- 热门站：min(热门站数 ÷ 间隔秒数, 每秒上限) × 86,400。100 个站每 60 秒是 144,000 次；240 个站以上被每秒 4 次卡住，是 345,600 次（这时每个站实际约每 75 秒刷新一次）。夜间（每站 300 秒一次）也算上时：20.5 × 3600 × 4 + 3.5 × 3600 × 1 = 307,800 次。
- 再加上 PRIM 配额：一天最多用到"配额 − 保留量"。配额 1,000 时最多 950 次（模拟里 1,000 和 10,000 日活都正好 950 次），配额 100 万时被每秒 4 次卡住，用不到 35%。
- 旧的按需代理：大约是"不同站数 × 每个站被看的分钟数 × 60 ÷ 45"，随用户涨。

热门站的规则：

- 用户请求一个快照里没有的站，这个站就变成"热门"，返回 `pending`；调度器下一次轮到它时去拉。
- 15 分钟没人请求就不再拉；数据再保留 30 分钟（`STALE_KEEP_MINUTES`），期间有人问就给旧的（标 `stale`）并重新变成热门站。
- 给了 `STOP_AREAS_FILE` 时，站台按所属的站（`STIF:StopArea:SP:...`）来拉：一个站一次请求就包含经过它的所有线路，同一个站的几个站台只占一个位置、只花一次调用，返回里各站台的数据也一起写进快照。
- 同一个站同一时刻最多一个请求在路上；失败的站 10 秒内不再问（避免失败被重试放大）。
- 300 个位置都满了时，新站先排队（返回 `covered: false`，显示时刻表），等有站过期再进来。模拟发现"挤掉最久没人看的站"会互相挤，最后几乎谁也拿不到数据，所以不这么做。

不超 PRIM 配额（这是 PRIM 自己的配额，不是我们设的上限）。做法参考了 PRIM 自己的建议（把调用摊到一天里）、IETF 限流响应头草案（https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/）、Entur 对两种 429 的区分（https://developer.entur.no/docs/open-services/journey-planner/rate-limiting）、AWS 的退避加随机抖动（https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/）和 Cloudflare 的缓存说明（https://developers.cloudflare.com/cache/concepts/revalidation/）：

- 每秒：PRIM 新账号每秒 5 次，但不知道它按固定窗口还是滑动窗口算，恰好 5 次可能在窗口边上被算成 6 次，所以我们最多每秒 4 次（相邻两次至少 250 毫秒），同时最多 2 个请求在路上。调度器排队的就是"热门站"名单，名单最多 300 个，满了新站直接给时刻表，不排队。
- 每天：每个 PRIM 回复都带配额头（`x-ratelimit-limit-day`、`x-ratelimit-remaining-day`、`ratelimit-reset` = 到重置还有几秒，实测是到 UTC 0 点；2026-12-27 06:31:16Z 测到 62,877 秒），两个接口分开计。调度器每次收到回复都读（`src/ratelimit.js`），以 PRIM 的数为准，不以我们自己的计数为准（同一个 key 在别处用掉的也算进去）。
- **PRIM 缓存命中也扣配额**：实测 `x-cache-status: Hit` 的回复，`x-ratelimit-remaining-day` 照样从 1000 变成 999。所以我们这边的缓存不能省，而且刷新间隔低于 30 秒也换不来更新的数据。
- 摊平公式（每次要发请求前算一次）：

  ```
  保留量 = max(50, 每日配额 × 5%)
  每秒允许 = (x-ratelimit-remaining-day − 保留量) ÷ ratelimit-reset
  实际刷新间隔 = max(POLL_STOP_SECONDS, 热门站数 ÷ 每秒允许)
  ```

  例：配额 1,000，巴黎上午 9 点剩 900、到重置 57,600 秒：每秒允许 850 ÷ 57,600 ≈ 0.0148 次，5 个站时每站约 340 秒刷新一次，1 个站约 68 秒。配额 1,000 时实时数据只够少数几个站，这是算术决定的，所以要申请提额。
- 按已用比例分级（已用 = 1 − 剩余 ÷ 配额）：

  | 已用 | 做法 |
  | --- | --- |
  | 50% | 记一行日志（每天一次） |
  | 80% | 刷新间隔翻倍，而且只刷新"正在看"的站（`ON_SCREEN_SECONDS`，90 秒内有人问过）；没人在看的站不花配额 |
  | 95%，或剩余不超过保留量 | 停止所有自动调用直到重置；用户拿到旧数据（标 `stale`）或时刻表（`reason: quota`）。保留量留给人工排查 |

- 429：剩余为 0（或没给剩余）说明当天配额用完了，这个接口暂停到 `ratelimit-reset`，**不重试**（每次重试都扣配额）；剩余还大于 0 说明是每秒超了，等 1 到 2 秒（随机）重试一次，只重试一次。
- 熔断：一个接口连续失败 5 次，或者 30 秒内至少 4 次里有一半失败（网络错误、超时、5xx、401/403），就停 60 秒，然后放一个试探请求，成功就恢复，失败再停 60 秒。429 不算失败（它由上面的配额规则处理）。
- 开关：`PRIM_ENABLED=0` 时完全不调用 PRIM（重启生效）；`PRIM_KILL_FILE` 指向的文件存在时也停，删掉文件就恢复，不用重启（每次调用前检查）。停的时候用户照样拿旧数据或时刻表（`reason: off`）。
- PRIM 还没回复过的时候（比如刚启动），用 `PRIM_QUOTA_STOP` / `PRIM_QUOTA_GLOBAL` 和我们自己的计数代替。当天的计数存在 SQLite 的 `prim_calls` 表里，重启也不会丢。
- 全网请求出错时退避：每连续失败一次，间隔翻倍，最多 30 分钟；401/403（key 不对或没订阅）时很久才重试一次。

`/healthz` 的 `realtime` 部分可以看到：当前模式、开关是否关着、今天各接口调用了多少次、计划每天多少次、PRIM 配额头说还剩多少（`primQuota`：级别、剩余、保留量、每秒允许、重置时间、上一次的 `x-cache-status`）、熔断状态（`breaker`）、是否在夜间、热门站有几个、满了以后排队了几次、快照里有几个站、占多少内存、上一次全网拉取的耗时。

全网模式的解析：一次全网返回可能有几十 MB（第三方实测 25 MB，gzip 后 1.9 MB；按 GTFS 估算的最坏情况约 190 MB）。下载和解析放在单独的线程里（`src/global-worker.js`），每次拉完线程就结束，内存全部还回去。25 MB 时约 0.8 秒处理完，给用户服务的主线程最多停 37 到 100 毫秒（详见 `LOADTEST.md`）。`STOP_AREAS_FILE` 可以给一个 JSON 文件 `{"STIF:StopArea:SP:<n>:": ["STIF:StopPoint:Q:<m>:", ...]}`，全网数据就会把各站台的车次也合到所属的站。

PRIM 数据的许可（Licence Mobilités）：我们的接口只给自己的 app 用（`ALLOWED_ORIGINS` 限定来源），不作为公共 API 开放。每个回复都带 `credit` 署名。要显示更新时间，过期数据要标出来。

SIRI Lite 的格式参考的是 PRIM 官方文档（"Prochains passages" 接口）：

- 接口页：https://prim.iledefrance-mobilites.fr/marketplace/stop-monitoring
- 返回示例（站台级）：https://prim.iledefrance-mobilites.fr/en/aide-et-contact/documentation/prise-en-main-des-api/prise-en-main-des-api-prochains-passages/exemple-de-reponses-niveau-quai-retour
- 返回字段说明：https://prim.iledefrance-mobilites.fr/en/aide-et-contact/documentation/prise-en-main-des-api/prise-en-main-des-api-prochains-passages/prise-en-compte-de-la-reponse
- 站点 id 写法：https://prim.iledefrance-mobilites.fr/en/aide-et-contact/documentation/prise-en-main-des-api/prise-en-main-des-api-prochains-passages/identification-des-objets

说明：这几页在本机被 Cloudflare 人机验证挡住（403），没能打开原文核对。2026-12-27 用真实 key 抓了一条站台级返回，存成 `test/fixtures/prim-real-stop-point.json`，解析器用它测过。另一个样例 `test/fixtures/stop-monitoring.json` 是按 SIRI Lite 的通用结构（`Siri.ServiceDelivery.StopMonitoringDelivery[].MonitoredStopVisit[].MonitoredVehicleJourney.MonitoredCall`，文字字段包成 `{"value": ...}` 或 `[{"value": ...}]`）手写的，里面的 id、站名、时间都是占位，不是从 PRIM 拿的。解析器对文字字段的三种包法都接受。拿到 key 后第一件事：抓一条真实返回，替换或补充这个样例，再跑测试。

## 店铺列表：每天更新一次

`src/venues-job.js` 每天（巴黎时间 `VENUES_HOUR` 点以后，默认 5 点）向 Overpass 发**一次**查询，用户请求从不触发它。查询和 `veggie-map/tools/fetch_osm.py` 一样：`amenity` 为 restaurant、cafe、fast_food、ice_cream，或 `shop=bakery`，并且 `diet:vegan` 或 `diet:vegetarian` 是 yes/only/limited；范围是 `data/map/greater-outline.json` 外框加 0.005 度（`48.683,2.141,49.017,2.621`）。工具把这个框切成 6 块分 6 次问，服务器整框只问 1 次，结果相同。整理（`src/venues.js`）是 `fetch_osm.py` 的 `normalise()` 逐行移植过来的：同样用 `data/map` 里的区、省、市镇多边形判断 `dep`/`commune`/`arr`，同样去掉关门的、没名字的、四个省以外的店。2026-12-27 用同一份真实 Overpass 回复对比过：Python 工具和服务器得到的 2189 条记录逐字节相同。

遵守 Overpass 的使用规则（https://wiki.openstreetmap.org/wiki/Overpass_API ）：

- 每天一次；`User-Agent` 只写 app 的名字和用途（`veggie-map-server/0.1 (daily refresh of a vegetarian venue map; one query a day)`），不带任何人的名字或邮箱。
- 查询里写 `[timeout:180]`，客户端超时 `VENUES_TIMEOUT_MS`（200 秒）。
- 失败（网络错误、超时、429、504 和其他非 200、不是 JSON、带 `remark` 错误的半截回复、缺字段）后先停 10 分钟，第二次失败后停 60 分钟；回复带 `Retry-After` 时按它等（最多 3 小时）。第一次问第一个实例，**只有失败后**第二次才问第二个实例，第三次回到第一个。
- 巴黎时间每天最多 3 次。次数写在 `VENUES_STATE_FILE`，重启也不会多问。

缩水保护：新列表为空、比上一份合格列表少了超过 `VENUES_MAX_SHRINK_PERCENT`（10%），或者校验不过（id 不是 `n`/`w`/`r` 加数字、id 重复、坐标在框外、`kind` 或 `dep` 不认识、没有市镇），就不用它，继续给上一份，并在日志里写原因。这种情况当天不再重试（再问一次多半还是一样），第二天照常。

文件（路径都可以用环境变量改）：`VENUES_FILE` 是最后一份合格列表（就是 `/api/venues` 的内容），`VENUES_CHANGES_FILE` 是 30 天的变化记录，`VENUES_STATE_FILE` 是当天问了几次。都是先写临时文件再改名，不会留下半个文件。启动时先读 `VENUES_FILE`，没有就读 `VENUES_SEED_FILE`（默认 app 自带的 `veggie-map/data/osm-venues.json`），所以第一天就有缩水保护的基准。

没有跟着每天更新的：`veggie-map/data/freshness.json`（Overture、Sirene、卫生检查的核对）、`site-facts.json`、`menu-counts.json` 这些是单独的文件，`osm-venues.json` 本身不带这些字段，所以服务器的列表也不带，那几个文件保持原样，还是按 `jobs/refresh.md` 每周重建（`site-facts.json` 现在另由服务器每晚更新，见「店家官网：定时抓取」）。每天新出现的店在它们重建之前没有这些核对信息。

app 这边：`veggie-map/js/store.js` 只在页面里有 `<meta name="veggie-api" content="...">` 时才问 `/api/venues`（3 秒超时；content 写服务器地址，同源写 `/`；没有这个标签或为空就是静态版本，不发请求），拿不到就用自带的 `data/osm-venues.json`。列表页、地图和店铺页上已有的数据日期（"数据 {day}"）显示的是 `osmBase`，所以服务器更新以后它自己就会变。app 和服务器不同源时，要把 app 的网址写进 `ALLOWED_ORIGINS`。

## 店家更正和用户报告

两条让真人改正店铺信息的路，都不需要账号，都不收个人信息（除了店主自愿留下、只用来核实的邮箱）。

### POST /api/reports

```json
{"venueId": "n123", "kind": "hours_wrong", "device": "app 随机生成的设备号", "note": "周一休息"}
```

- `kind`：`closed_today`（今天没开）、`closed_forever`（永久关门了）、`hours_wrong`（营业时间不对）、`phone_wrong`（电话不对）、`veg_yes`（能吃素）、`veg_no`（其实不能吃素）。和 `veggie-map/js/reports.js` 的 `REPORT_KINDS` 一样（测试会对比）。
- `note`：只有 `hours_wrong` 可以带，最多 80 字，写实际营业时间；只进审核队列，从不公开。
- `device`：和 `/api/checks` 一样，app 第一次发报告时随机生成，服务器只存哈希。同一台设备对同一家店的同一种报告只算一次（再报只更新时间）；`veg_yes` 和 `veg_no` 互相替换。
- 限流：每个 IP 每小时 `REPORTS_PER_HOUR` 次（默认 30），每台设备每小时 `REPORTS_PER_DEVICE_HOUR` 次（默认 10），超了回 429 和 `Retry-After`。
- 成功回 `201 {"ok": true, "summary": {...}}`，`summary` 和下面的汇总一样。

### GET /api/reports/summary

```json
{"venue": "n123", "day": "2027-01-19", "today": {"n": 2, "last": "2027-01-19T13:20:00.000Z"},
 "gone": false, "info": true, "veg": {"yes": 3, "no": 1}}
```

只返回过了门槛的汇总，没过门槛的数字一律不给（`veggie-server/src/reports.js` 的 `REPORT_RULES`，app 的 `js/reports.js` 有同一份，拿到后还会再按门槛检查一遍）：

| 报告 | 公开显示的条件 | app 上的字 |
| --- | --- | --- |
| 今天没开 | 1 台设备起，只在报告的那个巴黎日期内（过了巴黎午夜就不算，两天后删除） | 1 台：「有人报告今天没开（14:20）」；2 台起：「2 人分别报告今天没开（最近 14:20），去之前最好先打个电话」 |
| 永久关门了 | 30 天内 3 台不同设备 | 「多人报告已永久关门，待核实」；绝不自动删店，只进审核清单 |
| 营业时间不对 / 电话不对 | 90 天内 2 台不同设备（两种合计） | 「有人报告信息可能有误」；具体内容只进审核队列 |
| 能吃素 / 其实不能吃素 | 90 天内两种合计 2 个回答 | 「3 人说能吃素 · 1 人说不能吃素」 |

不带 `venue` 时返回所有有东西可显示的店：`{"day": "...", "rules": {...}, "venues": {"n123": {"today": [2, "<时间>"], "gone": 1, "info": 1, "veg": [3, 1]}}}`，强 ETag，带 `If-None-Match` 没变时回 304，`Cache-Control: public, max-age=60`（"今天没开"一天里会变，所以缓存很短）。app 启动时拿一次，打开店铺页时再拿那一家的。

没配置服务器时（`<meta name="veggie-api">` 为空或没有，静态版本就是这样），按钮照样能点，报告只存在这台手机上，页面写明"只存在这台手机上"，只显示"你报告了：……"，从不显示别人的数字。

### POST /api/owner-updates

```json
{"venueId": "n123", "role": true, "consent": true,
 "hours": {"mo": "off", "tu": "12:00-14:30,19:00-22:30", "we": "...", "th": "...", "fr": "...", "sa": "...", "su": "off"},
 "closures": [{"from": "2027-08-01", "to": "2027-08-20"}],
 "phone": "+33 1 23 45 67 89", "website": "https://example.org/",
 "offer": {"level": "vegan", "dishes": ["Bowl de saison", "Dal"]},
 "email": "只用于核实，可不填", "note": "可不填"}
```

- `role`（我是店主或员工）和 `consent`（同意下面的隐私说明）必须是 `true`。
- 其余字段都可以不填，但至少要改一项：`hours` 要 7 天都写（`off` 或最多 3 段 `HH:MM-HH:MM`），`closures` 最多 4 段、每段最多 120 天，`offer.level` 是 `vegan` / `vegetarian` / `options`，最多 5 道菜名。
- 每个 IP 每天 `OWNER_UPDATES_PER_DAY` 次（默认 3）。
- 成功回 `201 {"ok": true, "id": 4, "status": "pending"}`。**这时什么都不会公开**，只是进了审核队列。

### GET /api/overrides

审核通过的更正：`{"updatedAt": "...", "venues": {"n123": {"at": "2027-01-20", "ref": 4, "hours": "Mo off; Tu 12:00-14:30,19:00-22:30; ...", "closures": [...], "phone": "...", "website": "...", "offer": {...}}}}`。文件是 `OVERRIDES_FILE`（默认 `owner-overrides.json`），只由审核脚本写，服务器发现文件变了就重新读，不用重启。强 ETag，304，`Cache-Control: public, max-age=300, stale-while-revalidate=3600`。里面没有邮箱，也没有任何关于提交人的信息。

app（只在配置了服务器时）启动时和店铺列表一起拿，最多等 2.5 秒，拿不到就当没有。拿到后把营业时间、电话、网站、素食程度替换到店铺数据上（地图图钉和筛选也跟着变），店铺页营业时间下面显示「店家提供 · 2027-01-20」一块：改了哪些、素食程度和菜名、还没过的休息日期；今天在休息日期内时，"还开着吗"那里还会写「店家说今天休息（到 08-20）」。

### 审核步骤（在服务器上）

审核脚本用和服务器一样的 `DB_PATH`、`OVERRIDES_FILE`：

```sh
cd veggie-server
node scripts/moderate.js list              # 待审核的更正（list approved / rejected / all 看别的）
node scripts/moderate.js show 4            # 看一条的全部内容和联系邮箱
node scripts/moderate.js approve 4         # 通过：写进 owner-overrides.json，删除邮箱
node scripts/moderate.js reject 4 无法核实  # 驳回：不公开，删除邮箱，30 天后删除整条
node scripts/moderate.js revoke n123       # 撤下某家店已公开的更正
node scripts/moderate.js reports           # 用户报告的审核清单：营业时间/电话不对（含写的实际时间）、多人报告永久关门的店
node scripts/moderate.js purge             # 马上删除过期数据（服务器每 6 小时也会自动删）
```

核实一条店主更正：

1. `show` 看内容，对照店的官网、Google 上的店铺信息或门口照片。
2. 要确认是不是店主：打店里公开的电话（不要打提交里写的电话），或者给店官网上公布的邮箱写信；留了联系邮箱的，可以写信问一句，但邮箱本身不能证明身份。
3. 对得上就 `approve`，对不上或联系不上就 `reject` 并写一句原因（只给审核的人看）。
4. 通过以后 5 分钟内（浏览器缓存）app 上就能看到「店家提供」。如果后来发现不对，用 `revoke` 撤下。

用户报告：`reports` 列出营业时间/电话不对的店和用户写的实际时间，对照后可以去 OpenStreetMap 上改正（或者等店主更正）；"永久关门"的店只会显示"待核实"，确认关门后去 OpenStreetMap 上改，app 的每日店铺列表会自动跟上。

### 隐私说明（可以直接放进 app 的隐私页）

- **用户报告**：不需要账号，不收姓名、邮箱、位置。存的是：店铺 id、报告种类、时间、"营业时间不对"时写的最多 80 字、app 随机生成的设备号的哈希。用途：让别人知道店可能没开或信息有误，帮我们改正店铺信息（合法利益）。"今天没开"保存 2 天，其他报告保存 90 天，到期自动删除。公开的只有过了门槛的汇总数字，从不公开设备号或写的字。没配置服务器的版本里，报告只存在你的手机上，"清除本机数据"会一起删掉。
- **店家更正**：存的是更正内容、时间、按天加盐的 IP 哈希（只用于限流），以及你自愿留下的联系邮箱。邮箱只用于核实，审核通过或驳回时立即删除，最长保存 90 天。驳回的更正在驳回 30 天后删除；通过的更正内容（不含邮箱）公开显示在店铺页上，标明"店家提供"和日期。
- **删除**：因为没有账号，我们没法确认哪条报告是你的；店主想删除已提交的更正，可以再提交一次并在备注里写明，或者用 app 里的"给我们提意见"。审核的人收到后用 `reject` 或 `revoke` 处理。

## 菜品照片

用户自己拍的菜品照片。不从任何网站抓图：只有用户本人拍、本人同意以 CC BY-SA 4.0 公开的照片。店门口的街景照片不在服务器上，是 app 里的 `data/photos.json`（Panoramax 的公开照片，只存元数据和链接，见 `veggie-map/tools/photos/`）。

### POST /api/photos

```json
{"venueId": "n123", "device": "app 随机生成的设备号", "consent": true,
 "dish": "可不填，最多 60 字", "veg": "vegan", "image": "<JPEG/PNG/WebP 的 base64>"}
```

- `consent` 必须是 `true`（「我拍的照片，同意以 CC BY-SA 4.0 公开」）；`veg` 是 `vegan`（纯素）、`vegetarian`（素）、`unsure`（不确定）。
- 图片解码后最多 2 MB（`PHOTO_MAX_BYTES`，和 app 的 `js/photos.js` 一样，测试会对比），按文件头认 JPEG/PNG/WebP，别的回 415；最长边不超过 2048。app 在手机上缩小到 1600 并用 canvas 重画，已经去掉了 EXIF；服务器再查一遍，带 EXIF/XMP/文字块的一律回 400 `has_metadata`，不替用户"修"。
- 限流：每台设备每天 `PHOTOS_PER_DEVICE_DAY` 张（默认 10），每个 IP 每天 `PHOTOS_PER_IP_DAY` 张（默认 30）。
- 成功回 `201 {"ok": true, "id": "<24 位十六进制>", "status": "pending", "licence": "CC-BY-SA-4.0"}`。**这时不公开**，只有上传的那台手机能看到（app 写「审核中，现在只有这台手机看得到」）。

### GET /api/photos?venue=n123

只返回审核通过的：`{"venue": "n123", "photos": [{"id": "...", "date": "2027-01-20", "dish": "...", "veg": "vegan", "width": 1200, "height": 1600, "licence": "CC-BY-SA-4.0", "image": "/api/photos/<id>/image"}]}`，`Cache-Control: public, max-age=120`。不含任何关于上传人的信息，app 上写「网友拍摄 · 日期 · CC BY-SA 4.0」。

`GET /api/photos/<id>/image` 只给通过的照片，带 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'`，缓存一天。

### POST /api/photos/mine、POST /api/photos/&lt;id&gt;/report

- `mine`：`{"device": "..."}`，返回这台设备自己上传的照片和状态（等审核、已通过、已隐藏、未通过），app 用它把本机的照片标上状态。
- `report`：`{"device": "..."}`，举报一张照片。2 台不同设备举报后自动隐藏，回到审核队列；同一台设备再举报只算一次。每台设备每小时最多 `PHOTO_REPORTS_PER_DEVICE_HOUR` 次（默认 20）。回 `{"ok": true, "hidden": false, "needed": 1}`。

### 审核

```sh
cd veggie-server
node scripts/moderate-photos.js list          # 等审核和被举报隐藏的（list approved / rejected / all 看别的）
node scripts/moderate-photos.js show <id>     # 看一张的信息和文件路径，用看图软件打开文件
node scripts/moderate-photos.js approve <id>  # 通过：公开，清掉举报
node scripts/moderate-photos.js reject <id>   # 不通过：马上删文件，30 天后删记录
node scripts/moderate-photos.js purge         # 马上删除过期记录（服务器每 6 小时也会自动删）
```

通过的条件：是这家店的菜（或店里的餐桌、菜单），没有人脸，没有车牌和别人的私人信息，不是从网上下载的图（看着像宣传照、带水印的一律不通过）。拿不准就不通过。

### 隐私说明

- 存的是：照片文件（放在 `PHOTOS_DIR`，数据库里只有记录）、店铺 id、菜名、是素的吗、尺寸、时间、设备号的 HMAC 哈希。不存 IP（限流计数只在内存里），不存 EXIF（上传时就拒收带 EXIF 的文件）。
- 公开的只有通过审核的照片、日期、菜名和素食回答；上传人一律显示为「网友」。
- 没配置服务器的版本里，照片只存在手机的 IndexedDB 里，写明「只存在这台手机上，服务器上线后才能分享」；「清除本机数据」会一起删掉。
- 删除：在 app 里用「从这台手机删除」只删本机的；已上传的照片要删除，可以用「给我们提意见」说明店铺和日期，审核的人用 `reject` 删掉。

## 店家官网：定时抓取

`src/sitefacts-job.js` 每晚去看有 `website` 的店家自己的网站，读出营业时间、电话、节假日休息或特别时间、「已关门 / 已搬家」的说法，写成 `/api/site-facts`（和 `veggie-map/data/site-facts.json` 同格式，app 有服务器时优先用它）。读页面的规则只有一份：服务器把下载到的页面交给 `veggie-map/tools/freshness/site_facts.py --extract`（Python 3.12+，和 `jobs/refresh.sh` 一样的依赖），所以和每周手动重建的结果完全一样。

**时间表**

- 每晚一次，巴黎时间 `SITEFACTS_HOUR` 点开始（默认 2 点），最多跑 `SITEFACTS_WINDOW_HOURS` 小时（默认 4）。
- 每家店每周一次：按店铺 id 的哈希固定到一周里的某一天、窗口里的某一小时，所以每晚的量差不多，同一家店总在同一个时间被看。错过了（服务器停机）最多 8 天内补上。
- 每天看：未来 30 天内有休息或特别时间通知的店，以及每天店铺列表里新出现（或换了网址）的店。
- 连续 `SITEFACTS_FAIL_LIMIT` 次（默认 4 次）打不开的网站，在数据里标 `unreachable`（app 不显示任何提示，只是不再用它的通知），改成每月看一次；打开成功一次就恢复每周。

**礼貌**

- 先读 `robots.txt`，缓存 24 小时；遵守 `Disallow` 和 `Crawl-delay`（最多按 60 秒算）。`robots.txt` 是 401/403 时当作全部禁止。
- 同一个主机最少隔 `SITEFACTS_HOST_GAP_MS`（默认 5 秒）一次请求；全局同时最多 `SITEFACTS_CONCURRENCY` 个（默认 4）。
- 每个请求超时 15 秒，页面最多读 2 MB；每家店每次最多 4 页：首页，加上首页链到的同一网站的几页（营业时间、联系、菜单、新闻一类）。
- 只看店家自己的网站，不跟到别的网站，不登录，不碰点评和外卖平台。
- `User-Agent` 是 `VeggieMapPrototype/0.1 (+联系网址)`，联系网址用 `SITEFACTS_CONTACT_URL` 设（上线前要设成项目的说明页；没设时启动日志会警告）。不写任何人的名字或邮箱。

**条件请求**：每页存 `ETag`、`Last-Modified` 和内容哈希，下次带 `If-None-Match` / `If-Modified-Since`。回 304 或内容哈希没变就不重新解析。

**重试**：超时、网络错误、5xx、429 算暂时失败，按指数退避重试（有 `Retry-After` 就按它等，最多 2 分钟），每次最多 3 次。首页 404 或 410 只在数据里标 `gone` 留给人看，从不自动删店。

**安全**

- 开关：`SITEFACTS_ENABLED=0` 完全不发请求；`SITEFACTS_KILL_FILE` 指的文件存在时也不发，删掉就恢复，不用重启。
- 每晚最多 `SITEFACTS_MAX_REQUESTS` 个请求（默认 3000，含 robots.txt），用完就停到第二晚。
- 每次跑完写一行日志：`sitefacts: run done: N venues, X visited, Y 304, Z same hash, W changed, V failed, U facts changed, R requests (tonight r/max)`。
- 状态文件 `SITEFACTS_STATE_FILE` 只存每页的验证头、哈希和读出的事实，从不存网页原文。

启动时先读 `SITEFACTS_FILE`，没有就读 `SITEFACTS_SEED_FILE`（默认 app 自带的 `data/site-facts.json`）。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `8787` / `127.0.0.1` | 监听地址；放到公网时一般放在反向代理后面 |
| `DB_PATH` | `veggie-server.sqlite` | SQLite 文件位置 |
| `HASH_SECRET` | 无（启动时随机生成并警告） | 哈希用的密钥。正式环境必须设，而且不能换：换了以后同一台设备会被当成新设备 |
| `ALLOWED_ORIGINS` | `http://localhost:8000,http://127.0.0.1:8000` | 允许调用的网页来源，逗号分隔；别的来源回 403 |
| `TRUST_PROXY` | 关 | 设成 `1` 时用 `X-Forwarded-For` 的第一个地址做限流（只在反向代理后面打开） |
| `MAX_BODY_BYTES` | `4096` | 请求体上限 |
| `PRIM_API_KEY` | 无 | PRIM 的 key；不设时下一班接口回 503 |
| `PRIM_MODE` | `hot` | `hot`、`global`、`hybrid`，或只用于开发的 `ondemand`（见「实时数据：中心拉取」） |
| `PRIM_BASE_URL` | PRIM stop-monitoring 地址 | 单站接口，一般不用改 |
| `PRIM_GLOBAL_URL` | `https://prim.iledefrance-mobilites.fr/marketplace/estimated-timetable?LineRef=ALL` | 全网接口；参数还没核实 |
| `POLL_STOP_SECONDS` | `60` | 每个热门站多少秒拉一次 |
| `HOT_WINDOW_MINUTES` | `15` | 多少分钟没人看就不再拉；改成 5 时用户少的时候能少一半调用 |
| `HOT_MAX_STOPS` | `300` | 同时最多拉多少个站（超过 240 个时被每秒 4 次卡住，每站刷新间隔自动拉长） |
| `PRIM_MAX_PER_SECOND` | `4` | 每秒最多调用 PRIM 几次（PRIM 是 5，留一次余量）。提额后如果每秒上限也提高，设成新上限的 80% |
| `PRIM_MAX_CONCURRENT` | `2` | 同时最多几个 PRIM 请求在路上 |
| `ON_SCREEN_SECONDS` | `90` | 配额用到 80% 以后，只刷新这么多秒内有人问过的站 |
| `STALE_KEEP_MINUTES` | `30` | 不再刷新的站，旧数据保留多久（期间照样返回，标 `stale`） |
| `PRIM_ENABLED` | `1` | 设成 `0` 完全不调用 PRIM（开关） |
| `PRIM_KILL_FILE` | 无 | 这个文件存在时不调用 PRIM，删掉就恢复，不用重启 |
| `POLL_GLOBAL_SECONDS` | `90` | 全网多少秒拉一次（PRIM 数据本身每分钟才更新，60 秒以下没有意义；每 60 秒是 1,440 次/天，超过 1,000 档） |
| `NIGHT_START` / `NIGHT_END` / `NIGHT_POLL_SECONDS` | `01:30` / `05:00` / `300` | 夜间放慢（巴黎时间，`NIGHT_TIME_ZONE` 可改）；`NIGHT_START` 设为空就关掉 |
| `PRIM_QUOTA_STOP` / `PRIM_QUOTA_GLOBAL` | `1000000` / `1500` | PRIM 自己的每日配额，只在 PRIM 还没回过配额头时用来放慢；有配额头时以配额头为准。设 0 表示不按配额放慢 |
| `GLOBAL_PARSE_WORKER` | `1` | 全网数据在单独线程里解析；`0` 只用于测试 |
| `PRIM_GLOBAL_TIMEOUT_MS` | `60000` | 全网请求的超时 |
| `STOP_AREAS_FILE` | 无 | 站台到站的对应表（JSON）。hot 模式按站拉（一个站一次请求包含所有线路），全网模式把站台的车次合到站 |
| `STREAMS_MAX` | `0` | SSE 推送最多几条连接；0 表示关闭 |
| `STREAMS_PER_IP` / `STREAM_MAX_STOPS` / `STREAM_HEARTBEAT_SECONDS` | `4` / `10` / `25` | SSE 的限制和心跳 |
| `PRIM_CACHE_SECONDS` | `45` | 只用于 `ondemand`：每站缓存秒数，限制在 30 到 60 |
| `PRIM_DAILY_LIMIT` | `0` | 只用于 `ondemand`：我们自己的每日上限；0 表示不设 |
| `PRIM_TIMEOUT_MS` | `5000` | 单站请求的超时 |
| `FEEDBACK_PER_HOUR` / `CHECKS_PER_HOUR` / `DEPARTURES_PER_MINUTE` | `6` / `60` / `30` | 每个 IP 的限流 |
| `REPORTS_PER_HOUR` / `REPORTS_PER_DEVICE_HOUR` | `30` / `10` | 用户报告每个 IP、每台设备每小时的上限 |
| `OWNER_UPDATES_PER_DAY` | `3` | 店家更正每个 IP 每天的上限 |
| `PHOTOS_DIR` | `photos` | 用户上传的菜品照片文件（相对于启动目录；数据库记录在 `DB_PATH`） |
| `PHOTOS_PER_DEVICE_DAY` / `PHOTOS_PER_IP_DAY` | `10` / `30` | 菜品照片每台设备、每个 IP 每天的上限 |
| `PHOTO_REPORTS_PER_DEVICE_HOUR` | `20` | 举报照片每台设备每小时的上限 |
| `OVERRIDES_FILE` | `owner-overrides.json` | 审核通过的店家更正（相对于启动目录，和 `DB_PATH` 一样；审核脚本和服务器要用同一个） |
| `CHECK_WINDOW_DAYS` | `90` | 回答的有效期，过期不再计数并删除 |
| `FEEDBACK_RETENTION_DAYS` | `180` | 意见保存天数，过期删除 |
| `APP_VERSION` | `0.1.0` | 健康检查里显示的版本 |
| `VENUES_ENABLED` | `1` | 设成 `0` 完全不调用 Overpass，只给已有的列表（上一份或自带的） |
| `VENUES_HOUR` | `5` | 巴黎时间几点以后做当天的查询（0 到 23） |
| `VENUES_FILE` / `VENUES_CHANGES_FILE` / `VENUES_STATE_FILE` | `venues-latest.json` / `venues-changes.json` / `venues-state.json` | 最后一份合格列表、30 天变化记录、当天的次数（相对于启动目录，和 `DB_PATH` 一样） |
| `VENUES_SEED_FILE` | `veggie-map/data/osm-venues.json` | 还没成功更新过时给的列表；设为空字符串表示没有 |
| `VENUES_MAP_DIR` | `veggie-map/data/map` | 判断省、市镇、区用的多边形 |
| `VENUES_OVERPASS_URLS` | `https://overpass-api.de/api/interpreter,https://overpass.openstreetmap.fr/api/interpreter` | 第一个和（失败后才用的）第二个公共实例，逗号分隔，最多两个 |
| `VENUES_TIMEOUT_MS` | `200000` | 客户端超时 |
| `VENUES_MAX_SHRINK_PERCENT` | `10` | 新列表最多比上一份少百分之几 |
| `SITEFACTS_ENABLED` / `SITEFACTS_KILL_FILE` | `1` / 无 | 店家官网抓取的开关（见「店家官网：定时抓取」） |
| `SITEFACTS_HOUR` / `SITEFACTS_WINDOW_HOURS` | `2` / `4` | 巴黎时间几点开始、最多跑几小时 |
| `SITEFACTS_HOST_GAP_MS` / `SITEFACTS_CONCURRENCY` | `5000` / `4` | 同一主机两次请求的最短间隔、全局同时请求数 |
| `SITEFACTS_MAX_REQUESTS` | `3000` | 每晚最多请求数 |
| `SITEFACTS_TIMEOUT_MS` / `SITEFACTS_MAX_BYTES` / `SITEFACTS_MAX_PAGES` | `15000` / `2000000` / `4` | 超时、每页最多字节、每家店每次最多几页 |
| `SITEFACTS_MAX_CRAWL_DELAY_MS` / `SITEFACTS_MAX_RETRY_AFTER_MS` / `SITEFACTS_TRIES` / `SITEFACTS_FAIL_LIMIT` | `60000` / `120000` / `3` / `4` | Crawl-delay 上限、Retry-After 上限、每次最多试几次、连续几次失败算打不开 |
| `SITEFACTS_CONTACT_URL` | 占位地址 | 写进 `User-Agent` 的联系网址 |
| `SITEFACTS_FILE` / `SITEFACTS_STATE_FILE` / `SITEFACTS_SEED_FILE` | `site-facts-latest.json` / `site-facts-state.json` / `veggie-map/data/site-facts.json` | 最新事实、抓取状态、还没跑过时给的文件 |
| `SITEFACTS_PYTHON` / `SITEFACTS_SCRIPT` | `python3` / `veggie-map/tools/freshness/site_facts.py` | 读页面用的 Python 和脚本 |

密钥（`HASH_SECRET`、`PRIM_API_KEY`）只放在服务器的环境变量或托管平台的 secret 里，不要写进仓库。

## 存了什么，存多久（GDPR）

不收姓名、电话、账号，也不用 cookie；邮箱只有店主自愿留下、只用于核实的那一个（见「店家更正和用户报告」的隐私说明）。意见和核对用两张表：

- `feedback`：店铺 id、问题选项、用户写的话、时间、app 版本、IP 哈希。IP 用当天（UTC）的盐做 HMAC-SHA-256，盐每天换，所以同一个 IP 在两天里的哈希毫无关系，没法跨天追踪；IP 原文从不写盘。存 `FEEDBACK_RETENTION_DAYS` 天（默认 180）后删除。
- `checks`：店铺 id、问题、设备号哈希、回答、时间。设备号是 app 随机生成的，服务器只存它的 HMAC 哈希。这个哈希不按天换，因为"两台不同设备"的规则要在整个时间窗口内认出同一台设备。超过 `CHECK_WINDOW_DAYS`（默认 90 天）删除。
- `reports`、`owner_updates`：见「店家更正和用户报告」。
- `photos`、`photo_reports`：见「菜品照片」。未通过的照片文件马上删，记录 30 天后删。
- 限流计数只在内存里，重启就没了。
- 服务器启动时和每 6 小时自动删一次过期数据。

要注意的一点：意见里的"想补充的"是用户自己打的字，可能有人写进自己的名字或电话。app 的输入框旁边应该提示"不要写个人信息"；后台看意见的人看到这类内容应手动删除。隐私说明里要写清：收什么、为什么收（改进店铺信息，合法利益）、存多久、怎么要求删除（因为没有账号，用户无法证明哪条是自己的，可以按店铺和时间找）。

## 部署和大概费用

这个服务很轻：一个进程、一个 SQLite 文件，几十 MB 内存。

- **小 VPS（推荐）**：Hetzner CX22（约 4 欧/月）、OVH VPS Starter（约 4 到 6 欧/月）、Scaleway 等，选欧盟机房。装 Node 22，用 systemd 跑 `node src/server.js`，前面放 Caddy 或 nginx 做 HTTPS（Caddy 自动申请证书），打开 `TRUST_PROXY=1`。SQLite 文件每天备份一份即可。总共大约每月 4 到 8 欧。
- **带磁盘的托管平台**：Fly.io、Railway、Render 这类可以挂持久卷的平台，小机器加 1 GB 卷大约每月 3 到 10 美元。必须挂持久卷，否则重启后 SQLite 文件会丢。
- **纯 serverless（Cloudflare Workers、Vercel Functions 等）**：免费额度通常够用，但没有本地文件，也没有常驻内存，SQLite 要换成平台自己的数据库（如 Cloudflare D1），内存缓存和限流要换成平台的 KV，需要改 `src/db.js` 和缓存部分。另外 PRIM 有 Cloudflare 人机验证，从某些云的 IP 调用可能被挡，上线前要实测。

数字是 2026 年底各家公开价格的大概值，以官网为准。

## 上线前要准备的

1. 在 https://prim.iledefrance-mobilites.fr/ 注册账号，在"mon jeton d'API"页生成 key，并订阅 stop-monitoring 接口（已完成）。在"Mon usage API"页面申请把 stop-monitoring 提到每天 1,000,000 次：现在回应头写的是 1,000 次，按这个配额 hot 模式几乎拿不到实时数据。全网接口（estimated-timetable）的调用方式要等 IDFM 回复，回复后再考虑 `PRIM_MODE=global` 或 `hybrid`。
2. 拿到 key 后在服务器上抓一条真实返回，核对字段和 `IDFM:...` 到 `STIF:...` 的站点 id 换算。
3. 一台服务器或托管平台、一个域名（比如 `api.你的域名`），设 `HASH_SECRET`（`openssl rand -hex 32`）、`PRIM_API_KEY`、`ALLOWED_ORIGINS`（app 的网址）。
4. 隐私说明页（见上一节）。

## app 要改什么（不在本次改动里）

原则：加一个开关，没配置服务器地址时 app 和现在完全一样（只存在设备上，可以离线用）；配置了才发请求，请求失败也不影响本地保存。

1. **新文件 `veggie-map/js/api.js`**：读 `<meta name="veggie-api" content="https://api.example">`（或 `window.VEGGIE_API`），为空就是关闭。导出 `apiEnabled()`、`postJson(path, body)`、`getJson(path)`，用 `fetch`，超时 5 秒，出错返回 `null`，从不抛错。
2. **设备号**：在 `js/store.js` 的 `PERSISTED` 里加 `deviceId`，第一次用 `crypto.randomUUID()` 生成并保存；`applySnapshot` 里检查它符合 `^[A-Za-z0-9_-]{16,64}$`。
3. **意见**：`js/ui/trust.js` 的 `saveFeedback(card, venue, close)` 在 `set({ myFeedback: next })` 之后，如果 `apiEnabled()`，就 `postJson('/api/feedback', { venueId, issues, note, appVersion })`（不发店名）。对话框里那句"原型：意见只存在这台设备上"要按开关换成"会发给我们，不含你的名字"。`js/store.js` 的 `addFeedback` / `feedbackEntry` 不用改。可以给 `FeedbackNote` 加一个 `sent: boolean`，发送失败的下次打开时重发。
4. **核对回答**：`js/ui/trust.js` 的 `saveAnswer(venue, id, given)` 在 `set({ myChecks: checks })` 之后，`postJson('/api/checks', { venue: venue.id, device, [id]: taken ? given : null })`，把返回的汇总存到一个不持久化的 `state.checkTallies[venue.id]`。打开店铺页时 `getJson('/api/checks?venue=' + id)` 拿汇总。
5. **确认的文字**：`js/trust.js` 的 `confirmLine(answer)` 要多一个参数，传入服务器汇总（`yes`、`no`、`confirmed`），改成"已有 2 人确认"/"你说是 · 还要 1 人确认"；没开服务器时保持现在的说法。调用处在 `js/ui/venue-real.js`。`js/ui/trust.js` 的 `redrawCheck()` 在拿到汇总后要重画。
6. **店主声明（`myClaims`）**：这次没有做接口。店主表单里有名字，属于个人数据，而且需要验证身份（比如回拨店里的电话或发邮件到官网上的地址），建议单独设计。
7. **下一班车**：`tools/build_transit.py` 现在写的 `network.json` 里没有保留 IDFM 的站点 id 和线路 id（`stops` 只有 name/lon/lat/change，`routes` 只有 short/long/color/text/mode）。要先让它多写一列 `stops.idfm`（父站 id，如 `IDFM:monomodalStopPlace:43135`）和 `routes.id`（如 `IDFM:C01371`），app 才能用 `getJson('/api/departures?stop=' + idfm)` 并把返回的 `line` 对上线路颜色。显示时要写"实时"和数据时间 `at`，`stale: true` 时写"可能不是最新"。app 每 30 秒问一次就够（数据源本身每 60 到 90 秒才变），要带上次的 ETag（浏览器的 fetch 会自动带）。拿到 `pending: true` 时先显示时刻表，5 秒后再问一次；`covered: false` 时只显示时刻表。实时面板上要显示 `credit` 里的署名。

## 已知限制

- 设备号是客户端自己生成的，有心人可以每次换一个号来冒充多个人。IP 限流只能挡住大量刷票，挡不住少量作假。要更可靠，需要账号、或者把"不同 IP 哈希"也算进确认条件（但 IP 哈希每天换，只能在同一天内比较）。
- 限流、快照和热门站名单都在内存里，只适合单进程。开多台机器时，只能让一台跑调度器（否则 PRIM 调用会成倍增加），其他机器从它那里读快照，或者换成共享存储（如 Redis）。
- 热门站最多 300 个，受每秒 4 次限制。模拟里日活超过 1 万以后，想看的站有 8,000 多个，只有约 57% 到 63% 的请求能拿到实时数据，其余显示时刻表。要全覆盖只能靠全网模式。单站配额还是 1,000 时，1,000 日活只有约 12% 的请求能拿到实时数据。
- 每日计数按 UTC 0 点重置，和 PRIM 的 `ratelimit-reset` 一致（巴黎冬令时凌晨 1 点、夏令时 2 点）。如果同一个 key 还在别的地方用（比如开发电脑），我们自己的计数会偏少；只要 PRIM 回了配额头，就以配额头为准。开发时最好用另一个 key，或者用 `test/fake-prim.js`。
- PRIM 的每秒限制按什么窗口算、提额后每秒上限会不会一起提高，公开资料里都没写；所以先按 4 次/秒跑，提额时一并问。
- `node:sqlite` 在 Node 22 是实验性模块，大版本升级时要跑一遍测试。
- 店铺列表的整理是 `tools/fetch_osm.py` 的移植，两边要一起改；改了以后用同一份 Overpass 回复（`fetch_osm.py --raw` 存下来的）对比两边的输出。
- Node 自带的 `fetch` 不读 `HTTPS_PROXY`；服务器要经过代理才能上网时，用 Node 22.21 以上并设 `NODE_USE_ENV_PROXY=1`。
- 单站解析已经用一条真实 PRIM 返回验证过。全网返回（EstimatedTimetable）的字段是按 SIRI 2.0 标准写的，没有真实样例。
