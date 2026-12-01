-- ============================================================================
-- 지니쿡(JiniCook) 3단계-2: DB 검색·상세 필터·페이지네이션 RPC 함수 SQL
-- 실행 순서: 3/3 (02_rls_and_grants.sql 실행 직후 실행)
--
-- 설계 특징:
--   1) 텍스트 검색(동의어 확장 포함)과 7종 상세 필터를 PostgreSQL에서 직접 처리한다.
--   2) 텍스트 검색은 요리 이름, 식재료 이름, 요약 소개만 대상으로 하여
--      '밑반찬/김치' 분류명 때문에 무관한 반찬이 섞이는 문제를 방지한다.
--   3) COUNT(*) OVER() + LIMIT/OFFSET 페이지네이션으로 PostgREST 1,000행 제한을
--      안전하게 회피하며, 전체 건수와 실제 조회 결과가 항상 일치한다.
--   4) SECURITY INVOKER + SET search_path = public 으로 RLS와 보안을 준수한다.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. 검색용 식재료 동의어 확장 도우미 함수 (원본 데이터는 수정하지 않음)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.expand_ingredient_synonyms(p_term TEXT)
RETURNS TEXT[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
    v_norm  TEXT;
    v_match TEXT[];
BEGIN
    v_norm := lower(regexp_replace(COALESCE(p_term, ''), '\s+', '', 'g'));
    IF v_norm = '' THEN
        RETURN ARRAY[]::TEXT[];
    END IF;

    SELECT g.terms
    INTO v_match
    FROM (VALUES
        (ARRAY['달걀', '계란']),
        (ARRAY['돼지고기', '돈육']),
        (ARRAY['쇠고기', '소고기', '우육']),
        (ARRAY['닭고기', '닭', '계육']),
        (ARRAY['대파', '파', '실파', '쪽파']),
        (ARRAY['다진마늘', '마늘']),
        (ARRAY['다진생강', '생강']),
        (ARRAY['소금', '꽃소금', '천일염']),
        (ARRAY['설탕', '백설탕', '황설탕']),
        (ARRAY['간장', '진간장', '국간장', '양조간장']),
        (ARRAY['고춧가루', '고추가루']),
        (ARRAY['식용유', '포도씨유', '카놀라유']),
        (ARRAY['참기름', '들기름']),
        (ARRAY['애호박', '호박']),
        (ARRAY['양파', '적양파', '다진양파']),
        (ARRAY['청양고추', '풋고추', '고추']),
        (ARRAY['감자', '알감자']),
        (ARRAY['두부', '순두부', '연두부']),
        (ARRAY['버섯', '표고버섯', '느타리버섯', '새송이버섯', '팽이버섯', '양송이버섯']),
        (ARRAY['김치', '배추김치', '묵은지']),
        (ARRAY['어묵', '오뎅']),
        (ARRAY['밥', '찬밥', '공기밥', '흰밥'])
    ) AS g(terms)
    WHERE v_norm = ANY(g.terms)
    LIMIT 1;

    IF v_match IS NOT NULL THEN
        RETURN v_match;
    END IF;

    RETURN ARRAY[v_norm];
END;
$$;


-- ----------------------------------------------------------------------------
-- 2. 메인 페이지 상세 검색 필터 메타데이터 집계 RPC
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_recipe_filter_metadata()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
    SELECT jsonb_build_object(
        'cuisines', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', cuisine, 'count', cnt) ORDER BY cnt DESC, cuisine ASC)
            FROM (
                SELECT cuisine, COUNT(*)::INTEGER AS cnt
                FROM public.recipes
                WHERE cuisine IS NOT NULL AND cuisine <> ''
                GROUP BY cuisine
            ) t
        ), '[]'::jsonb),
        'categories', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', dish_category, 'count', cnt) ORDER BY cnt DESC, dish_category ASC)
            FROM (
                SELECT dish_category, COUNT(*)::INTEGER AS cnt
                FROM public.recipes
                WHERE dish_category IS NOT NULL AND dish_category <> ''
                GROUP BY dish_category
            ) t
        ), '[]'::jsonb),
        'difficulties', COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object('value', difficulty, 'count', cnt)
                ORDER BY CASE difficulty WHEN '초보환영' THEN 0 WHEN '보통' THEN 1 WHEN '어려움' THEN 2 ELSE 99 END, difficulty ASC
            )
            FROM (
                SELECT difficulty, COUNT(*)::INTEGER AS cnt
                FROM public.recipes
                WHERE difficulty IS NOT NULL AND difficulty <> ''
                GROUP BY difficulty
            ) t
        ), '[]'::jsonb),
        'servings', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', servings, 'count', cnt) ORDER BY servings ASC)
            FROM (
                SELECT servings, COUNT(*)::INTEGER AS cnt
                FROM public.recipes
                WHERE servings IS NOT NULL
                GROUP BY servings
            ) t
        ), '[]'::jsonb),
        'cook_time_min', COALESCE((SELECT MIN(cook_time_min) FROM public.recipes), 5),
        'cook_time_max', COALESCE((SELECT MAX(cook_time_min) FROM public.recipes), 180),
        'total_recipes', (SELECT COUNT(*)::INTEGER FROM public.recipes)
    );
$$;


-- ----------------------------------------------------------------------------
-- 3. 레시피 검색·7종 상세 필터·페이지네이션 RPC (18건 기본, 최대 100건 제한)
--    - 반환 형태: JSONB { total_count, limit, offset, has_more, items: [...] }
--    - 검색 결과가 0건이거나 offset이 마지막 페이지를 초과해도 total_count를 항상 반환
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.search_recipes_paginated(
    TEXT, TEXT[], TEXT[], SMALLINT, TEXT[], SMALLINT[], TEXT[], TEXT[], INTEGER, INTEGER
);

CREATE OR REPLACE FUNCTION public.search_recipes_paginated(
    p_query               TEXT DEFAULT '',
    p_cuisines            TEXT[] DEFAULT NULL,
    p_categories          TEXT[] DEFAULT NULL,
    p_max_cook_time       SMALLINT DEFAULT NULL,
    p_difficulties        TEXT[] DEFAULT NULL,
    p_servings            SMALLINT[] DEFAULT NULL,
    p_include_ingredients TEXT[] DEFAULT NULL,
    p_exclude_ingredients TEXT[] DEFAULT NULL,
    p_limit               INTEGER DEFAULT 18,
    p_offset              INTEGER DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_safe_limit   INTEGER := LEAST(GREATEST(COALESCE(p_limit, 18), 1), 100);
    v_safe_offset  INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_tokens       TEXT[];
    v_include_list TEXT[];
    v_exclude_list TEXT[];
    v_result       JSONB;
BEGIN
    SELECT COALESCE(array_agg(tok), ARRAY[]::TEXT[])
    INTO v_tokens
    FROM (
        SELECT btrim(x) AS tok
        FROM regexp_split_to_table(COALESCE(btrim(p_query), ''), '[\s,;/]+') AS x
        WHERE btrim(x) <> ''
    ) t;

    SELECT COALESCE(array_agg(btrim(x)), ARRAY[]::TEXT[])
    INTO v_include_list
    FROM unnest(COALESCE(p_include_ingredients, ARRAY[]::TEXT[])) AS x
    WHERE btrim(x) <> '';

    SELECT COALESCE(array_agg(btrim(x)), ARRAY[]::TEXT[])
    INTO v_exclude_list
    FROM unnest(COALESCE(p_exclude_ingredients, ARRAY[]::TEXT[])) AS x
    WHERE btrim(x) <> '';

    WITH recipe_ing_agg AS (
        SELECT
            ri.recipe_code,
            array_agg(ri.name ORDER BY ri.seq ASC) AS all_ing_names,
            array_agg(lower(regexp_replace(ri.name, '\s+', '', 'g')) ORDER BY ri.seq ASC) AS all_ing_norms
        FROM public.recipe_ingredients ri
        GROUP BY ri.recipe_code
    ),
    base_filtered AS (
        SELECT
            r.recipe_code,
            r.name,
            r.summary,
            r.cuisine,
            r.dish_category,
            r.cook_time_min,
            r.servings,
            r.difficulty,
            r.image_file,
            lower(regexp_replace(r.name, '\s+', '', 'g')) AS name_norm,
            lower(regexp_replace(COALESCE(r.summary, ''), '\s+', '', 'g')) AS summary_norm,
            COALESCE(ria.all_ing_names, ARRAY[]::TEXT[]) AS all_ing_names,
            COALESCE(ria.all_ing_norms, ARRAY[]::TEXT[]) AS all_ing_norms
        FROM public.recipes r
        LEFT JOIN recipe_ing_agg ria ON ria.recipe_code = r.recipe_code
        WHERE
            (p_cuisines IS NULL OR cardinality(p_cuisines) = 0 OR r.cuisine = ANY(p_cuisines))
            AND (p_categories IS NULL OR cardinality(p_categories) = 0 OR r.dish_category = ANY(p_categories))
            AND (p_max_cook_time IS NULL OR r.cook_time_min <= p_max_cook_time)
            AND (p_difficulties IS NULL OR cardinality(p_difficulties) = 0 OR r.difficulty = ANY(p_difficulties))
            AND (p_servings IS NULL OR cardinality(p_servings) = 0 OR r.servings = ANY(p_servings))
            -- 포함 식재료: 모두 포함되어야 함 (동의어 확장 지원)
            AND (
                cardinality(v_include_list) = 0
                OR NOT EXISTS (
                    SELECT 1
                    FROM unnest(v_include_list) AS inc_term
                    WHERE NOT EXISTS (
                        SELECT 1
                        FROM unnest(COALESCE(ria.all_ing_norms, ARRAY[]::TEXT[])) AS ing_norm,
                             unnest(public.expand_ingredient_synonyms(inc_term)) AS syn
                        WHERE ing_norm LIKE '%' || syn || '%'
                    )
                )
            )
            -- 제외 식재료: 하나라도 포함되면 제외 (동의어 확장 지원)
            AND (
                cardinality(v_exclude_list) = 0
                OR NOT EXISTS (
                    SELECT 1
                    FROM unnest(v_exclude_list) AS exc_term,
                         unnest(COALESCE(ria.all_ing_norms, ARRAY[]::TEXT[])) AS ing_norm,
                         unnest(public.expand_ingredient_synonyms(exc_term)) AS syn
                    WHERE ing_norm LIKE '%' || syn || '%'
                )
            )
    ),
    scored AS (
        SELECT
            bf.recipe_code,
            bf.name,
            bf.summary,
            bf.cuisine,
            bf.dish_category,
            bf.cook_time_min,
            bf.servings,
            bf.difficulty,
            bf.image_file,
            bf.all_ing_names[1:4] AS main_ingredients,
            CASE
                WHEN cardinality(v_tokens) = 0 THEN 0
                ELSE (
                    SELECT COALESCE(SUM(
                        CASE
                            WHEN EXISTS (SELECT 1 FROM unnest(public.expand_ingredient_synonyms(tok)) s WHERE bf.name_norm = s) THEN 100
                            WHEN EXISTS (SELECT 1 FROM unnest(public.expand_ingredient_synonyms(tok)) s WHERE bf.name_norm LIKE '%' || s || '%') THEN 50
                            ELSE 0
                        END
                        +
                        CASE
                            WHEN EXISTS (
                                SELECT 1
                                FROM unnest(bf.all_ing_norms) ing_n,
                                     unnest(public.expand_ingredient_synonyms(tok)) s
                                WHERE ing_n LIKE '%' || s || '%'
                            ) THEN 30
                            ELSE 0
                        END
                        +
                        CASE
                            WHEN NOT EXISTS (SELECT 1 FROM unnest(public.expand_ingredient_synonyms(tok)) s WHERE bf.name_norm LIKE '%' || s || '%')
                             AND NOT EXISTS (
                                SELECT 1
                                FROM unnest(bf.all_ing_norms) ing_n,
                                     unnest(public.expand_ingredient_synonyms(tok)) s
                                WHERE ing_n LIKE '%' || s || '%'
                             )
                             AND EXISTS (SELECT 1 FROM unnest(public.expand_ingredient_synonyms(tok)) s WHERE bf.summary_norm LIKE '%' || s || '%')
                            THEN 10
                            ELSE 0
                        END
                    ), 0)::INTEGER
                    FROM unnest(v_tokens) AS tok
                )
            END AS relevance_score
        FROM base_filtered bf
        WHERE
            cardinality(v_tokens) = 0
            OR NOT EXISTS (
                SELECT 1
                FROM unnest(v_tokens) AS tok
                WHERE NOT (
                    EXISTS (SELECT 1 FROM unnest(public.expand_ingredient_synonyms(tok)) s WHERE bf.name_norm LIKE '%' || s || '%')
                    OR EXISTS (
                        SELECT 1
                        FROM unnest(bf.all_ing_norms) ing_n,
                             unnest(public.expand_ingredient_synonyms(tok)) s
                        WHERE ing_n LIKE '%' || s || '%'
                    )
                    OR EXISTS (SELECT 1 FROM unnest(public.expand_ingredient_synonyms(tok)) s WHERE bf.summary_norm LIKE '%' || s || '%')
                )
            )
    ),
    total_meta AS (
        SELECT COUNT(*)::BIGINT AS total_count
        FROM scored
    ),
    paged AS (
        SELECT
            sc.recipe_code,
            sc.name,
            sc.summary,
            sc.cuisine,
            sc.dish_category,
            sc.cook_time_min,
            sc.servings,
            sc.difficulty,
            sc.image_file,
            sc.main_ingredients,
            sc.relevance_score
        FROM scored sc
        ORDER BY sc.relevance_score DESC, sc.recipe_code ASC
        LIMIT v_safe_limit
        OFFSET v_safe_offset
    )
    SELECT jsonb_build_object(
        'total_count', tm.total_count,
        'limit', v_safe_limit,
        'offset', v_safe_offset,
        'has_more', (v_safe_offset + v_safe_limit) < tm.total_count,
        'items', COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'recipe_code', p.recipe_code,
                    'name', p.name,
                    'summary', p.summary,
                    'cuisine', p.cuisine,
                    'dish_category', p.dish_category,
                    'cook_time_min', p.cook_time_min,
                    'servings', p.servings,
                    'difficulty', p.difficulty,
                    'image_file', p.image_file,
                    'main_ingredients', p.main_ingredients,
                    'relevance_score', p.relevance_score
                )
                ORDER BY p.relevance_score DESC, p.recipe_code ASC
            )
            FROM paged p
        ), '[]'::jsonb)
    )
    INTO v_result
    FROM total_meta tm;

    RETURN v_result;
END;
$$;


-- ----------------------------------------------------------------------------
-- 4. 함수 실행 최소 권한 부여 (비로그인·로그인 모두 검색/메타 조회만 실행 가능)
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.expand_ingredient_synonyms(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_recipe_filter_metadata() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.search_recipes_paginated(
    TEXT, TEXT[], TEXT[], SMALLINT, TEXT[], SMALLINT[], TEXT[], TEXT[], INTEGER, INTEGER
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.expand_ingredient_synonyms(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_recipe_filter_metadata() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_recipes_paginated(
    TEXT, TEXT[], TEXT[], SMALLINT, TEXT[], SMALLINT[], TEXT[], TEXT[], INTEGER, INTEGER
) TO anon, authenticated;
