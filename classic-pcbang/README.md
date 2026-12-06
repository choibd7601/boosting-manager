# classic pcbang · WireGuard 피어 관제

미크로틱 라우터 2대(14.56.44.252, 14.56.44.251)의 WireGuard 서버(wg0)에 RouterOS REST API로 접속해
피어를 조회하고 시작(enable)·정지(disable)하는 관리 페이지입니다.

| 회선 | 라우터 | 보여주는 피어 |
| --- | --- | --- |
| A 회선 | 14.56.44.252 | peer61 ~ peer100 (40개) |
| B 회선 | 14.56.44.251 | peer150 ~ peer200 (51개) |

피어 번호는 피어의 `name`(또는 `comment`)에 있는 `peerN`에서 읽습니다.

## 1. 라우터 설정 (두 대 모두)

```
# REST 전용 계정
/user/group/add name=wg-api policy=read,write,api,rest-api,!ftp,!reboot,!policy,!sensitive,!ssh,!telnet,!winbox,!web
/user/add name=api-wg group=wg-api password="길고-무작위-비밀번호"

# HTTPS(www-ssl)만 켜기 (B 라우터는 common-name 을 14.56.44.251 로)
/certificate/add name=rest common-name=14.56.44.252 days-valid=3650
/certificate/sign rest
/ip/service/set www-ssl certificate=rest port=8443 disabled=no
/ip/service/set www disabled=yes
```

## 2. Vercel 프로젝트

1. Vercel에서 **새 프로젝트**로 이 저장소를 가져오고 **Root Directory 를 `classic-pcbang`** 으로 지정합니다.
2. Storage 탭에서 **Upstash Redis** 를 연결합니다 (`KV_REST_API_URL`, `KV_REST_API_TOKEN` 자동 입력).
3. 환경변수를 넣고 다시 배포합니다.

| 환경변수 | 예시 | 설명 |
| --- | --- | --- |
| `ADMIN_PASSWORD` | (비밀) | 관리 페이지 비밀번호 |
| `ROUTER_A_URL` | `https://14.56.44.252:8443` | A 라우터 REST 주소 |
| `ROUTER_A_USER` / `ROUTER_A_PASS` | `api-wg` / (비밀) | REST 전용 계정 |
| `ROUTER_A_FINGERPRINT` | `AD:1D:…` | A 라우터 인증서 지문 (아래 3번) |
| `ROUTER_B_URL` | `https://14.56.44.251:8443` | B 라우터 REST 주소 |
| `ROUTER_B_USER` / `ROUTER_B_PASS` / `ROUTER_B_FINGERPRINT` | | B 라우터 |
| `ROUTER_A_RANGE` / `ROUTER_B_RANGE` | `61-100` / `150-200` | 선택. 보여줄 피어 번호 범위 |
| `ROUTER_A_IFACE` / `ROUTER_B_IFACE` | `wg0` | 선택. 기본 wg0 |
| `ROUTER_A_NAME` / `ROUTER_B_NAME` | `A 회선` | 선택. 메뉴에 보일 이름 |
| `WG_ENABLE_FIX` | `0` | 선택. 시작할 때 responder 토글 보정 끄기 (기본 켜짐) |
| `AUTO_EXPIRE_STOP` | `1` | 선택. 매일 01:00 만료일 지난 피어 자동 정지 |
| `CRON_SECRET` | (무작위) | `AUTO_EXPIRE_STOP=1` 일 때 필요 |

## 3. 인증서 지문 넣기

라우터 인증서는 자체 서명이라, 페이지는 **지문이 일치하는 라우터에만** 계정 정보를 보냅니다.
지문을 비워 두고 배포한 뒤 페이지의 **연결 상태** 메뉴를 열면 라우터가 보낸 지문이 표시됩니다.
라우터 터미널의 `/certificate/print detail where name=rest` 에 나오는 `fingerprint` 와 같은지 확인하고
`ROUTER_A_FINGERPRINT` / `ROUTER_B_FINGERPRINT` 에 넣은 뒤 다시 배포하세요.

## RouterOS 7.24 주의

7.24 계열에서 피어를 정지했다가 다시 시작하면, 활성으로 보이지만 통신이 안 되는 문제가 보고되어 있습니다
([미크로틱 포럼](https://forum.mikrotik.com/t/v7-24-wireguard-peer-is-never-reinstalled-into-the-data-plane-after-disable-enable/272439)).
그래서 "시작" 때 피어의 `responder` 값을 한 번 바꿨다 되돌리는 보정을 기본으로 넣었습니다.
처음에는 시험용 피어 하나로 정지 → 시작 → 핸드셰이크가 다시 잡히는지 확인하세요.

## API

| 경로 | 설명 |
| --- | --- |
| `GET /api/peers` | 두 라우터 피어 목록 + 사용자 정보 |
| `POST /api/peer` | `{router, id, action: "enable" | "disable"}` |
| `POST /api/bulk` | `{items: [{router, id}], action}` |
| `POST /api/meta` | `{router, name, meta}` 사용자·전화·입금자·이용료·만료일·체크박스 |
| `GET /api/logs` | 작업 기록 (최근 1,000건) |
| `GET /api/health` | 라우터 연결·버전·인증서 지문 확인 |
| `GET /api/cron` | Vercel Cron 전용 (만료 자동 정지) |

모든 API는 `x-admin-key` 헤더의 관리자 비밀번호를 확인합니다. 라우터 계정은 서버 환경변수에만 있습니다.
