#!/data/data/com.termux/files/usr/bin/bash
# wa-sender on the phone. Usage:
#   curl -fsSL https://raw.githubusercontent.com/bcashapp-mm625/wa-sender/main/install.sh | bash -s -- <KEY> [PHONE]
set -u
KEY="${1:-}"
PHONE="${2:-201108824685}"
MAX_TRIES=5

if [ -z "$KEY" ]; then echo "محتاج المفتاح"; exit 1; fi

say() { echo "$*"; }

# ---------- node health ----------
node_ok() {
  if node -v >/tmp/node.out 2>/tmp/node.err; then
    return 0
  fi
  return 1
}

node_error_is_linker() {
  grep -q "CANNOT LINK EXECUTABLE" /tmp/node.err 2>/dev/null
}

repair_node() {
  say "    بنصلح مشكلة نود... (دقيقة أو دقيقتين)"
  pkg update -y >/dev/null 2>&1 || true
  pkg upgrade -y -o Dpkg::Options::=--force-confold >/dev/null 2>&1 || true
  apt -y --fix-broken install >/dev/null 2>&1 || true
  pkg install -y libc++ nodejs >/dev/null 2>&1 || true
  pkg install --reinstall -y libc++ nodejs >/dev/null 2>&1 || pkg reinstall -y libc++ nodejs >/dev/null 2>&1 || true
}

say "[1/4] بنجهز نود..."
pkg install -y nodejs >/dev/null 2>&1 || true

if ! node_ok; then
  repair_node
  if ! node_ok; then
    # one more full round after the upgrade settles
    sleep 3
    repair_node
  fi
fi

if ! node_ok; then
  echo ""
  echo "=================================================="
  echo "  نود مش شغال على الترمكس اللي عندك."
  echo "=================================================="
  if node_error_is_linker; then
    echo "  ده معناه إن نسخة ترمكس قديمة (بتاعة جوجل بلاي)."
    echo "  جوجل بلاي مابقاش يدعم ترمكس، فلازم تنزله من F-Droid:"
    echo "    https://f-droid.org/packages/com.termux/"
    echo ""
    echo "  الخطوات:"
    echo "   1. امسح ترمكس اللي عندك (Termux)."
    echo "   2. نزل ترمكس من اللينك اللي فوق."
    echo "   3. افتحه، وبعدين شغل نفس سطر التنزيل تاني."
  else
    echo "  جرّب تقفل ترمكس وتفتحه وتشغل نفس السطر تاني."
  fi
  echo "=================================================="
  cat /tmp/node.err 2>/dev/null | head -3
  exit 1
fi
say "    نود شغال: $(node -v)"

say "[2/4] بنزل الكود..."
pkg install -y git >/dev/null 2>&1 || true
rm -rf "$HOME/wa-sender"
git clone --depth 1 https://github.com/bcashapp-mm625/wa-sender.git "$HOME/wa-sender" >/dev/null 2>&1 || { echo "فشل التنزيل، اتأكد من النت"; exit 1; }
cd "$HOME/wa-sender" || exit 1

say "[3/4] بنركب المكتبات، دقيقة تقريبا..."
if ! npm install --no-audit --no-fund --silent >/tmp/npm.log 2>&1; then
  say "    المكتبات مش راضية تتركب، بحاول تاني..."
  npm install --no-audit --no-fund >/tmp/npm.log 2>&1 || { echo "فشل تركيب المكتبات:"; tail -5 /tmp/npm.log; exit 1; }
fi

CFG=$(curl -fsSL "https://wa-sender.mmshmhm625.workers.dev/api/hostconfig?k=$KEY")
REDIS_URL=$(printf '%s' "$CFG" | sed -n 's/.*"redis_url":"\([^"]*\)".*/\1/p')
if [ -z "$REDIS_URL" ]; then echo "مش قادر أجيب الإعدادات، المفتاح غلط؟"; exit 1; fi

termux-wake-lock 2>/dev/null || true

echo "[4/4] بنشغل الإرسال. لو طلع كود، اكتبه في واتساب:"
echo "        الإعدادات > الأجهزة المرتبطة > الربط برقم الهاتف"
echo ""
say "  سيب الشاشة دي مفتوحة ومتقفلش ترمكس."

TRIES=0
while [ "$TRIES" -lt "$MAX_TRIES" ]; do
  START=$(date +%s)
  REDIS_URL="$REDIS_URL" PAIR_PHONE="$PHONE" LOOP_SECONDS=0 node sender.js auto
  CODE=$?
  RAN=$(( $(date +%s) - START ))

  if [ "$CODE" -eq 0 ]; then
    say "  الإرسال وقف لوحده بعد ما اشتغل. بحاول تاني..."
  fi

  # a run that lasted a while means node itself is fine: don't count it as a broken env
  if [ "$RAN" -ge 60 ]; then TRIES=0; fi
  TRIES=$((TRIES + 1))

  if [ "$TRIES" -ge "$MAX_TRIES" ]; then
    echo ""
    echo "=================================================="
    echo "  وقفت بعد $MAX_TRIES محاولات فاشلة."
    echo "=================================================="
    echo "  مفيش فايدة نكرر نفس الغلط. ابعتلي آخر رسالة فوق."
    echo "  لو مكتوب فيها مشكلة في نود، امسح ترمكس ونزله من:"
    echo "    https://f-droid.org/packages/com.termux/"
    echo "  وبعدها شغل نفس سطر التنزيل تاني."
    echo "=================================================="
    exit 1
  fi

  say "  محاولة $((TRIES + 1)) من $MAX_TRIES بعد 10 ثواني..."
  sleep 10
done
