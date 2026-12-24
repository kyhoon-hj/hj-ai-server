# 운영 DB 계정 분리

API와 고객문의는 `hj_ai_runtime`으로 접속한다. API 배포에서만 `hj_ai_migrator`로
Prisma 마이그레이션을 먼저 실행한다. 두 URL은 같은 RDS의 `hj-ai` DB를 가리키고 TLS를
사용해야 한다. 서버의 소유자만 읽을 수 있는 파일에 각각 URL 한 줄을 저장한다.

DBA는 첫 배포 전에 `hj_ai_migrator`의 앱 스키마 및 기존 테이블·시퀀스·타입과
`_prisma_migrations` 소유권을 확인한다. 새 객체의 기본 권한은 migrator에 설정하고,
`hj_ai_runtime`에는 업무 테이블 DML과 필요한 시퀀스 권한만 부여한다. 확장 설치처럼
추가 권한이 필요한 변경은 별도 DBA 작업으로 처리한다.
빈 DB를 처음 구축할 때는 DBA가 `vector`를 설치하고 초기 마이그레이션을 별도 작업으로
적용한다. 그때 `_prisma_migrations`에 부여된 운영 계정 권한을 회수한 후 아래 배포
명령을 실행한다.

일반 운영 Compose 배포는 릴리스 디렉터리에서 아래 명령을 실행한다. 새 이미지는
배포 전에 서버에서 준비한다.

```bash
node deploy/deploy-production.mjs app /secure/hj-ai/runtime-url /secure/hj-ai/migration-url -- \
  --project-directory "$PWD" --project-name hj-ai-server \
  --env-file .env -f deploy/compose.production.yml
```

EC2의 비공개 Compose를 사용하는 배포에서는 기존 프로젝트 이름과 승인된 이미지 오버레이를
그대로 넘긴다. runtime URL을 주입하고 API 시작 명령을 지정하는 계정 분리 오버레이가
최종 설정에 반영되어야 한다. 서버에서 사용 중인 이미지 ID와 오버레이 순서를 먼저 확인한다.

```bash
node deploy/deploy-production.mjs app /secure/hj-ai/runtime-url /secure/hj-ai/migration-url -- \
  -p hj-ai-server -f /secure/hj-ai-server/compose.json \
  -f deploy/compose.ec2-migration.ai.yml -f /secure/approved-ai-release.json

node deploy/deploy-production.mjs customer-inquiry /secure/hj-ai/runtime-url - -- \
  -p hj-ai-customer-inquiry -f /secure/hj-ai-customer-inquiry/compose.json \
  -f deploy/compose.ec2-migration.inquiry.yml
```

마이그레이션 실패 시 API 교체 전에 배포가 종료된다. 이미지 교체 후 readiness 실패 시에는
직전 검증된 이미지와 운영 계정 설정을 사용해 앱을 복구한다. 스키마 변경의 복구는
앱 복구와 별개로 관리한다.

현재 배포의 사전 점검은 위 명령에서 서비스 이름 앞에 `--check`를 추가한다. API는
`prisma migrate status`로 이력을 조회하고 고객문의는 Compose 설정을 검증한다.
현재 운영 서버의 보호된 `deployment-tools`에 Node 실행 파일과 서울 RDS CA가 있다.
운영 Compose에 CA를 읽기 전용으로 연결하고 두 URL에 `sslmode=verify-full`과
`sslrootcert=/run/hj-ai-rds-ca.pem`을 사용한다.
