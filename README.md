# Clash 分流助手 (Clash Route Inspector)

面向 **Windows + Clash Verge Rev（Mihomo 内核）** 的本地轻量桌面/Web 工具：输入任意网址即可实时查看 Mihomo 内核命中的规则与出口节点，不满意时一键切换分流策略、自动内核预检、写入当前订阅专属的本地规则扩展文件并立即热重载生效。

## 核心功能

- **实时分流诊断（单网址 / 批量）**：通过本机代理端口发起轻量探测，直接从 Mihomo 控制接口读取真实命中的规则（`RuleSet`、`DomainSuffix`、`GeoIP`、`Match` 等）、完整出口节点链路与握手延迟，精准识别 `DIRECT`、`PROXY → 节点` 与 `REJECT`。
- **页面关联域名扫描**：拉取网页 HTML，自动提取并并发探测页面引用的第三方 / CDN 域名，快速定位“主站走了代理但图片/API 卡顿”的问题。
- **安全写入 + 毫秒级热生效**：
  - 写入前自动调用本地 `verge-mihomo.exe -t` 校验配置，校验失败自动中止不改文件；
  - 持久化写入当前激活订阅专属的 `rules` 扩展文件（`prepend` 列表；若该订阅尚未绑定则自动创建并注册），**更新订阅不会被覆盖**；
  - 热重载 Mihomo 内核，自动保留策略组原有选中的节点，并断开该域名残留的旧连接，刷新浏览器即可走新路线。
- **开箱多机兼容**：
  - 自动从运行中的 `clash-verge.exe` / `verge-mihomo.exe` 进程或快捷方式反查安装目录（支持任意盘符及**便携版 Portable** 模式）；
  - 优先通过 Windows 命名管道（`\\.\pipe\verge-mihomo`）通信，失败时自动降级到 `external-controller` HTTP 接口；
  - 关闭所有应用窗口约 3 秒后自动彻底退出后台进程（按 `F5` 刷新不会误退）。

## 环境要求

- Windows 10 / 11
- [Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev)（Mihomo 内核）
- [Node.js](https://nodejs.org/) 18+

## 快速开始

### 方式一：直接下载 Release 成品包（推荐，最省事）

1. 前往本仓库右侧的 [Releases 页面](https://github.com/m18089104310-rgb/clash-route-inspector/releases/latest)，下载最新的 `clash-route-inspector-*-win.zip`。
2. 解压到任意目录，直接双击里面的 `Clash分流助手.exe` 即可使用（已预装依赖，无需克隆或执行 `npm install`）。
3. 可右键 `Clash分流助手.exe` 创建桌面快捷方式或固定到任务栏。

### 方式二：从源码安装并编译

```powershell
# 1. 克隆仓库并安装依赖
git clone https://github.com/m18089104310-rgb/clash-route-inspector.git
cd clash-route-inspector
npm install

# 2. 编译无黑框桌面启动器 Clash分流助手.exe，并在桌面创建快捷方式
npm run setup
```

完成后直接双击桌面的 **Clash 分流助手** 图标即可使用（也可右键固定到任务栏或开始菜单）。

### 命令行运行（可选）

```powershell
# 默认模式（关闭所有页面 3 秒后自动退出）
npm start

# 常驻后台模式（不随关窗退出）
$env:NO_AUTO_EXIT='1'; npm start
```

### 环境变量（一般无需手动设置）

| 变量名 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `PORT` | 本地 Web 服务端口（仅监听 `127.0.0.1`） | `17897` |
| `CLASH_VERGE_DIR` | 手动指定 Clash Verge Rev 配置目录 | 自动检测 `%APPDATA%` 或便携版 `.config` |
| `MIHOMO_EXE` | 手动指定 `verge-mihomo.exe` 路径 | 自动从进程/快捷方式检测 |
| `NO_AUTO_EXIT` | 设为 `1` 时关闭窗口不自动退出后台 | `0` |

## 隐私与安全

- 服务仅监听本机回环地址 `127.0.0.1`，不向局域网暴露。
- 项目代码不包含任何硬编码的订阅链接、节点密码或个人配置。
- 首次修改 `clash-verge.yaml` 或 `profiles.yaml` 前均会自动生成 `.bak-route-inspector` 备份文件。

## License

MIT
