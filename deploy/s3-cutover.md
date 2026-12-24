# HJ AI 전용 S3 전환

2026-12-04 KST 기준 운영 API와 고객문의 워커는 서울의 `hj-erp-saas-s3`를 사용한다. 이번 변경은 다음 배포를 위한 설정이다.

| 버킷 내 경로 | 사용처 | 원본과 전용 버킷의 현재 객체 수 |
| --- | --- | ---: |
| `hj-ai-demo-store-a/` | 검증 데모의 파일 API와 지식 업로드·색인 | 각 10 |
| `hj-ai-service-demo-store-a/` | 서비스 데모의 파일 API와 지식 업로드·색인 | 각 1 |
| `hj-ai-server-releases/` | 배포 담당자의 릴리스 소스와 운영 스크립트 게시·서명 | 각 4 |
| `hj-ai-server/` | 배포 담당자의 `releases/` 하위 아카이브 게시·서명 | 각 2 |

## 설정과 저장된 주소

- API와 같은 DB를 읽는 고객문의 워커에 변경 코드와 `HJ_AI_S3_BUCKET=hj-ai-service`를 함께 배포한다. 표준 운영 Compose 및 EC2 오버레이의 기본값이다. 종전 이미지는 새 변수를 읽지 않으므로 오버레이의 이미지 ID도 승인된 빌드로 교체해야 한다.
- 두 데이터 경로는 인증된 appcode로 선택하며 기존 키를 유지한다. `AWS_S3_BUCKET`, `AWS_S3_REGION`, `AWS_S3_CDN_URL`은 다른 앱의 기존 값으로 둔다. ERP, `uploads/`, 다른 데모 appcode, 파일 CDN의 origin 변경은 필요하지 않다.
- 파일 목록·상세·업로드 응답의 `url`은 API의 `/storage/download?key=...`를 가리킨다. 소비자는 해당 앱의 `appkey` 헤더를 보낸다. 외부 배포 주소는 `API_BASE_URL`, 경로 접두사는 `API_GLOBAL_PREFIX`를 사용한다. 새 버킷의 네 가지 퍼블릭 액세스 차단을 모두 유지한다.
- 기존 `knowledge_file`의 버킷·키·URL은 DB에 보존한다. 대상 앱의 공유 버킷 행은 API 응답에서 새 버킷과 다운로드 주소로 해석한다. 색인·재시도·요청에 의한 객체 정리는 기존 키와 appcode로 같은 버킷을 선택한다. `direct-text` 행은 S3 파일이 아니다. 이미 외부에 보관된 CDN URL은 소비자가 파일 상세를 다시 조회해 갱신해야 한다.
- 운영 DB 읽기 전용 집계에서 두 앱에 공유 CDN을 가리키는 색인 완료 행 3개와 보관 행 14개가 있었다. 활성 S3 파일 3개는 새 버킷에서 DB의 키와 크기가 모두 일치했다. 직접 입력 행 4개는 별도다. 보관 행 수는 현재 S3 객체 수와 다를 수 있다.

## 릴리스 게시와 다운로드

저장소 루트에서 AWS CLI 자격으로 실행한다. 기본 버킷은 `hj-ai-service`, 리전은 `ap-northeast-2`다. 별도 환경에서는 `HJ_AI_RELEASE_BUCKET`으로 릴리스 버킷을 지정할 수 있다. 아래 키와 파일 경로는 예시이며 실제 게시 전에 릴리스 ID를 정한다.

```bash
node deploy/release-s3.mjs publish hj-ai-server/releases/RELEASE_ID/release.tgz ./release.tgz
node deploy/release-s3.mjs presign hj-ai-server/releases/RELEASE_ID/release.tgz 1800
node deploy/release-s3.mjs presign hj-ai-server-releases/RELEASE_ID/source.tar.gz 1800
```

서명 명령의 표준 출력은 만료 전까지 다운로드할 수 있는 URL이다. 예전 `work/`·`tmp/quota-release/`의 날짜 고정 배포 자료와 생성된 서명 URL은 배포에 재사용하지 않는다. 새 릴리스의 게시와 서명에는 위 명령을 사용한다.

## 실행 주체와 권한

운영 EC2 `i-0adcd76ad19a22d39`에서 두 Node 컨테이너의 SDK 자격으로 STS를 호출했다. 두 컨테이너 모두 IAM 사용자 `bedrock-developer`로 동작했다. 새 버킷에서 두 지식 경로의 LIST·GET에 성공했고, 각 컨테이너에서 고유 시험 객체의 PUT·HEAD·GET과 본문 대조에 성공했다. 두 경로에서 멀티파트 취소와 일반 객체 삭제도 각각 HTTP 204였다. 시험 객체의 버전과 삭제 마커는 정리했다. 기존 자격으로 전환할 때 S3 권한 추가는 필요하지 않다.

EC2 인스턴스 프로필 역할은 `hj-works-production-foundation-Ec2OperationsRole-EeRi5gIh6yOq`다. 두 prefix로 IAM 시뮬레이션한 아래 다섯 작업은 모두 `implicitDeny`였다. 앱을 역할 기반 자격으로 별도 전환할 때는 선택한 실행 역할에 다음 범위가 필요하다.

| 주체 | 리소스 범위 | 필요한 IAM 작업 |
| --- | --- | --- |
| API·색인 워커 | `arn:aws:s3:::hj-ai-service`, `s3:prefix` 조건을 `hj-ai-demo-store-a/*` 및 `hj-ai-service-demo-store-a/*`로 제한 | `s3:ListBucket` |
| API·색인 워커 | 위 두 prefix의 객체 ARN | `s3:GetObject`(HEAD 포함), `s3:PutObject`, `s3:AbortMultipartUpload`, `s3:DeleteObject`(보상·명시적 정리) |
| 릴리스 게시자·서명자 | `hj-ai-service/hj-ai-server-releases/*`, `hj-ai-service/hj-ai-server/releases/*` | 게시 시 `s3:PutObject`, 멀티파트 취소 시 `s3:AbortMultipartUpload`, 서명 URL 읽기 시 서명자의 `s3:GetObject` |
| 전환 점검자 | 두 버킷의 표 상단 네 prefix | `s3:ListBucket` 및 해당 `s3:prefix` 조건 |

전용 버킷의 기본 암호화는 SSE-S3(AES256)이며 버전 관리가 활성화돼 있다. 검증용 버전 정리에만 사용한 `s3:DeleteObjectVersion`은 앱의 일반 정리에 필요하지 않다. 릴리스 실측은 로컬 운영자 `codex-operator` 자격으로 두 경로에 고유 시험 파일을 게시하고, 서명 URL의 HTTP 200과 바이트 일치를 확인했다.

## 승인된 전환 직전 점검

1. 승인된 작업 시간에 두 앱의 파일 쓰기·삭제, 해당 작업을 처리하는 워커, 릴리스 게시를 잠시 멈추고 진행 중 요청이 끝날 때까지 기다린다. 여러 번의 목록 조회 사이에도 변경이 생길 수 있다.
2. 저장소 루트에서 `node scripts/check-s3-cutover.mjs`를 실행한다. 네 prefix를 양쪽에서 끝까지 페이지 조회해 키·크기·ETag를 비교한다. 원본에만 있는 키, 대상에만 있는 키, 값이 다른 키를 출력한다. `sourceChanged`는 12월 4일에 확인한 원본 목록 지문과의 차이다. 양쪽이 함께 변경돼도 검출한다. 현재 버전의 비교이며 메타데이터만 바뀐 이력은 포함하지 않는다.
3. 종료 코드 0은 양쪽 일치 및 원본 지문 일치, 1은 차이 발견, 2는 조회 미완료다. 차이가 있으면 해당 객체를 확인하고 승인된 변경분만 반영한 뒤 재검사한다. 원본 지문이 정당하게 바뀌었다면 변경 내역과 새 기준값을 검토해 기록한다. 이 명령은 S3에 쓰지 않는다.
4. 승인 후 API와 워커를 같은 설정으로 전환하고, 각 앱의 실제 appkey로 기존 파일 다운로드와 시험 업로드·색인을 확인한다. 릴리스 도구도 같은 시점에 전환한다. 외부 소비자가 기존 CDN 주소를 캐시한 경우 새 주소와 인증 헤더를 확인한 뒤 쓰기를 재개한다.
5. 복구 시에는 우선 쓰기를 멈춘다. 전환 후 새 버킷에만 생긴 객체·수정·삭제와 DB 참조를 대조하고 필요한 변경분을 승인받아 반영한 다음 이전 이미지·설정을 복구한다. 원본과 기존 키를 보존한다.
