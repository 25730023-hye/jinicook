-- ============================================================================
-- 지니쿡(JiniCook) 3단계-2: 데이터 이전 및 보안 설정 최종 검증 SQL
-- 실행 시점: seed_to_supabase.py 실행 완료 후 Supabase SQL Editor에서 실행
-- ============================================================================

-- 1. 테이블별 총 행 수 검증 (기대값: recipes=537, recipe_ingredients=5933, recipe_steps=2870)
SELECT 'recipes' AS table_name, COUNT(*) AS row_count, 537 AS expected_count FROM public.recipes
UNION ALL
SELECT 'recipe_ingredients', COUNT(*), 5933 FROM public.recipe_ingredients
UNION ALL
SELECT 'recipe_steps', COUNT(*), 2870 FROM public.recipe_steps;

-- 2. 외래키 고아 데이터 검증 (기대값: 모두 0)
SELECT
    (SELECT COUNT(*) FROM public.recipe_ingredients ri LEFT JOIN public.recipes r ON r.recipe_code = ri.recipe_code WHERE r.recipe_code IS NULL) AS orphan_ingredients,
    (SELECT COUNT(*) FROM public.recipe_steps rs LEFT JOIN public.recipes r ON r.recipe_code = rs.recipe_code WHERE r.recipe_code IS NULL) AS orphan_steps;

-- 3. NULL 보존 건수 검증 (기대값: servings=11, image_file=313, amount=8, tip=2685)
SELECT
    (SELECT COUNT(*) FROM public.recipes WHERE servings IS NULL) AS servings_null_11,
    (SELECT COUNT(*) FROM public.recipes WHERE image_file IS NULL) AS image_file_null_313,
    (SELECT COUNT(*) FROM public.recipe_ingredients WHERE amount IS NULL) AS amount_null_8,
    (SELECT COUNT(*) FROM public.recipe_steps WHERE tip IS NULL) AS tip_null_2685;

-- 4. 날짜 형태 amount 원본 문자열 3건 보존 검증
SELECT recipe_code, seq, name, amount
FROM public.recipe_ingredients
WHERE amount ~ '^\d{4}-\d{2}-\d{2}$'
ORDER BY recipe_code, seq;

-- 5. 동일 레시피 내 중복 재료명 보존 건수 검증 (기대값: 55개 레시피)
SELECT COUNT(*) AS recipes_with_duplicate_ingredient_names
FROM (
    SELECT recipe_code
    FROM public.recipe_ingredients
    GROUP BY recipe_code, name
    HAVING COUNT(*) > 1
) t;

-- 6. 동명 레시피 4쌍 구분 검증
SELECT name, COUNT(*) AS recipe_count, array_agg(recipe_code ORDER BY recipe_code) AS codes
FROM public.recipes
GROUP BY name
HAVING COUNT(*) > 1
ORDER BY name;

-- 7. 샘플 레시피(바질토마토두부샐러드, recipe_code=37) 상세 및 수정된 STEP 3 확인
SELECT step_no, description, tip
FROM public.recipe_steps
WHERE recipe_code = 37
ORDER BY step_no ASC;

-- 8. 전 테이블 RLS 활성화 여부 확인 (기대값: 6개 테이블 모두 rowsecurity = true)
SELECT schemaname, tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('recipes', 'recipe_ingredients', 'recipe_steps', 'favorites', 'view_history', 'shopping_cart')
ORDER BY tablename;

-- 9. 적용된 RLS 정책 목록 확인
SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- 10-1. DB 검색 RPC 정상 페이지 검증 ('김치' 1페이지: 기대 total_count=58, items 18건, has_more=true)
SELECT
    (res ->> 'total_count')::BIGINT AS total_count,
    (res ->> 'limit')::INTEGER AS page_limit,
    (res ->> 'offset')::INTEGER AS page_offset,
    (res ->> 'has_more')::BOOLEAN AS has_more,
    jsonb_array_length(res -> 'items') AS returned_items
FROM (
    SELECT public.search_recipes_paginated(p_query => '김치', p_limit => 18, p_offset => 0) AS res
) t;

-- 10-2. DB 검색 RPC 0건 결과 검증 (기대 total_count=0, items=[], has_more=false)
SELECT
    (res ->> 'total_count')::BIGINT AS total_count,
    (res ->> 'has_more')::BOOLEAN AS has_more,
    jsonb_array_length(res -> 'items') AS returned_items
FROM (
    SELECT public.search_recipes_paginated(p_query => '존재하지않는희귀식재료XYZ999', p_limit => 18, p_offset => 0) AS res
) t;

-- 10-3. DB 검색 RPC offset 초과 검증 (기대 total_count=58 유지, items=[], has_more=false)
SELECT
    (res ->> 'total_count')::BIGINT AS total_count,
    (res ->> 'offset')::INTEGER AS page_offset,
    (res ->> 'has_more')::BOOLEAN AS has_more,
    jsonb_array_length(res -> 'items') AS returned_items
FROM (
    SELECT public.search_recipes_paginated(p_query => '김치', p_limit => 18, p_offset => 100) AS res
) t;

-- 11. 필터 메타데이터 집계 RPC 검증
SELECT public.get_recipe_filter_metadata();

-- 12. 원본 JSON과 DB 전체 데이터 값 100% 일치 검증 (JSONB 배열 직렬화 기반 MD5 대조)
--     - 구분자(|, \n)나 문자열 '<NULL>' 충돌 가능성을 원천 제거하기 위해 jsonb_build_array 사용
--     - 직렬화 규칙: PostgreSQL jsonb_agg(jsonb_build_array(...) ORDER BY PK)::TEXT
--                   == Python json.dumps(arrays, ensure_ascii=False, separators=(", ", ": "))
--     - 기대 MD5 값은 seed_to_supabase.py 실행 시 출력되는 [JSONB 기준 MD5]와 1:1 동일 규칙으로 산출
WITH db_hashes AS (
    SELECT
        'recipes' AS table_name,
        md5(
            COALESCE(
                jsonb_agg(
                    jsonb_build_array(
                        recipe_code,
                        name,
                        summary,
                        cuisine,
                        dish_category,
                        cook_time_min,
                        servings,
                        difficulty,
                        image_file
                    )
                    ORDER BY recipe_code ASC
                ),
                '[]'::jsonb
            )::TEXT
        ) AS db_md5,
        '4058e4726da56c8c952a14b664adf308' AS expected_json_md5
    FROM public.recipes
    UNION ALL
    SELECT
        'recipe_ingredients',
        md5(
            COALESCE(
                jsonb_agg(
                    jsonb_build_array(
                        recipe_code,
                        seq,
                        name,
                        amount,
                        ingredient_type
                    )
                    ORDER BY recipe_code ASC, seq ASC
                ),
                '[]'::jsonb
            )::TEXT
        ),
        '108c8d3996c3c42f1442ceb76091ac28'
    FROM public.recipe_ingredients
    UNION ALL
    SELECT
        'recipe_steps',
        md5(
            COALESCE(
                jsonb_agg(
                    jsonb_build_array(
                        recipe_code,
                        step_no,
                        description,
                        tip
                    )
                    ORDER BY recipe_code ASC, step_no ASC
                ),
                '[]'::jsonb
            )::TEXT
        ),
        '894537206c04ee9d6337a435dee6df67'
    FROM public.recipe_steps
)
SELECT
    table_name,
    db_md5,
    expected_json_md5,
    (db_md5 = expected_json_md5) AS is_exact_match
FROM db_hashes;
