#!/bin/sh
# OneCloud MCP server installer (Armbian / Debian)
# Usage: sh install.sh
set -e
cd "$(dirname "$0")"

echo "==> 检查 Node.js"
if ! command -v node >/dev/null 2>&1; then
  echo "没找到 node，尝试用 apt 安装（Debian bookworm 自带 nodejs 18）..."
  apt-get update
  apt-get install -y nodejs
fi
NODE_VER=$(node -v)
echo "Node: $NODE_VER"
case "$NODE_VER" in
  v18.*|v19.*|v20.*|v21.*|v22.*|v23.*|v24.*|v25.*|v26.*) ;;
  *) echo "警告：需要 Node.js 18 及以上，当前是 $NODE_VER" ;;
esac

echo "==> 安装到 /opt/ling_mcp"
mkdir -p /opt/ling_mcp
cp server.js /opt/ling_mcp/server.js
if [ ! -f /opt/ling_mcp/config.json ]; then
  cp config.example.json /opt/ling_mcp/config.json
  TOKEN=$(node -e "console.log(require('crypto').randomBytes(16).toString('hex'))")
  sed -i "s/REPLACE_WITH_A_LONG_RANDOM_TOKEN/$TOKEN/" /opt/ling_mcp/config.json
  chmod 600 /opt/ling_mcp/config.json
  echo "已生成随机访问口令并写入 /opt/ling_mcp/config.json"
else
  echo "保留已有配置 /opt/ling_mcp/config.json"
fi
mkdir -p /opt/ling_mcp/diary /opt/ling_mcp/data

echo "==> 安装 systemd 服务"
cp ling-mcp.service /etc/systemd/system/ling-mcp.service
systemctl daemon-reload
systemctl enable ling-mcp
systemctl restart ling-mcp

echo "==> 等待启动"
sleep 2
systemctl --no-pager --lines=5 status ling-mcp || true

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
[ -z "$IP" ] && IP=$(ip route get 1 2>/dev/null | awk '{print $7; exit}')
TOKEN=$(node -e "console.log(require('/opt/ling_mcp/config.json').token||'')" 2>/dev/null || true)

echo ""
echo "=============================================="
echo " 安装完成"
echo " 本机 IP:    $IP"
echo " 健康检查:   http://$IP:8933/health"
echo " MCP 地址:   http://$IP:8933/mcp/$TOKEN"
echo " 备用写法:   http://$IP:8933/mcp?token=$TOKEN"
echo " 看日志:     tail -f /opt/ling_mcp/server.log"
echo " 重启动:     systemctl restart ling-mcp"
echo " 注意：地址里的口令是访问凭据，不要发到公开场合。"
echo "=============================================="
