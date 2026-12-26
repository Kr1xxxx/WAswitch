#!/usr/bin/env bash
# CI 装 Xvfb，并让它一直不重置。
# Xvfb 默认在最后一个窗口程序断开时重置自己。自检关掉软件马上再开一次，新开的正好撞上重置就连不上，
# 报「Missing X server or $DISPLAY」（check-panel-tab 在 CI 上这样红过 3 次）。xvfb-run 按 PATH 找 Xvfb，先找到这里包的一层。
set -euo pipefail
sudo apt-get update
sudo apt-get install -y xvfb fonts-dejavu-core fonts-dejavu-mono
printf '#!/bin/sh\nexec /usr/bin/Xvfb "$@" -noreset\n' | sudo tee /usr/local/bin/Xvfb >/dev/null
sudo chmod 755 /usr/local/bin/Xvfb
[ "$(command -v Xvfb)" = /usr/local/bin/Xvfb ]
