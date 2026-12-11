#!/data/data/com.termux/files/usr/bin/bash
# wa-sender on the phone. Usage:
#   curl -fsSL https://raw.githubusercontent.com/bcashapp-mm625/wa-sender/main/termux-setup.sh | bash -s -- <KEY> <PHONE>
set -u
KEY="${1:-}"
PHONE="${2:-201108824685}"
if [ -z "$KEY" ]; then echo "محتاج المفتاح"; exit 1; fi

echo "[1/4] بنزل الأدوات..."
pkg update -y >/dev/null 2>&1 || true
pkg install -y nodejs-lts git >/dev/null 2>&1 || pkg install -y nodejs git >/dev/null 2>&1

echo "[2/4] بنزل الكود..."
rm -rf "$HOME/wa-sender"
git clone --depth 1 https://github.com/bcashapp-mm625/wa-sender.git "$HOME/wa-sender" >/dev/null 2>&1 || { echo "فشل التنزيل، اتأكد من النت"; exit 1; }
cd "$HOME/wa-sender" || exit 1

echo "[3/4] بنركب المكتبات، دقيقة تقريبا..."
npm install --no-audit --no-fund --silent >/dev/null 2>&1

CFG=$(curl -fsSL "https://wa-sender.mmshmhm625.workers.dev/api/hostconfig?k=$KEY")
REDIS_URL=$(printf '%s' "$CFG" | sed -n 's/.*"redis_url":"\([^"]*\)".*/\1/p')
if [ -z "$REDIS_URL" ]; then echo "مش قادر أجيب الإعدادات، المفتاح غلط؟"; exit 1; fi

termux-wake-lock 2>/dev/null || true

echo "[4/4] بنشغل الإرسال. لو طلع كود، اكتبه في واتساب:"
echo "        الإعدادات > الأجهزة المرتبطة > الربط برقم الهاتف"
echo ""
while true; do
  REDIS_URL="$REDIS_URL" PAIR_PHONE="$PHONE" LOOP_SECONDS=0 node sender.js auto
  echo "الاتصال اتقطع، بحاول تاني بعد 5 ثواني..."
  sleep 5
done
