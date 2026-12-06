# 巡讲字幕安全网关

一个供巡讲编审和播放器在同一台电脑使用的回环服务。编审通过带签名的请求提交、核对和批准定时字幕。播放器只接收同一会场当前已批准的内容。替换和撤下字幕都会推进会场的播放序号。断线恢复时按最新状态更新，超过增量窗口时替换整个本地快照。

使用 Node.js 22.23.4 和 npm 10.9.9。项目使用 Node 内置 SQLite 和加密模块，没有第三方依赖。运行 `npm test`、`npm run build`、`npm run acceptance`。验收会启动真实回环服务，并用合成字幕实办审核、断线恢复、撤稿和设备停用。`npm run demo:swap`（可传一个输出目录参数）用本地合成字幕实办两次关联字幕成组调位，包含准备期间落入文字更正、旧调位失效、按真实稿件重新成组生效，以及两台不同游标位置播放器的核对。

## 启动

`node bin/main.js --help` 列出命令。用 `provision` 生成独立密钥及公用目录，用 `init` 建库，然后用 `serve` 启动。服务仅监听 127.0.0.1，启动时输出包含端口的 URL。操作系统上能读取应用文件或拦截本机通信的主体处在信任边界内。请在受控目录中存储文件，分配相应的凭据，不把回环服务转发到其他网络。

`provision` 的 JSON 输入包含 `version: 1`、`service`、`rooms`、`principals`。会场包含 `id`、`durationMs`、`retention`，其中 retention 是最大增量位置数。每位使用人包含 `id`、`name` 和 `grants`。`name` 代表同一责任人，多个凭据可用同一责任人标识。每项授权含 `room`、`role`、`from`、`until`，时间为 UTC 毫秒戳。角色有 writer、reviewer、player、operator。创建目录时，密钥文件只有所有者读写，完成后才出现公共目录。一个会场内的编审应分给不同责任人。

## 办理

`submit` 对指定动作签名，签名覆盖目录指纹、时间、身份、房间、操作标识和输入。相同写操作可用新签名重试，原操作标识和输入须一致；重试仍需要当前授权。所有房间内的时间区间均左闭右开。

- writer 用 `draft` 送稿，输入 `cue`、`base`、`startMs`、`endMs`、`text`，base 为所引用的前一稿修订号，新字幕从 0 开始。
- reviewer 用 `inspect` 或 `readiness` 看精确修订，再用 `decide` 提交 `cue`、`revision`、`digest` 和 `decision`。自己所属责任人的稿子不可审，准备批准的字幕不可与其他可见字幕重叠。决定为 publish 或 reject。用 `rundown` 按 `status`、`after`、`limit` 查看待办和当前情况，第一页 after 为 null，状态可填 any。
- operator 可用 `withdraw` 撤下当前指定的 `cue`、`revision`，或用 `block` 按 `principal` 和 `reason` 停用某会场的凭据。原因可用 lost-device、end-of-duty 或 administrative。停用会阻止该凭据在本房间继续办理，以及审发尚未发布的该凭据草稿。已发布字幕须按内容撤下。
- player 通过 `playback` 命令为一个房间同步独立状态文件。指定 `--at` 可同步后输出节目时点的字幕与下一次变动时间。网关按房间返回快照或对旧位置的收敛变更，已撤下字幕不会在增量中回放。机器暂不可达时同步命令不输出旧字幕，新一轮成功同步才产生可播放结果。若播放器进程异常退出并留下状态锁文件，操作员可在确认无进程使用该文件后清理锁。
- 关联字幕交换时段等成组调位由一组专门动作办理，避免“先改一句就与另一句重叠而无法发布、先撤一条再逐条更新又短暂缺字幕”的半成品窗口：
  - writer 用 `move` 送调位组，输入 `movement`（会场内唯一的调位标识）与 `items`（2–8 项）。每项为 `cue`、`revision`、`digest`（该组依赖的当前已发布修订及其摘要）、`startMs`、`endMs`（目标时段）。准备时网关核验每份依赖正是当前已批准发布内容、摘要与正文一致、目标区间合法，并把**新组合作为整体**校验：组内目标互不重叠，且不与组外已发布字幕重叠。准备只写入 `movements` 记录与审计事件，不推进播放序号，当前节目继续可播。
  - reviewer 用 `movement`（输入 `movement`）查看一个调位组的核清视图：每份依赖的修订、摘要、正文、原时段与目标时段、绑定是否仍指向当前发布修订、组合校验问题与生效状态；用 `movements`（输入 `status`、`after`、`limit`，`status` 可取 any/prepared/applied/rejected/stale）翻看调位待办。调位组有计划摘要 `digest`；reviewer 用 `move-decide` 提交 `movement`、`digest`、`decision`（publish 或 reject），且准备者与审核人必须属于不同责任人，准备者被停用或其依赖稿作者被停用都会拒绝生效。
  - `move-decide` 的 publish 在同一个写事务内重新核验全部绑定与整体组合：若准备期间一处相关文字更正已通过独立审核并生效，旧组绑定即失效并返回 `movement-stale`（409），不能用旧计划摘要或旧审核覆盖更正；审核人可对该组作 reject（视图与列表显示 stale/rejected，即“不再适用的调位”），随后以当时真实稿件的当前修订（含更正）提交新的 `move`。调位待办期间，无关句子的 `draft`/`decide`/`withdraw` 与其他房间的办理完全不受影响。
  - 生效时整组只推进一个播放序号：网关为每条依赖内容派生保留其正文、改用目标时段的新修订，写入与该组决定对应的独立 publish 审核，并在 `output` 写一条 `kind:"movement"` 的原子位置（载荷含组内全部新修订）。播放器增量收到单条 group 变更后，在本地一次性合并整组、做无重叠排序校验，再原子替换状态文件：持有旧游标的播放器要么收到旧的完整快照、要么在一次成功同步中得到整组新组合，不会把调位前后的两句混成一个画面；游标超出增量窗口时仍按既有规则替换整个快照。operator 的 `delivery` 会把该位置呈现为 `movement` 活动（只含 cue/修订，不含正文），`audit` 与 `verify` 会校验 `movement-submitted`/`movement-rejected`/`movement-approved` 事件、派生修订链和原子播放位置。
- 仍持办理权限的工作人员可用 `receipt` 在同一会场查自己的 `original` 操作的提交结果。operator 可用 `audit` 或 `delivery` 从 `after` 位置查 `limit` 条记录，初始位置为 0。记录含摘要和决定，不含字幕正文。用 `verify` 的 `head` 输入独立保存的账本末端摘要，或填 null 返回当前校验结果。

服务存储保留旧稿与发布沿革。HTTP 应答均声明不缓存，客户端状态文件是本机播放快照，已经查看或复制过的文本仍由原持有者管理。撤下操作控制后续同步。请在目录、公钥及新生成的文件分发完成后再使用合成数据验收。
