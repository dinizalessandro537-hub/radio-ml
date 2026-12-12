#!/bin/bash
# Abre o Chrome do servidor numa tela remota (no navegador) pra logar a conta do YouTube Music.
# Uso (como root):  bash logar-conta.sh        -> liga a tela remota
#                   bash logar-conta.sh fim    -> desliga a tela remota e volta a rádio
set -e
USR=radio
DIR=/home/$USR/servidor
DOMINIO=$(grep -m1 -o '^[^ {]*' /etc/caddy/Caddyfile)

if [ "$1" = "fim" ]; then
  pkill -u $USR -f x11vnc || true
  pkill -u $USR -f websockify || true
  pkill -u $USR -f "user-data-dir=$DIR/perfil-chrome" || true
  pkill -u $USR -f "Xvfb :98" || true
  cat > /etc/caddy/Caddyfile <<EOF
$DOMINIO {
	reverse_proxy 127.0.0.1:8080 {
		flush_interval -1
	}
}
EOF
  systemctl reload caddy
  systemctl start radio
  echo "Pronto: tela remota desligada e rádio ligada de novo."
  exit 0
fi

apt-get install -y x11vnc novnc websockify >/dev/null
systemctl stop radio
sleep 2

SENHA_VNC=$(tr -dc 'a-z0-9' </dev/urandom | head -c 8)
CHROME=$(ls -d /home/$USR/.cache/ms-playwright/chromium-*/chrome-linux*/chrome 2>/dev/null | tail -1)
[ -x "$CHROME" ] || { echo "Chromium não encontrado"; exit 1; }

sudo -u $USR -H bash -c "
  rm -f /tmp/.X98-lock '$DIR'/perfil-chrome/Singleton*
  Xvfb :98 -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 &
  sleep 1
  DISPLAY=:98 nohup '$CHROME' --no-sandbox --user-data-dir='$DIR/perfil-chrome' --no-first-run --no-default-browser-check \
     --start-maximized --lang=pt-BR https://accounts.google.com/ServiceLogin?continue=https://music.youtube.com/ >/dev/null 2>&1 &
  x11vnc -display :98 -localhost -forever -shared -passwd '$SENHA_VNC' -rfbport 5998 -quiet -bg >/dev/null 2>&1
  websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5998 >/dev/null 2>&1 &
"

cat > /etc/caddy/Caddyfile <<EOF
$DOMINIO {
	handle_path /tela/* {
		reverse_proxy 127.0.0.1:6080
	}
	reverse_proxy 127.0.0.1:8080 {
		flush_interval -1
	}
}
EOF
systemctl reload caddy

echo
echo "=============== TELA REMOTA LIGADA ==============="
echo " Abra:  https://$DOMINIO/tela/vnc.html?path=tela/websockify&autoconnect=1&resize=scale"
echo " Senha da tela: $SENHA_VNC"
echo " Faça login na conta secundária e depois rode:  bash $DIR/logar-conta.sh fim"
echo "==================================================="
