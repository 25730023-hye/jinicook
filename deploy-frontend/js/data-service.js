/**
 * 지니쿡(JiniCook) 공식 JSON 데이터 로딩 및 검색·필터링 서비스
 *
 * 역할:
 * - frontend/data/ 아래의 공식 원본 JSON 3종을 읽기 전용으로 불러옵니다.
 *   1) recipe.json (레시피 기본 정보)
 *   2) recipe_ingredient.json (레시피별 식재료, seq 순 정렬)
 *   3) recipe_step.json (레시피별 조리 순서, step_no 순 정렬)
 * - recipe_code를 기준으로 세 데이터를 연결하며, 원본 값을 임의로 수정하지 않습니다.
 * - 검색 정확도를 높이기 위한 동의어 사전은 원본과 분리된 별도 로직으로만 활용합니다.
 */

(function attachDataService(global) {
  "use strict";

  const DEFAULT_RECIPE_IMAGE = "assets/images/default-recipe.svg";
  const DEFAULT_SEARCH_LIMIT = 18;
  const MAX_SEARCH_LIMIT = 100;
  const SMALLINT_MIN = -32768;
  const SMALLINT_MAX = 32767;
  // 실제 요리 사진 폴더(frontend/assets/images/recipes/)가 아직 없으므로 기본 이미지를 바로 사용해 404 오류를 방지합니다.
  // 추후 실제 레시피 이미지 파일들을 넣으면 true로 변경해 바로 표시할 수 있습니다.
  const HAS_RECIPE_IMAGE_FOLDER = false;

  // 대표 추천 레시피 고정 큐레이션 (실제 recipe.json에 존재하는 recipe_code)
  // 56: 김치찌개, 114: 두부김치, 37: 바질토마토두부샐러드, 98: 닭강정
  const POPULAR_CURATION_CODES = [56, 114, 37, 98];

  // 원본 JSON을 수정하지 않고 검색 매칭만 보완하는 별도 동의어 그룹
  const SYNONYM_GROUPS = [
    ["달걀", "계란"],
    ["돼지고기", "돼기고기", "돈육"],
    ["쇠고기", "소고기", "우육"],
    ["닭고기", "닭", "계육"],
    ["대파", "파", "실파", "쪽파"],
    ["다진마늘", "마늘"],
    ["다진생강", "다진생각", "생강"],
    ["소금", "소급", "꽃소금", "천일염"],
    ["설탕", "백설탕", "황설탕"],
    ["간장", "진간장", "국간장", "양조간장"],
    ["고춧가루", "고추가루"],
    ["식용유", "포도씨유", "카놀라유"],
    ["참기름", "들기름"],
    ["애호박", "호박"],
    ["양파", "적양파", "다진양파"],
    ["청양고추", "풋고추", "고추"],
    ["감자", "알감자"],
    ["두부", "순두부", "연두부"],
    ["버섯", "표고버섯", "느타리버섯", "새송이버섯", "팽이버섯", "양송이버섯"],
    ["김치", "배추김치", "묵은지"],
    ["어묵", "오뎅"],
    ["밥", "찬밥", "공기밥", "흰밥"],
  ];

  // 빠른 조회를 위한 동의어 맵 생성
  const synonymLookup = new Map();
  SYNONYM_GROUPS.forEach((group) => {
    const normalized = group.map((t) => normalizeText(t));
    normalized.forEach((term) => {
      if (!synonymLookup.has(term)) {
        synonymLookup.set(term, new Set());
      }
      normalized.forEach((other) => synonymLookup.get(term).add(other));
    });
  });

  function normalizeText(value) {
    return String(value || "")
      .replace(/\s+/g, "")
      .toLowerCase();
  }

  function expandSynonyms(term) {
    const key = normalizeText(term);
    if (!key) return [];
    const set = new Set([key]);
    if (synonymLookup.has(key)) {
      synonymLookup.get(key).forEach((v) => set.add(v));
    }
    return Array.from(set);
  }

  function splitTokens(text) {
    return String(text || "")
      .trim()
      .split(/[\s,;/]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  /**
   * 식재료 이름과 구분(주재료/부재료/양념)에 어울리는 귀여운 아이콘을 반환합니다.
   * (화면 표시용 보조 아이콘이며 원본 데이터에는 영향을 주지 않습니다.)
   */
  function getIngredientIcon(name, ingredientType) {
    const n = String(name || "");
    if (/김치|배추|상추|양배추|시금치|브로콜리/.test(n)) return "🥬";
    if (/돼지|돼기|쇠고기|소고기|고기|삼겹|베이컨|햄/.test(n)) return "🥩";
    if (/닭|치킨/.test(n)) return "🍗";
    if (/계란|달걀/.test(n)) return "🥚";
    if (/두부/.test(n)) return "🧈";
    if (/토마토|방울토마토/.test(n)) return "🍅";
    if (/양파|파|대파|쪽파|실파/.test(n)) return "🧅";
    if (/마늘/.test(n)) return "🧄";
    if (/당근/.test(n)) return "🥕";
    if (/감자|고구마/.test(n)) return "🥔";
    if (/버섯|표고|느타리|팽이/.test(n)) return "🍄";
    if (/오이|호박|애호박/.test(n)) return "🥒";
    if (/고추|고춧가루|고추장/.test(n)) return "🌶️";
    if (/새우|오징어|낙지|조개|바지락|멸치|어묵|생선|연어|고등어|꽁치|참치/.test(n)) return "🦐";
    if (/면|국수|파스타|스파게티|우동|당면|라면/.test(n)) return "🍜";
    if (/밥|쌀|떡/.test(n)) return "🍚";
    if (/소금|설탕|후추|깨/.test(n)) return "🧂";
    if (/기름|식초|간장|소스|물엿|꿀|술|청주|맛술/.test(n)) return "🫙";
    if (ingredientType === "양념") return "🥣";
    return "🥕";
  }

  const store = {
    loaded: false,
    recipes: [],
    recipeMap: new Map(),
    ingredientsByCode: new Map(),
    stepsByCode: new Map(),
    filterMeta: null,
    filterMetaLoaded: false,
  };

  function getSupabaseClient() {
    const client = global.jiniCookSupabase;
    if (!client || typeof client.rpc !== "function") {
      throw new Error(
        "Supabase 클라이언트가 초기화되지 않았습니다. supabase-config.js 설정과 네트워크 연결을 확인해 주세요."
      );
    }
    return client;
  }

  function formatSupabaseError(error, fallbackMessage) {
    if (!error) {
      return new Error(fallbackMessage);
    }
    const baseMsg = error.message || fallbackMessage;
    const codeSuffix = error.code ? ` (코드: ${error.code})` : "";
    const wrapped = new Error(`${baseMsg}${codeSuffix}`);
    wrapped.code = error.code || null;
    wrapped.details = error.details || null;
    return wrapped;
  }

  function normalizeStringArray(values) {
    if (!Array.isArray(values)) return [];
    const seen = new Set();
    const out = [];
    values.forEach((v) => {
      if (v === null || v === undefined) return;
      const trimmed = String(v).trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      out.push(trimmed);
    });
    return out;
  }

  function toSmallInt(value) {
    if (value === null || value === undefined || value === "") return null;
    const num = Number(value);
    if (!Number.isFinite(num)) return null;
    const intVal = Math.trunc(num);
    if (intVal < SMALLINT_MIN || intVal > SMALLINT_MAX) return null;
    return intVal;
  }

  function toSmallIntArray(values) {
    if (!Array.isArray(values)) return [];
    const seen = new Set();
    const out = [];
    values.forEach((v) => {
      const intVal = toSmallInt(v);
      if (intVal === null || seen.has(intVal)) return;
      seen.add(intVal);
      out.push(intVal);
    });
    return out;
  }

  function normalizeFilterMetadataFromRpc(raw) {
    if (!raw || typeof raw !== "object") {
      throw new Error("Supabase 필터 메타데이터 응답 형식이 올바르지 않습니다.");
    }

    const mapStringBuckets = (arr) =>
      Array.isArray(arr)
        ? arr
            .filter((item) => item && item.value !== null && item.value !== undefined)
            .map((item) => ({
              value: String(item.value),
              count: Number(item.count) || 0,
            }))
        : [];

    const servings = Array.isArray(raw.servings)
      ? raw.servings
          .map((item) => ({
            value: toSmallInt(item && item.value),
            count: Number(item && item.count) || 0,
          }))
          .filter((item) => item.value !== null)
      : [];

    const minTime = Number(raw.cook_time_min);
    const maxTime = Number(raw.cook_time_max);
    const totalRecipes = Number(raw.total_recipes);

    return {
      cuisines: mapStringBuckets(raw.cuisines),
      categories: mapStringBuckets(raw.categories),
      difficulties: mapStringBuckets(raw.difficulties),
      servings,
      cookTimeMin: Number.isFinite(minTime) ? minTime : 5,
      cookTimeMax: Number.isFinite(maxTime) && maxTime > 0 ? maxTime : 180,
      totalRecipes: Number.isFinite(totalRecipes) ? totalRecipes : 0,
    };
  }

  function mapRpcItemToCardEntry(item) {
    const recipe = {
      recipe_code: Number(item.recipe_code),
      name: item.name || "",
      summary: item.summary ?? null,
      cuisine: item.cuisine ?? null,
      dish_category: item.dish_category ?? null,
      cook_time_min:
        item.cook_time_min !== null && item.cook_time_min !== undefined
          ? Number(item.cook_time_min)
          : null,
      servings:
        item.servings !== null && item.servings !== undefined
          ? Number(item.servings)
          : null,
      difficulty: item.difficulty ?? null,
      image_file: item.image_file ?? null,
    };

    const mainIngredients = Array.isArray(item.main_ingredients) ? item.main_ingredients : [];
    const ingredients = mainIngredients.map((name, idx) => ({
      seq: idx + 1,
      name: String(name),
    }));

    return {
      recipe,
      ingredients,
      relevanceScore: typeof item.relevance_score === "number" ? item.relevance_score : 0,
    };
  }

  /**
   * Supabase get_recipe_filter_metadata RPC를 호출해 메인 상세 검색 필터 메타데이터를 조회합니다.
   */
  async function loadFilterMetadata(forceRefresh = false) {
    if (store.filterMetaLoaded && store.filterMeta && !forceRefresh) {
      return store.filterMeta;
    }

    const client = getSupabaseClient();
    const { data, error } = await client.rpc("get_recipe_filter_metadata");
    if (error) {
      throw formatSupabaseError(error, "Supabase 필터 메타데이터 조회에 실패했습니다.");
    }

    const normalized = normalizeFilterMetadataFromRpc(data);
    store.filterMeta = normalized;
    store.filterMetaLoaded = true;
    return normalized;
  }

  async function fetchJsonArray(path) {
    const res = await fetch(path, { cache: "no-cache" });
    if (!res.ok) {
      throw new Error(`데이터 파일을 불러오지 못했습니다 (${path}, HTTP ${res.status})`);
    }
    const data = await res.json();
    if (!Array.isArray(data)) {
      throw new Error(`데이터 파일 형식이 올바른 배열이 아닙니다 (${path})`);
    }
    return data;
  }

  /**
   * 3개의 공식 JSON 데이터를 불러와 recipe_code 기준으로 연결합니다.
   * - HTML 파일을 직접 열었을 때(file://)는 recipe-bundle.js의 원본 데이터를 바로 사용해
   *   별도 로컬 서버 없이도 537개 공식 레시피가 정상 동작합니다.
   * - HTTP 서버 환경에서는 data/*.json 파일을 직접 불러오며, 실패 시 번들로 안전 대체합니다.
   */
  async function loadAllData() {
    if (store.loaded && store.filterMetaLoaded && store.filterMeta) {
      return {
        totalRecipes: store.filterMeta.totalRecipes,
        filterMeta: store.filterMeta,
      };
    }

    if (!store.loaded) {
      let rawRecipes;
      let rawIngredients;
      let rawSteps;

      const bundled = global.JINICOOK_RAW_DATA;
      const hasValidBundle =
        bundled &&
        Array.isArray(bundled.recipes) &&
        Array.isArray(bundled.ingredients) &&
        Array.isArray(bundled.steps);

      if (global.location && global.location.protocol === "file:" && hasValidBundle) {
        rawRecipes = bundled.recipes;
        rawIngredients = bundled.ingredients;
        rawSteps = bundled.steps;
      } else {
        try {
          [rawRecipes, rawIngredients, rawSteps] = await Promise.all([
            fetchJsonArray("data/recipe.json"),
            fetchJsonArray("data/recipe_ingredient.json"),
            fetchJsonArray("data/recipe_step.json"),
          ]);
        } catch (err) {
          if (hasValidBundle) {
            rawRecipes = bundled.recipes;
            rawIngredients = bundled.ingredients;
            rawSteps = bundled.steps;
          } else {
            throw err;
          }
        }
      }

      const ingMap = new Map();
      rawIngredients.forEach((item) => {
        const code = Number(item.recipe_code);
        if (!ingMap.has(code)) ingMap.set(code, []);
        ingMap.get(code).push(item);
      });
      // 각 레시피 재료는 seq 오름차순 정렬
      ingMap.forEach((list) => list.sort((a, b) => a.seq - b.seq));

      const stepMap = new Map();
      rawSteps.forEach((step) => {
        const code = Number(step.recipe_code);
        if (!stepMap.has(code)) stepMap.set(code, []);
        stepMap.get(code).push(step);
      });
      // 각 레시피 조리 단계는 step_no 오름차순 정렬
      stepMap.forEach((list) => list.sort((a, b) => a.step_no - b.step_no));

      const recipeMap = new Map();
      const catalog = [];

      rawRecipes.forEach((r) => {
        const code = Number(r.recipe_code);
        if (recipeMap.has(code)) return; // recipe_code 중복 방지

        const ingredients = ingMap.get(code) || [];
        const steps = stepMap.get(code) || [];

        const entry = {
          recipe: r,
          ingredients,
          steps,
          // 검색 전용 정규화 필드 (원본 r 객체와 분리)
          nameNorm: normalizeText(r.name),
          summaryNorm: normalizeText(r.summary),
          metaNorm: normalizeText(`${r.cuisine || ""}${r.dish_category || ""}`),
          ingNorms: ingredients.map((i) => normalizeText(i.name)),
        };
        recipeMap.set(code, entry);
        catalog.push(entry);
      });

      store.recipes = catalog;
      store.recipeMap = recipeMap;
      store.ingredientsByCode = ingMap;
      store.stepsByCode = stepMap;
      store.loaded = true;
    }

    // 상세 검색 필터 메타데이터는 Supabase RPC(get_recipe_filter_metadata)에서 조회합니다.
    // 연결 실패 시 로컬 JSON으로 조용히 대체하지 않고 오류를 상위로 전달합니다.
    const filterMeta = await loadFilterMetadata();

    return {
      totalRecipes: filterMeta.totalRecipes,
      filterMeta,
    };
  }

  function buildFilterMetadata(catalog) {
    const cuisineCount = new Map();
    const categoryCount = new Map();
    const diffCount = new Map();
    const servingsCount = new Map();
    let minTime = Infinity;
    let maxTime = 0;

    catalog.forEach(({ recipe }) => {
      if (recipe.cuisine) {
        cuisineCount.set(recipe.cuisine, (cuisineCount.get(recipe.cuisine) || 0) + 1);
      }
      if (recipe.dish_category) {
        categoryCount.set(recipe.dish_category, (categoryCount.get(recipe.dish_category) || 0) + 1);
      }
      if (recipe.difficulty) {
        diffCount.set(recipe.difficulty, (diffCount.get(recipe.difficulty) || 0) + 1);
      }
      if (recipe.servings !== null && recipe.servings !== undefined) {
        servingsCount.set(recipe.servings, (servingsCount.get(recipe.servings) || 0) + 1);
      }
      if (typeof recipe.cook_time_min === "number") {
        if (recipe.cook_time_min < minTime) minTime = recipe.cook_time_min;
        if (recipe.cook_time_min > maxTime) maxTime = recipe.cook_time_min;
      }
    });

    const diffOrder = { 초보환영: 0, 보통: 1, 어려움: 2 };

    return {
      cuisines: Array.from(cuisineCount.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([value, count]) => ({ value, count })),
      categories: Array.from(categoryCount.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([value, count]) => ({ value, count })),
      difficulties: Array.from(diffCount.entries())
        .sort((a, b) => (diffOrder[a[0]] ?? 99) - (diffOrder[b[0]] ?? 99))
        .map(([value, count]) => ({ value, count })),
      servings: Array.from(servingsCount.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([value, count]) => ({ value, count })),
      cookTimeMin: Number.isFinite(minTime) ? minTime : 5,
      cookTimeMax: maxTime > 0 ? maxTime : 180,
      totalRecipes: catalog.length,
    };
  }

  function matchesAnyIngredient(ingNorms, term) {
    const variants = expandSynonyms(term);
    if (variants.length === 0) return false;
    return ingNorms.some((ingNorm) => variants.some((v) => ingNorm.includes(v)));
  }

  /**
   * Supabase search_recipes_paginated RPC를 비동기 호출해 검색어·7종 필터·페이지네이션 결과를 조회합니다.
   * - 동의어 확장, 관련도 점수 계산, 필터링은 PostgreSQL RPC에서 처리됩니다.
   * - 반환 형식: { total_count, limit, offset, has_more, items }
   */
  async function searchRecipes(params = {}) {
    const client = getSupabaseClient();

    const query = typeof params.query === "string" ? params.query.trim() : "";
    const cuisines = normalizeStringArray(params.cuisines);
    const categories = normalizeStringArray(params.categories);
    const difficulties = normalizeStringArray(params.difficulties);
    const servings = toSmallIntArray(params.servings);
    const includeIngredients = normalizeStringArray(
      params.include !== undefined ? params.include : params.includeIngredients
    );
    const excludeIngredients = normalizeStringArray(
      params.exclude !== undefined ? params.exclude : params.excludeIngredients
    );

    const cookTimeMaxLimit = store.filterMeta ? store.filterMeta.cookTimeMax : 180;
    const parsedMaxCookTime = toSmallInt(params.maxCookTime);
    const maxCookTime =
      parsedMaxCookTime !== null && parsedMaxCookTime > 0 && parsedMaxCookTime < cookTimeMaxLimit
        ? parsedMaxCookTime
        : null;

    const parsedLimit = Number.isFinite(Number(params.limit))
      ? Math.trunc(Number(params.limit))
      : DEFAULT_SEARCH_LIMIT;
    const safeLimit = Math.min(Math.max(parsedLimit, 1), MAX_SEARCH_LIMIT);

    const parsedOffset = Number.isFinite(Number(params.offset))
      ? Math.trunc(Number(params.offset))
      : 0;
    const safeOffset = Math.max(parsedOffset, 0);

    const rpcParams = {
      p_query: query,
      p_cuisines: cuisines.length > 0 ? cuisines : null,
      p_categories: categories.length > 0 ? categories : null,
      p_max_cook_time: maxCookTime,
      p_difficulties: difficulties.length > 0 ? difficulties : null,
      p_servings: servings.length > 0 ? servings : null,
      p_include_ingredients: includeIngredients.length > 0 ? includeIngredients : null,
      p_exclude_ingredients: excludeIngredients.length > 0 ? excludeIngredients : null,
      p_limit: safeLimit,
      p_offset: safeOffset,
    };

    const { data, error } = await client.rpc("search_recipes_paginated", rpcParams);
    if (error) {
      throw formatSupabaseError(error, "Supabase 레시피 검색 요청에 실패했습니다.");
    }
    if (!data || typeof data !== "object" || !Array.isArray(data.items)) {
      throw new Error("Supabase 검색 응답 형식이 올바르지 않습니다.");
    }

    const totalCount = Number.isFinite(Number(data.total_count)) ? Number(data.total_count) : 0;
    const limit = Number.isFinite(Number(data.limit)) ? Number(data.limit) : safeLimit;
    const offset = Number.isFinite(Number(data.offset)) ? Number(data.offset) : safeOffset;
    const hasMore = Boolean(data.has_more);
    const items = data.items.map(mapRpcItemToCardEntry);

    return {
      total_count: totalCount,
      limit,
      offset,
      has_more: hasMore,
      items,
    };
  }

  /**
   * 기존 브라우저 메모리 기반 검색 로직 (보존용이며 Supabase 오류 시 자동 대체하지 않습니다.)
   */
  function searchRecipesLocal(params) {
    const tokens = splitTokens(params.query);
    const cuisines = params.cuisines || [];
    const categories = params.categories || [];
    const maxCookTime = params.maxCookTime;
    const cookTimeMaxLimit = store.filterMeta ? store.filterMeta.cookTimeMax : 180;
    const difficulties = params.difficulties || [];
    const servings = params.servings || [];
    const includeTerms = (params.include || []).filter((t) => t && t.trim());
    const excludeTerms = (params.exclude || []).filter((t) => t && t.trim());

    const scored = [];

    store.recipes.forEach((entry) => {
      const r = entry.recipe;

      if (cuisines.length && !cuisines.includes(r.cuisine)) return;
      if (categories.length && !categories.includes(r.dish_category)) return;
      if (
        typeof maxCookTime === "number" &&
        maxCookTime < cookTimeMaxLimit &&
        (r.cook_time_min === null || r.cook_time_min === undefined || r.cook_time_min > maxCookTime)
      ) {
        return;
      }
      if (difficulties.length && !difficulties.includes(r.difficulty)) return;
      if (servings.length && !servings.includes(r.servings)) return;

      // 포함 식재료 (모두 포함되어야 함)
      if (includeTerms.length && !includeTerms.every((t) => matchesAnyIngredient(entry.ingNorms, t))) {
        return;
      }
      // 제외 식재료 (하나라도 포함되면 제외)
      if (excludeTerms.length && excludeTerms.some((t) => matchesAnyIngredient(entry.ingNorms, t))) {
        return;
      }

      let score = 0;
      if (tokens.length > 0) {
        for (let i = 0; i < tokens.length; i += 1) {
          const variants = expandSynonyms(tokens[i]);
          let hit = false;

          if (variants.some((v) => entry.nameNorm === v)) {
            score += 100;
            hit = true;
          } else if (variants.some((v) => entry.nameNorm.includes(v))) {
            score += 50;
            hit = true;
          }

          if (entry.ingNorms.some((ingNorm) => variants.some((v) => ingNorm.includes(v)))) {
            score += 30;
            hit = true;
          }

          if (!hit && variants.some((v) => entry.summaryNorm.includes(v))) {
            score += 10;
            hit = true;
          }

          if (!hit) return;
        }
      }

      scored.push({ score, code: r.recipe_code, entry });
    });

    scored.sort((a, b) => b.score - a.score || a.code - b.code);
    return scored.map((item) => item.entry);
  }

  function getRecipeEntry(recipeCode) {
    return store.recipeMap.get(Number(recipeCode)) || null;
  }

  /**
   * Supabase recipes / recipe_ingredients / recipe_steps 테이블에서
   * recipe_code 기준으로 단일 레시피 상세 정보를 비동기 조회합니다.
   * - 존재하지 않는 recipe_code는 null을 반환합니다.
   * - 연결 오류나 DB 조회 오류는 숨기지 않고 상위로 예외를 전달합니다.
   */
  async function getRecipeDetail(recipeCode) {
    const code = Number(recipeCode);
    if (!Number.isInteger(code) || code <= 0) {
      return null;
    }

    const client = getSupabaseClient();

    const [recipeRes, ingredientsRes, stepsRes] = await Promise.all([
      client
        .from("recipes")
        .select(
          "recipe_code, name, summary, cuisine, dish_category, cook_time_min, servings, difficulty, image_file, video_url"
        )
        .eq("recipe_code", code)
        .maybeSingle(),
      client
        .from("recipe_ingredients")
        .select("recipe_code, seq, name, amount, ingredient_type")
        .eq("recipe_code", code)
        .order("seq", { ascending: true }),
      client
        .from("recipe_steps")
        .select("recipe_code, step_no, description, tip")
        .eq("recipe_code", code)
        .order("step_no", { ascending: true }),
    ]);

    if (recipeRes.error) {
      throw formatSupabaseError(recipeRes.error, "레시피 기본 정보를 불러오지 못했습니다.");
    }
    if (ingredientsRes.error) {
      throw formatSupabaseError(ingredientsRes.error, "레시피 식재료 목록을 불러오지 못했습니다.");
    }
    if (stepsRes.error) {
      throw formatSupabaseError(stepsRes.error, "레시피 조리 순서를 불러오지 못했습니다.");
    }

    if (!recipeRes.data) {
      return null;
    }

    const rawRecipe = recipeRes.data;
    const recipe = {
      recipe_code: Number(rawRecipe.recipe_code),
      name: rawRecipe.name || "",
      summary: rawRecipe.summary ?? null,
      cuisine: rawRecipe.cuisine ?? null,
      dish_category: rawRecipe.dish_category ?? null,
      cook_time_min:
        rawRecipe.cook_time_min !== null && rawRecipe.cook_time_min !== undefined
          ? Number(rawRecipe.cook_time_min)
          : null,
      servings:
        rawRecipe.servings !== null && rawRecipe.servings !== undefined
          ? Number(rawRecipe.servings)
          : null,
      difficulty: rawRecipe.difficulty ?? null,
      image_file: rawRecipe.image_file ?? null,
      video_url: rawRecipe.video_url ?? null,
    };

    const ingredients = (Array.isArray(ingredientsRes.data) ? ingredientsRes.data : []).map(
      (item) => ({
        recipe_code: Number(item.recipe_code),
        seq: Number(item.seq),
        name: item.name || "",
        amount: item.amount ?? null,
        ingredient_type: item.ingredient_type ?? null,
      })
    );

    const steps = (Array.isArray(stepsRes.data) ? stepsRes.data : []).map((step) => ({
      recipe_code: Number(step.recipe_code),
      step_no: Number(step.step_no),
      description: step.description || "",
      tip: step.tip ?? null,
    }));

    const entry = {
      recipe,
      ingredients,
      steps,
    };

    // 조회 성공 후 기존 최근 본 레시피/장바구니 레시피명 조회와 일관성을 유지합니다.
    store.recipeMap.set(code, entry);
    return entry;
  }

  function getCuratedPopularEntries() {
    const curated = POPULAR_CURATION_CODES.map((code) => store.recipeMap.get(code)).filter(Boolean);
    return curated.length > 0 ? curated : store.recipes.slice(0, 4);
  }

  function getRecipeImageUrl(recipe) {
    if (!HAS_RECIPE_IMAGE_FOLDER || !recipe || !recipe.image_file) {
      return DEFAULT_RECIPE_IMAGE;
    }
    return `assets/images/recipes/${encodeURIComponent(recipe.image_file)}`;
  }

  global.JiniCookData = {
    DEFAULT_RECIPE_IMAGE,
    loadAllData,
    loadFilterMetadata,
    searchRecipes,
    searchRecipesLocal,
    getRecipeEntry,
    getRecipeDetail,
    getCuratedPopularEntries,
    getRecipeImageUrl,
    getIngredientIcon,
    getFilterMeta: () => store.filterMeta,
    isLoaded: () => store.loaded,
    isFilterMetaLoaded: () => store.filterMetaLoaded,
  };
})(window);
