# OneCloud NAS · 玩客云改造轻量 NAS 方案

把闲置的 **玩客云 WS1608**（Amlogic S805，ARMv7，约 1GB 内存）刷成 Armbian 后，接一块 USB 硬盘，改造成一台低功耗家用 NAS：电脑和手机共用一个网页管理端，支持多用户、私人文件夹、共享文件夹、外接硬盘管理与分区用途分配、SMB/SFTP、Tailscale 外网访问，还可以接一个给 AI 助手用的 MCP 服务。

> 这是一个可复现的个人方案整理，欢迎 Issue / PR 交流想法、修复问题和贡献改进。部署前请先读安全建议，不要把真实密码、口令和私人数据提交到仓库。

## 功能特性

### 网页文件管理（PC + 手机统一界面）
- 同一套响应式页面，自动检测手机/电脑并放大手机端字号与按钮；也可以手动切换「手机版 / 电脑版」
- 文件列表：文件夹优先，图片缩略图懒加载（Pillow 生成并缓存），文本/图片在线预览，下载，重命名，删除，新建文件夹，移动（共享区 ↔ 私人文件夹 ↔ 管理员可见硬盘）
- 上传：多选文件、选择文件夹（Chromium 桌面浏览器支持 `webkitdirectory`）、拖拽上传；上传文件夹时自动保留相对路径
- `.zip` 上传后自动解压到同名文件夹并删除压缩包（带路径穿越防护与中文文件名修复）
- 记住账号密码，下次自动登录；启动时探测局域网地址与 Tailscale 地址并切换，顶部显示「家中 / 远程」

### 账号与权限
- 自己的账号系统（`scrypt` 哈希 + 内存会话，默认 30 天）
- 角色：管理员（`admin`）/ 普通用户（`user`）
- 共享区：所有登录用户可见（读写权限受管理员设置控制）
- 私人文件夹：`/srv/nas-private/<用户名>`，普通用户只能看到自己的；管理员可以查看所有人的私人文件夹（设计如此，界面提示“仅自己可见”只对普通用户生效）
- 管理员可在设置中开关普通用户的上传、删除、新建文件夹权限；私人文件夹操作不受这三项限制
- 删除用户不会删除其私人文件夹文件，需要时手动清理 `/srv/nas-private/<用户名>`

### 管理员面板
- 系统状态：主机名、内核、架构、Node 版本、运行时间、负载、CPU 核心数、内存、温度、根目录/共享区/私人区容量、网络 IPv4、Tailscale 地址、MCP/SSH/SMB 服务可达性
- 服务管理：查看服务状态（nas-mobile、ling-mcp、smbd、nmbd、ssh、tailscaled、nftables）、重启白名单内的服务、查看日志
- 服务器设置：站点名称、公告、普通用户上传/删除/新建文件夹开关
- 用户管理：新建用户、改密码、改角色、删除用户、查看任意用户的私人文件夹
- 存储与挂载：列出硬盘分区（型号、容量、文件系统、UUID、挂载点），一键挂载/卸载并写入 `fstab`（默认开机自动挂载，`nofail`）；为每个挂载分区设置用途——**共享区** 或 **仅管理员可见**，并设置显示名称；共享区只能有一个，切换共享区时 Samba 的 `[nas]` 路径会自动跟随
- 系统操作：重启 / 关机（二次确认）

### 其它
- Samba（SMB）与 SFTP 可直接访问共享区（SMB 共享路径与网页共享区同步）
- Tailscale 外网访问，无需把端口映射到公网
- `mcp/` 提供 `ling-mcp`：给支持 MCP 的 AI 助手/客户端读写文件、搜索、联网搜索、查 NAS 状态的 MCP 服务

## 硬件与系统要求

| 项目 | 要求 / 说明 |
|---|---|
| 设备 | 玩客云 WS1608（Amlogic S805，ARMv7，约 1GB 内存） |
| 系统 | Armbian bookworm minimal 或同版本 Debian（armhf） |
| 电源 | 12V 2.5A 或更大电流、极性一致的电源；对 USB 硬盘建议用**带独立供电**的硬盘盒或 USB HUB |
| 存储 | USB 硬盘一块（本次方案是 320GB，两个 NTFS 分区；也支持 ext4/exFAT 等） |
| 运行环境 | Node.js 18 及以上（开发机测试为 v18.20.4）；Samba、Python3 + Pillow（缩略图可选） |
| 网络 | 局域网 + Tailscale（电脑/手机安装 Tailscale 客户端）；或同网段访问 |

## 架构

```
电脑 / 手机浏览器
   │  (局域网 或 Tailscale)
   ▼
nas-mobile（Node.js，默认监听 80 / 8081）
   ├─ /mnt/usb              共享区（可在管理页换成其他挂载分区）
   ├─ /mnt/<name>           管理员可见的额外挂载分区
   ├─ /srv/nas-private/<用户>  私人文件夹（在 eMMC 上）
   └─ /api/*                文件、用户、管理员接口

AI 助手 / MCP 客户端
   │  HTTP :8933（/mcp/<token> 或 ?token=）
   ▼
ling-mcp（Node.js，MCP 服务）
   └─ 允许访问 /mnt、/srv、/opt/ling_mcp/data

Samba ── [nas] path = 当前共享区（nas-mobile 更换共享区时自动同步）
```

## 目录结构

```
.
├─ README.md
├─ LICENSE
├─ .gitignore
├─ nas/                     NAS 网页版（Node.js 单文件后端 + 单页前端）
│  ├─ server.js
│  ├─ public/index.html
│  ├─ thumb.py              图片缩略图（Pillow）
│  ├─ unzip.py              zip 解压（防路径穿越）
│  ├─ nas-mobile.service
│  └─ install.sh
└─ mcp/                     ling-mcp（给 AI 用的 MCP 服务）
   ├─ server.js
   ├─ config.example.json   配置示例（不含真实口令）
   ├─ ling-mcp.service
   ├─ install.sh
   └─ README.md
```

## 快速开始

### 1. 准备玩客云
1. 参考社区方法给玩客云刷 Armbian bookworm（USB Burning Tool + Armbian 镜像等，按你的设备/镜像教程操作）。
2. 首次登录后修改 root 密码，确保设备有网络，记录局域网 IP。

### 2. 安装 NAS Web 端

把仓库传到板子上（可用 `scp` 或 U 盘），然后执行：

```sh
sudo sh nas/install.sh
```

脚本会检查 Node.js，尝试安装 `python3-pil`（缩略图用），复制文件到 `/opt/nas_mobile/`，装好并启动 `nas-mobile` 服务。默认监听 **80** 和 **8081**。

- 首次启动会自动创建两个账号：`admin / nas1234`（管理员）、`guest / guest1234`（普通用户）
- **登录后请立刻在「管理 → 用户管理」里改掉默认密码**
- 打开 `http://<板子局域网IP>/`（或 `:8081`）

### 3. 安装 MCP 服务（可选）

```sh
sudo sh mcp/install.sh
```

脚本会安装到 `/opt/ling_mcp/`。如果之前没有 `config.json`，会从 `config.example.json` 复制并**自动生成随机访问口令**（写入 `/opt/ling_mcp/config.json`，权限 600），启动后打印 MCP 地址：

```
http://<板子IP>:8933/mcp/<随机口令>
```

在支持 MCP 的 AI 助手或客户端里添加该 MCP 地址即可（也可以用支持 MCP 的手机 AI 软件）。该服务只应在内网或 Tailscale 内使用，**不要暴露到公网**；口令泄露后请修改 `/opt/ling_mcp/config.json` 的 `token` 并重启 `ling-mcp`。

### 4. 挂载 USB 硬盘

把 USB 硬盘插到玩客云（建议供电充足），登录网页 →「管理 → 存储与挂载」：

- 列表会显示 `lsblk` 识别到的分区、容量、文件系统、UUID、当前挂载点
- 对未挂载分区填写挂载名（例如 `usb`、`ai`）后点「挂载」
- 默认会写入 `/etc/fstab`（修改前自动备份为 `/etc/fstab.bak-<时间戳>`），重启后自动挂载；`nofail` 避免硬盘故障导致系统起不来
- 挂载选项由服务按文件系统选择：NTFS 用内核 `ntfs3`（`uid=1000,gid=1000,dmask=0002,fmask=0002`），ext4/ext3/ext2/exfat/vfat/btrfs/xfs/f2fs 使用对应默认选项
- **本页面不格式化、不改分区**。如果分区没有文件系统，请先在 Linux 上用 `mkfs.*` 处理（先确认数据已备份）
- 设置分区用途：每个 `/mnt/*` 挂载分区可设为「共享区（所有人可见）」或「仅管理员可见」，并填写显示名称。全站只能有一个共享区；把另一个分区设为共享区时，旧共享区会自动改为管理员可见

注意：
- 拔盘前先在页面卸载，或关机后再拔；避免写入过程中断电
- 同一块物理盘上的多个分区会一起损坏，重要资料请再备份到电脑/其他盘/网盘
- NTFS 没有 Unix 文件权限概念，共享区里的文件对所有能访问共享区的账号可见；敏感文件放私人文件夹

### 5. Tailscale 外网访问（推荐）

在板子上：

```sh
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --hostname=onecloud-nas
```

按终端输出的链接在浏览器里授权登录。电脑/手机安装 Tailscale 并登录同一个 tailnet，记下板子在 Tailscale 里的 `100.x.x.x` 地址。之后手机在任何网络都能通过这个地址访问 NAS（比端口映射安全，不暴露公网端口）。

### 6. 让手机/电脑自动选择地址

编辑 `nas/public/index.html` 中 `pickBase()` 的两处占位符：

```js
add(location.origin); add('http://NAS_LAN_IP'); add('http://NAS_TAILSCALE_IP');
```

把 `NAS_LAN_IP` 换成板子的局域网 IP（例如 `192.168.1.50`），`NAS_TAILSCALE_IP` 换成它的 Tailscale IP（`100.x.x.x`）。然后重新复制到板子：

```sh
sudo cp nas/public/index.html /opt/nas_mobile/public/index.html
sudo systemctl restart nas-mobile
```

打开页面后：
- 自动探测哪个地址可达（先当前地址，再局域网，再 Tailscale），顶部徽标显示「家中」或「远程」
- 登录时勾选「记住账号密码，下次自动登录」，之后打开直接进入
- 手机浏览器右上角菜单可「添加到主屏幕」，当 App 一样打开（HTTP 下不能使用 Service Worker/PWA 安装提示，但页面本身可用）
- 页面右上角可手动切「手机版 / 电脑版」，视口检测不准确时使用

### 7. Samba（可选）

如果还想让 Windows/macOS/手机文件管理器直接访问共享区，可以安装 Samba。`nas-mobile` 更换共享区时会自动把 `/etc/samba/smb.conf` 中 `[nas]` 段落的 `path =` 改为新的共享区挂载点（修改前备份为 `.bak-<时间戳>`），所以请保持段落名为 `[nas]`。

示例（按需修改密码）：

```sh
sudo apt-get install -y samba
sudo useradd -M -s /usr/sbin/nologin nas
sudo smbpasswd -a nas
```

在 `/etc/samba/smb.conf` 末尾加入：

```ini
[nas]
   path = /mnt/usb
   read only = no
   valid users = nas
   force user = nas
   force group = nas
   create mask = 0664
   directory mask = 0775
```

然后：

```sh
sudo systemctl enable --now smbd nmbd
```

Windows 访问 `\\<板子IP>\nas`；macOS 用 Finder「前往 → 连接服务器」输入 `smb://<板子IP>/nas`。注意 SMB 账号与网页账号是两套独立账号。

### 8. SFTP

沿用系统 SSH 账号即可，例如 WinSCP / Cyberduck 连接 `<板子IP>:22`，文件目录看 `/mnt/usb`（共享区）和 `/srv/nas-private/<用户名>`。SSH 的 root 密码请自行改强，不要用默认密码。

## 配置项

NAS 网页版支持以下环境变量（可在 `nas-mobile.service` 的 `Environment=` 中设置）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `NAS_PORTS` | `80,8081` | 监听端口（逗号分隔） |
| `NAS_SHARED` | `/mnt/usb` | 默认共享区根目录（也会被存储配置覆盖） |
| `NAS_PRIVATE` | `/srv/nas-private` | 私人文件夹根目录 |
| `NAS_USERS` | `<程序目录>/users.json` | 账号文件 |
| `NAS_SETTINGS` | `<程序目录>/settings.json` | 站点设置文件 |
| `NAS_STORAGE` | `<程序目录>/storage.json` | 分区用途/显示名配置 |
| `NAS_THUMBS` | `<程序目录>/thumbs` | 缩略图缓存目录 |
| `NAS_MCP_HEALTH` | `http://127.0.0.1:8933/health` | 状态页检查 MCP 健康用的地址 |
| `NAS_ADMIN_PW` | `nas1234` | 首次启动且没有 users.json 时的管理员初始密码（建议安装前设置强密码） |
| `NAS_GUEST_PW` | `guest1234` | 首次启动且没有 users.json 时的普通用户初始密码（建议安装前设置强密码） |

`mcp/config.json` 配置项：

```json
{
  "port": 8933,
  "token": "换成足够长的随机口令",
  "roots": ["/mnt", "/srv", "/opt/ling_mcp/data"],
  "engines": ["sogou", "baidu", "bing"],
  "diary_dir": "/opt/ling_mcp/diary"
}
```

## 安全建议

- **不要把 80、8081、8933、22 等端口直接映射到公网**，优先使用 Tailscale 或仅内网访问
- 安装后立即修改 `admin` 默认密码；不需要的默认账号及时改密码或删除
- MCP 口令、账号密码、`users.json`、`config.json`、`settings.json`、`storage.json` 都不要提交到 GitHub（`.gitignore` 已忽略这些运行时文件）
- 上传仓库前检查一次：`grep -rnE 'nas1234|guest1234|REPLACE_WITH|token|password' .`，确认没有真实凭据或私人 IP/域名
- 重要数据做好备份：单台玩客云 + 单块 USB 盘存在单点故障；硬盘坏了两块分区会同时丢
- 供电要稳：12V 2.5A 电源 + 带供电硬盘盒；拔盘或断电前先卸载/关机
- 管理员能查看所有人的私人文件夹，这是设计行为；需要隔离请使用不同的系统用户/独立设备
- 项目没有内置 HTTPS；跨公网请通过 Tailscale 等加密隧道，不要直接走明文 HTTP
- 定期更新 Armbian 与依赖，检查硬盘健康（`smartctl` 等）

## 已知限制 / 后续计划

- 私人文件夹存放在 eMMC 的 `/srv/nas-private`，不占 USB 硬盘空间；AI 日记默认在 `/opt/ling_mcp/diary`，也可以自行改到 `/mnt/ai`
- 缩略图依赖 Python3 + Pillow；缺少 Pillow 时网页其它功能正常
- 上传不支持断点续传；zip 解压仅在服务端完成；手机浏览器不能直接选择整个文件夹，需要先把文件夹压缩为 zip 再上传，页面会自动解压
- 无数据库，账号/设置是本地 JSON 文件；登录会话保存在内存中，服务重启后需重新登录
- 没有配额、回收站、文件版本/历史
- 没有内置 HTTPS、没有防病毒/文件类型审查
- 管理员可见所有私人文件夹
- Tailscale 节点被移出 tailnet 后会掉线，需要重新 `tailscale up` 授权；IP 可能变化
- 待做/可贡献方向：自动备份（电脑/另一块盘/网盘）、硬盘 SMART 监控、HTTPS/反向代理、Android 原生 App、只读角色、配额、回收站、上传断点续传、`nas_status` 对全部分区的统计等

## 贡献与交流

- 欢迎开 **Issue** 描述你的想法、改进点或遇到的问题（请附设备/系统版本/日志，并删掉密码、token、私人 IP）
- 欢迎 **Pull Request**：小改动直接提；涉及接口/UI 大改建议先开 Issue 讨论
- 测试环境：玩客云 WS1608 / Armbian bookworm（armhf）/ Node.js v18.20.4 / Pillow 9.4.0；不同系统版本、内核（ntfs3 支持）可能需要微调
- 如果这个方案对你有帮助，欢迎给个 Star，让更多有相似想法的玩家看到

## 许可证

[MIT](LICENSE)
