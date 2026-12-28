# SwitchHosts 的 TLA+ 验证

在仓库根目录执行以下命令。首次使用请检查并信任项目的 mise 配置，安装 PowerShell 7 和 rustup。完整验证还需要与 Rust 依赖匹配的 NSH 0.11.1。

```powershell
mise install
mise run tla
mise run verify
```

`mise run tla` 运行所有同名的 `.tla` 和 `.cfg`。单独复现某个模型可执行 `mise exec -- pwsh -NoProfile -File scripts/tla.ps1 Recovery`。TLC 会输出违反的性质、状态序列和出错行，脚本会以失败状态退出。每次修改后先复跑对应模型，再执行完整验证。

脚本下载 [TLC 1.8.0](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0)，每次启动前校验固定的 SHA-256。离线使用时可把同版本的 `tla2tools.jar` 放入 `backend/target/tla/`。校验值在 `scripts/tla.ps1` 中。运行时只写构建缓存和测试临时文件，不需要管理员权限。

## 检查范围

| 模型 | 有限边界和性质 | 对应实现 |
| --- | --- | --- |
| Clients | 桌面和 Web 两个写入者，至多三次提交。版本和草稿基线匹配，保存与切换共同成功或失败 | model.rs 的 edit、change |
| Recovery | 最多两次写入，涵盖崩溃、回滚、外部改动、恢复和保留。只允许处理当前日志，已提交日志最终清理 | model.rs 的 pending、change |
| HostsWrite | 追加和覆盖，区分原文、外部修改、无变化和已写入。覆盖需授权，检查点期间的修改得到保留 | hosts_apply/write.rs 的 apply_recorded |
| Selection | 一个文件夹、两个子项、一个同级源。全局两种模式与文件夹三种模式的全部组合，检查互斥和多选联动 | tree.rs 的 set_on_state_of_item |
| Moves | 两个文件夹和一个叶子，批量移动时跳过选中祖先的后代，拒绝环 | model.rs 的 move、tree.rs |
| Profiles | 本地、远程和新导入源，导入替换、删除、还原和清理后内容归属正确，导入源初始关闭 | model.rs 的 import、restore、validate |
| Groups | 两个叶子与两个组合的所有引用和启用集合。含自引用和互相引用，深度优先遍历终止且叶子只出现一次 | aggregate.rs 的 source_ids |
| Refresh | 一次排队和一次手动刷新，覆盖下载失败和过期返回，不覆盖较新的内容 | main.rs 的 refresh、remote.rs |
| DnsBatch | 三个域名、两个并发槽位，模拟超时、失败和命中缓存。每个域名只有一种结果，旧地址只用于原域名 | dns.rs 的 resolve_domains、merge_domain_results |
| WebControl | 两个地址和两轮启动，监听、客户端、来源、登录及关闭后令牌失效 | web.rs、main.rs、desktop.rs |
| Polling | 同一版本出现和消除恢复记录，网络响应可延迟。不得倒退或打断编辑，空闲后最终同步 | App.tsx 定时器、main.rs 的 state |
| Messages | 列表上限缩至三条，最多五次通知。检查顺序、已读、删除、清空和提示消失 | Messages.tsx |
| History | 最多四次写入、上限一至三条。检查写入前快照、禁用、裁剪和清空 | model.rs 的 recording、change |

## 反例和回归

- 同一版本的两次中断之间，旧客户端可误清新日志。每次写入现在生成独立的 `pendingId`。恢复和保留均须回传快照中的标识，旧格式日志用空字符串。轮询时客户端也会发送已知标识，避免保留文件后其他窗口仍显示恢复提示。
- 保存日志期间文件被第三方改写，旧计划会覆盖它。写入前再次比较原始字节。Rust 测试在检查点回调中模拟了外部修改。
- 排队后手动刷新已完成，旧任务仍重新下载。现在派发前比较订阅刷新时间，取数前和提交时检查版本。
- 全局单选时，继承模式的文件夹曾一次开启两个子项。现在父子联动和兄弟互斥使用相同的有效模式。

`Selection.tla` 通过 TLC 输出每个状态的四种点击结果。脚本生成 `backend/target/tla/selection.jsonl`，每行依次为全局模式、文件夹模式、点击前状态、点击下标、点击后状态。状态顺序为文件夹、同级源、子项一、子项二。`mise run verify` 将 54 个可达状态的 216 个转换逐个送入真实 Rust 函数。单独运行 `cargo test` 时跳过这项依赖 TLC 的重放。其他模型通过对应实现的单元测试和回归用例关联。

## 边界与假设

每个配置独立穷举。各模型状态数相加用于统计工作量。分模型检查无法证明任意规模、所有模块组合或真实操作系统上的全部行为。含活性性质的模型假设持续可执行的清理、响应、超时等动作最终得到调度。终态允许停留，未全局关闭死锁检查。

系统写入把最后一次核对和实际写入抽象成一步。实际文件系统仍可能在两者之间或提权等待期间被其他进程修改。模型也未模拟断电后的硬盘缓存、部分写入、真实 DNS 和网络栈、密码算法、平台权限窗口或界面像素。Web 模型把口令校验视作布尔结果，关闭后拒绝新请求，已获授权的在途操作可完成。配置顺序、编码和具体 UI 行为还需要 Rust 与 NSH 测试。
