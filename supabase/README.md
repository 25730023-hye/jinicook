# 지니쿡(JiniCook) Supabase 데이터베이스 구축 가이드 (3단계-2)

Supabase Dashboard에서 아래 순서대로 실행하면 테이블·RLS 보안 정책·검색 RPC·공식 레시피 537건 적재까지 안전하게 완료할 수 있습니다.

## 1. SQL 실행 순서 (Supabase Dashboard → SQL Editor)
1. `supabase/01_tables_and_indexes.sql` 전체 복사 → 붙여넣기 → **Run**
   - 6개 테이블(`recipes`, `recipe_ingredients`, `recipe_steps`, `favorites`, `view_history`, `shopping_cart`) 및 인덱스 생성
2. `supabase/02_rls_and_grants.sql` 전체 복사 → 붙여넣기 → **Run**
   - 6개 테이블 전체 RLS 활성화
   - 비로그인(`anon`): 공식 레시피 3테이블 **읽기 전용**만 허용 (즐겨찾기·최근 기록·장바구니 접근 전면 차단)
   - 정식 로그인(`authenticated`, 비익명): 본인 데이터(`auth.uid() = user_id`)만 접근 허용
3. `supabase/03_search_rpc.sql` 전체 복사 → 붙여넣기 → **Run**
   - DB 검색·7종 상세 필터·18건 페이지네이션 RPC(`search_recipes_paginated`) 및 필터 메타데이터 집계 RPC(`get_recipe_filter_metadata`) 생성

## 2. 공식 JSON 데이터 이전 (537 / 5,933 / 2,870건)
1. 프로젝트 루트의 `.env.example`을 복사해 `.env` 파일 생성
2. Supabase Dashboard → **Project Settings → API**에서 확인한 값을 `.env`에 입력:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY` *(주의: 절대 프런트엔드 코드나 Git에 올리지 마세요!)*
3. 터미널(PowerShell)에서 아래 명령 실행:
   ```powershell
   python supabase/seed_to_supabase.py
   ```
   - `recipes` (200건×3배치) → `recipe_ingredients` (500건×12배치) → `recipe_steps` (500건×6배치) 순으로 안전 적재 후 건수를 자동 검증합니다.

## 3. 이전 및 보안 최종 검증
- Supabase Dashboard → **SQL Editor**에서 `supabase/04_verify_migration.sql`을 실행하여 다음 결과를 확인합니다.
  - 테이블 건수: `recipes = 537`, `recipe_ingredients = 5,933`, `recipe_steps = 2,870`
  - 고아 외래키: `0`, `0`
  - NULL 보존: `servings = 11`, `image_file = 313`, `amount = 8`, `tip = 2,685`
  - RLS 활성화: 6개 테이블 모두 `rowsecurity = true`
  - `'김치'` 검색 RPC: `total_count = 58`, 1페이지 18건 반환
