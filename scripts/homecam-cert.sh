#!/bin/bash
# 외출 모드 홈캠용 https 인증서를 만든다 (아이패드 사파리는 https 에서만 카메라를 켠다).
# 집 안 주소(192.168.0.0/16)에만 쓸 수 있게 묶은 인증 기관을 만들고, 이 맥 주소로 서버 인증서를 낸다.
# 사용: scripts/homecam-cert.sh 192.168.0.10   → data/certs/{ca.crt,ca.key,server.crt,server.key}
set -euo pipefail
IP="${1:?이 맥의 집 안 IP 주소를 넣어 주세요}"
DIR="$(cd "$(dirname "$0")/.." && pwd)/data/certs"
mkdir -p "$DIR" && chmod 700 "$DIR" && cd "$DIR"

if [ ! -f ca.key ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout ca.key -out ca.crt \
    -subj "/CN=Claude Home Cam CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "nameConstraints=critical,permitted;IP:192.168.0.0/255.255.0.0,permitted;DNS:homecam.invalid"
fi

openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=homecam.invalid"
cat > server.ext <<EXT
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:${IP},DNS:homecam.invalid
EXT
# 애플 기기는 서버 인증서 유효 기간 825일 이하만 믿는다
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 800 -sha256 -extfile server.ext -out server.crt
rm -f server.csr server.ext
chmod 600 ca.key server.key
echo "만들었어요: $DIR"
