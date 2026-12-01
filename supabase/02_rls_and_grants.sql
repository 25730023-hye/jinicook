-- ============================================================================
-- 지니쿡(JiniCook) 3단계-2: 최소 권한 GRANT 및 Row Level Security(RLS) 정책 SQL
-- 실행 순서: 2/3 (01_tables_and_indexes.sql 실행 직후 실행)
--
-- 핵심 보안 정책:
--   1) public 스키마의 모든 6개 테이블에 RLS를 강제 활성화한다.
--   2) 공식 레시피 3테이블(recipes, recipe_ingredients, recipe_steps):
--      - 비로그인(anon) 및 로그인(authenticated) 사용자 모두 읽기(SELECT)만 허용
--      - INSERT / UPDATE / DELETE 권한 및 정책 미부여 (일반 사용자 변조 원천 차단)
--   3) 사용자 서비스 3테이블(favorites, view_history, shopping_cart):
--      - 비로그인(anon) 사용자는 일절 접근 불가 (권한 회수 + 정책 미부여)
--      - 정식 로그인 사용자(authenticated, 비익명 계정)만 본인 데이터(auth.uid() = user_id)에
--        대해 조회·추가·수정·삭제 가능
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. 전 테이블 RLS 활성화
-- ----------------------------------------------------------------------------
ALTER TABLE public.recipes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recipe_ingredients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recipe_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.favorites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.view_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shopping_cart ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- 2. 기본 권한 전부 회수 후 최소 권한만 명시적으로 부여
-- ----------------------------------------------------------------------------
REVOKE ALL ON TABLE
    public.recipes,
    public.recipe_ingredients,
    public.recipe_steps,
    public.favorites,
    public.view_history,
    public.shopping_cart
FROM PUBLIC, anon, authenticated;

-- 비로그인(anon): 공식 레시피 3테이블 읽기 전용만 허용 (사용자 기능 접근 차단)
GRANT SELECT ON TABLE
    public.recipes,
    public.recipe_ingredients,
    public.recipe_steps
TO anon;

-- 로그인(authenticated): 공식 레시피 읽기 + 사용자 3테이블 본인 CRUD 허용
GRANT SELECT ON TABLE
    public.recipes,
    public.recipe_ingredients,
    public.recipe_steps
TO authenticated;

GRANT SELECT, INSERT, DELETE ON TABLE
    public.favorites
TO authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
    public.view_history,
    public.shopping_cart
TO authenticated;

-- IDENTITY 시퀀스 사용 권한 (로그인 사용자만 허용)
GRANT USAGE, SELECT ON SEQUENCE
    public.favorites_id_seq,
    public.view_history_id_seq,
    public.shopping_cart_id_seq
TO authenticated;


-- ----------------------------------------------------------------------------
-- 3. 공식 레시피 3테이블 RLS 정책 (읽기 전용 공개)
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "recipes_public_select" ON public.recipes;
CREATE POLICY "recipes_public_select"
    ON public.recipes
    FOR SELECT
    TO anon, authenticated
    USING (TRUE);

DROP POLICY IF EXISTS "recipe_ingredients_public_select" ON public.recipe_ingredients;
CREATE POLICY "recipe_ingredients_public_select"
    ON public.recipe_ingredients
    FOR SELECT
    TO anon, authenticated
    USING (TRUE);

DROP POLICY IF EXISTS "recipe_steps_public_select" ON public.recipe_steps;
CREATE POLICY "recipe_steps_public_select"
    ON public.recipe_steps
    FOR SELECT
    TO anon, authenticated
    USING (TRUE);


-- ----------------------------------------------------------------------------
-- 4. 사용자별 서비스 3테이블 RLS 정책
--    - 비로그인(anon) 차단 + 익명 로그인(is_anonymous = true) 차단
--    - 정식 로그인 사용자 본인(auth.uid() = user_id)만 접근 허용
-- ----------------------------------------------------------------------------

-- [favorites]
DROP POLICY IF EXISTS "favorites_owner_select" ON public.favorites;
CREATE POLICY "favorites_owner_select"
    ON public.favorites
    FOR SELECT
    TO authenticated
    USING (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );

DROP POLICY IF EXISTS "favorites_owner_insert" ON public.favorites;
CREATE POLICY "favorites_owner_insert"
    ON public.favorites
    FOR INSERT
    TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );

DROP POLICY IF EXISTS "favorites_owner_delete" ON public.favorites;
CREATE POLICY "favorites_owner_delete"
    ON public.favorites
    FOR DELETE
    TO authenticated
    USING (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );


-- [view_history]
DROP POLICY IF EXISTS "view_history_owner_select" ON public.view_history;
CREATE POLICY "view_history_owner_select"
    ON public.view_history
    FOR SELECT
    TO authenticated
    USING (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );

DROP POLICY IF EXISTS "view_history_owner_insert" ON public.view_history;
CREATE POLICY "view_history_owner_insert"
    ON public.view_history
    FOR INSERT
    TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );

DROP POLICY IF EXISTS "view_history_owner_update" ON public.view_history;
CREATE POLICY "view_history_owner_update"
    ON public.view_history
    FOR UPDATE
    TO authenticated
    USING (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    )
    WITH CHECK (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );

DROP POLICY IF EXISTS "view_history_owner_delete" ON public.view_history;
CREATE POLICY "view_history_owner_delete"
    ON public.view_history
    FOR DELETE
    TO authenticated
    USING (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );


-- [shopping_cart]
DROP POLICY IF EXISTS "shopping_cart_owner_select" ON public.shopping_cart;
CREATE POLICY "shopping_cart_owner_select"
    ON public.shopping_cart
    FOR SELECT
    TO authenticated
    USING (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );

DROP POLICY IF EXISTS "shopping_cart_owner_insert" ON public.shopping_cart;
CREATE POLICY "shopping_cart_owner_insert"
    ON public.shopping_cart
    FOR INSERT
    TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );

DROP POLICY IF EXISTS "shopping_cart_owner_update" ON public.shopping_cart;
CREATE POLICY "shopping_cart_owner_update"
    ON public.shopping_cart
    FOR UPDATE
    TO authenticated
    USING (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    )
    WITH CHECK (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );

DROP POLICY IF EXISTS "shopping_cart_owner_delete" ON public.shopping_cart;
CREATE POLICY "shopping_cart_owner_delete"
    ON public.shopping_cart
    FOR DELETE
    TO authenticated
    USING (
        auth.uid() = user_id
        AND COALESCE((auth.jwt() ->> 'is_anonymous')::BOOLEAN, FALSE) = FALSE
    );
