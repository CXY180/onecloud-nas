#!/bin/sh
# OneCloud NAS web app installer (Armbian / Debian)
# Usage: sh install.sh
set -e
cd "$(dirname "$0")"

echo "==> 检查 Node.js"
if ! command -v node >/dev/null 2>&1; then
  echo "没找到 node，尝试用 apt 安装（Debian bookworm 自带 nodejs 18）..."
  apt-get update
  apt-get install -y nodejs
fi
echo "Node: $(node -v)"

echo "==> 安装可选依赖：Python3 + Pillow（用于图片缩略图）"
if command -v python3 >/dev/null 2>&1; then
  python3 -c "import PIL" 2>/dev/null || apt-get install -y --no-install-recommends python3-pil || echo "警告：Pillow 安装失败，缩略图功能不可用（其它功能正常）"
else
  apt-get update && apt-get install -y python3 python3-pil || echo "警告：Python3/Pillow 安装失败，缩略图功能不可用"
fi

echo "==> 安装到 /opt/nas_mobile"
mkdir -p /opt/nas_mobile/public /srv/nas-private /mnt/usb
cp server.js thumb.py unzip.py /opt/nas_mobile/
cp public/index.html /opt/nas_mobile/public/index.html
chmod 755 /opt/nas_mobile/server.js

echo "==> 安装 systemd 服务"
cp nas-mobile.service /etc/systemd/system/nas-mobile.service
systemctl daemon-reload
systemctl enable nas-mobile
systemctl restart nas-mobile

echo "==> 等待启动"
sleep 2
systemctl --no-pager --lines=5 status nas-mobile || true

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
[ -z "$IP" ] && IP=$(ip route get 1 2>/dev/null | awk '{print $7; exit}')

echo ""
echo "=============================================="
echo " 安装完成"
echo " 本机 IP:    $IP"
echo " 网页入口:   http://$IP/"
echo " 备用端口:   http://$IP:8081/"
echo " 默认账号:   admin / nas1234 （管理员）"
echo "             guest / guest1234 （普通用户）"
echo " 请登录后立刻在“管理 → 用户管理”修改密码！"
echo " 看日志:     journalctl -u nas-mobile -f"
echo " 重启动:     systemctl restart nas-mobile"
echo "=============================================="
