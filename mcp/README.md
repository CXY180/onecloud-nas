# ling-mcp · 玩客云 MCP 服务

给支持 MCP 的 AI 助手/客户端用的轻量 MCP 服务，单文件 Node.js，不依赖第三方 npm 包。在玩客云（Armbian/Debian，Node 18+）上运行，默认监听 `8933`。

## 工具（10 个）

| 工具 | 说明 | 需要网络 |
|---|---|---|
| `read_file` | 读取允许目录内的文本文件（可分段） | 否 |
| `write_file` | 写文本文件（自动创建目录） | 否 |
| `create_directory` | 创建文件夹 | 否 |
| `search_files` | 按通配符查找文件 | 否 |
| `web_search` | 搜狗 → 百度 → 必应 自动切换 | 是 |
| `web_fetch` | 抓取网页正文 | 是 |
| `hot_news` | 百度热搜 + 今日头条热榜 | 是 |
| `community_scan` | 抓取社区/资讯站标题（失败自动落 IT 之家等） | 是 |
| `append_diary` | 写日记（`daily`）或摘要（`digest`） | 否 |
| `nas_status` | 玩客云 NAS 的系统/存储/MCP/SSH/SMB 状态摘要 | 否 |

## 部署

```sh
sudo sh install.sh
```

会把服务装到 `/opt/ling_mcp/`，首次安装会从 `config.example.json` 生成 `config.json` 并写入随机访问口令（权限 600），安装为 systemd 服务 `ling-mcp` 并开机自启。

安装结束后终端会打印：

```
健康检查: http://<IP>:8933/health
MCP 地址: http://<IP>:8933/mcp/<token>
```

在支持 MCP 的 AI 助手或客户端里添加 MCP 时填 `/mcp/<token>` 的地址；也可以写成 `http://<IP>:8933/mcp?token=<token>`。

## 配置 `/opt/ling_mcp/config.json`

| 字段 | 说明 |
|---|---|
| `port` | 监听端口，默认 `8933` |
| `token` | 访问口令；**只用足够长的随机字符串，不要提交到仓库** |
| `roots` | 允许 AI 读写的目录，默认 `/mnt`、`/srv`、`/opt/ling_mcp/data` |
| `engines` | 网页搜索使用的搜索引擎顺序 |
| `diary_dir` | 日记写入目录，默认 `/opt/ling_mcp/diary` |

修改配置后：`sudo systemctl restart ling-mcp`。看日志：`journalctl -u ling-mcp -f` 或 `/opt/ling_mcp/server.log`。

## 安全提示

- 服务监听 `0.0.0.0:8933`，只应在局域网/Tailscale 内使用，不要把端口映射到公网
- 口令在 URL 路径/查询串里，不要截图或粘贴到公开场合
- `roots` 包含 `/srv` 时，AI 也能读取 `/srv/nas-private` 下的私人文件夹内容；如果不希望这样，把它们从 `roots` 中移除或改用更小的子目录
- 该 MCP 不提供截图、键鼠控制、OCR、Playwright 等桌面能力；这些可以放在电脑端的 MCP 上
