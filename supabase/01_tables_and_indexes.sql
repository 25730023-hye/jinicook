-- ============================================================================
-- 지니쿡(JiniCook) 3단계-2: Supabase(PostgreSQL) 테이블 및 인덱스 생성 SQL
-- 실행 순서: 1/3 (Supabase Dashboard → SQL Editor에서 가장 먼저 실행)
--
-- 설계 반영 사항:
--   - 공식 레시피 3테이블(recipes, recipe_ingredients, recipe_steps)과
--     사용자 서비스 3테이블(favorites, view_history, shopping_cart)을 분리한다.
--   - recipe_code는 최대 195453이므로 INTEGER를 사용하고 모든 외래키와 자료형을 일치시킨다.
--   - recipe_ingredients는 동일 레시피 내 중복 재료명(55건)을 보존하기 위해
--     (recipe_code, seq) 복합 기본키를 사용한다.
--   - amount는 날짜 형태 문자열(3건) 및 단위 문자열 보존을 위해 TEXT NULL을 사용한다.
--   - servings(NULL 11건), image_file(NULL 313건), tip(NULL 2,685건)은 NULL을 유지한다.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. 공식 원본 레시피 테이블 (3개)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.recipes (
    recipe_code   INTEGER PRIMARY KEY CHECK (recipe_code > 0),
    name          TEXT NOT NULL,
    summary       TEXT NULL,
    cuisine       TEXT NOT NULL,
    dish_category TEXT NOT NULL,
    cook_time_min SMALLINT NOT NULL CHECK (cook_time_min > 0),
    servings      SMALLINT NULL CHECK (servings IS NULL OR servings > 0),
    difficulty    TEXT NOT NULL,
    image_file    TEXT NULL,
    video_url     TEXT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.recipes IS '공식 레시피 기본 정보 (537건, 일반 사용자 읽기 전용)';
COMMENT ON COLUMN public.recipes.servings IS '인분 수 (원본 NULL 11건 보존)';
COMMENT ON COLUMN public.recipes.image_file IS '원본 이미지 파일명 (원본 NULL 313건 보존)';
COMMENT ON COLUMN public.recipes.video_url IS '추후 관련 요리 영상 확장용 (현재 NULL)';

CREATE INDEX IF NOT EXISTS idx_recipes_name ON public.recipes (name);
CREATE INDEX IF NOT EXISTS idx_recipes_cuisine ON public.recipes (cuisine);
CREATE INDEX IF NOT EXISTS idx_recipes_dish_category ON public.recipes (dish_category);
CREATE INDEX IF NOT EXISTS idx_recipes_difficulty ON public.recipes (difficulty);
CREATE INDEX IF NOT EXISTS idx_recipes_cook_time ON public.recipes (cook_time_min);
CREATE INDEX IF NOT EXISTS idx_recipes_servings ON public.recipes (servings);


CREATE TABLE IF NOT EXISTS public.recipe_ingredients (
    recipe_code     INTEGER NOT NULL
        REFERENCES public.recipes (recipe_code)
        ON DELETE RESTRICT
        ON UPDATE RESTRICT,
    seq             SMALLINT NOT NULL CHECK (seq > 0),
    name            TEXT NOT NULL,
    amount          TEXT NULL,
    ingredient_type TEXT NOT NULL,
    PRIMARY KEY (recipe_code, seq)
);

COMMENT ON TABLE public.recipe_ingredients IS '레시피별 식재료 연결 정보 (5,933건, 동일 레시피 내 중복 재료명 55건 보존)';
COMMENT ON COLUMN public.recipe_ingredients.amount IS '원본 수량 문자열 (NULL 8건 및 날짜 형태 문자열 3건 무손실 보존)';

CREATE INDEX IF NOT EXISTS idx_recipe_ingredients_name ON public.recipe_ingredients (name);
CREATE INDEX IF NOT EXISTS idx_recipe_ingredients_type ON public.recipe_ingredients (ingredient_type);


CREATE TABLE IF NOT EXISTS public.recipe_steps (
    recipe_code INTEGER NOT NULL
        REFERENCES public.recipes (recipe_code)
        ON DELETE RESTRICT
        ON UPDATE RESTRICT,
    step_no     SMALLINT NOT NULL CHECK (step_no > 0),
    description TEXT NOT NULL,
    tip         TEXT NULL,
    PRIMARY KEY (recipe_code, step_no)
);

COMMENT ON TABLE public.recipe_steps IS '레시피별 조리 단계 (2,870건)';
COMMENT ON COLUMN public.recipe_steps.tip IS '조리 팁 (원본 NULL 2,685건 보존, 값 존재 시에만 화면 표시)';


-- ----------------------------------------------------------------------------
-- 2. 사용자별 서비스 테이블 (3개 · Supabase Auth 정식 로그인 사용자 전용)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.favorites (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id     UUID NOT NULL DEFAULT auth.uid()
        REFERENCES auth.users (id)
        ON DELETE CASCADE,
    recipe_code INTEGER NOT NULL
        REFERENCES public.recipes (recipe_code)
        ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_favorites_user_recipe UNIQUE (user_id, recipe_code)
);

COMMENT ON TABLE public.favorites IS '로그인 사용자별 즐겨찾기 레시피';

CREATE INDEX IF NOT EXISTS idx_favorites_user_created
    ON public.favorites (user_id, created_at DESC);


CREATE TABLE IF NOT EXISTS public.view_history (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id     UUID NOT NULL DEFAULT auth.uid()
        REFERENCES auth.users (id)
        ON DELETE CASCADE,
    recipe_code INTEGER NOT NULL
        REFERENCES public.recipes (recipe_code)
        ON DELETE CASCADE,
    viewed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_view_history_user_recipe UNIQUE (user_id, recipe_code)
);

COMMENT ON TABLE public.view_history IS '로그인 사용자별 최근 본 레시피 (재조회 시 viewed_at UPSERT 갱신)';

CREATE INDEX IF NOT EXISTS idx_view_history_user_viewed
    ON public.view_history (user_id, viewed_at DESC);


CREATE TABLE IF NOT EXISTS public.shopping_cart (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id         UUID NOT NULL DEFAULT auth.uid()
        REFERENCES auth.users (id)
        ON DELETE CASCADE,
    recipe_code     INTEGER NULL
        REFERENCES public.recipes (recipe_code)
        ON DELETE SET NULL,
    ingredient_name TEXT NOT NULL CHECK (char_length(btrim(ingredient_name)) > 0),
    normalized_name TEXT NOT NULL CHECK (char_length(btrim(normalized_name)) > 0),
    amount          TEXT NULL,
    ingredient_type TEXT NULL,
    is_checked      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_shopping_cart_user_norm UNIQUE (user_id, normalized_name)
);

COMMENT ON TABLE public.shopping_cart IS '로그인 사용자별 장바구니 (나의 장보기 목록)';
COMMENT ON COLUMN public.shopping_cart.normalized_name IS '동일 식재료 중복 추가 방지용 정규화 키';

CREATE INDEX IF NOT EXISTS idx_shopping_cart_user_updated
    ON public.shopping_cart (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_shopping_cart_user_recipe
    ON public.shopping_cart (user_id, recipe_code);


-- shopping_cart.updated_at 자동 갱신 트리거
CREATE OR REPLACE FUNCTION public.set_shopping_cart_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_shopping_cart_updated_at ON public.shopping_cart;
CREATE TRIGGER trg_shopping_cart_updated_at
    BEFORE UPDATE ON public.shopping_cart
    FOR EACH ROW
    EXECUTE FUNCTION public.set_shopping_cart_updated_at();
