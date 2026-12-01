/**
 * 지니쿡(JiniCook) 프런트엔드 화면 제어 및 인터랙션 컨트롤러
 *
 * 역할:
 * - JiniCookData (공식 JSON 3종 537개 레시피)와 JiniCookStorage (임시 저장소)를
 *   4개 화면(메인 · 검색 결과 · 레시피 상세 · 장바구니)에 연결합니다.
 * - XSS 방지를 위해 모든 동적 화면 요소는 createElement + textContent로만 생성합니다.
 * - 미연동 기능(DB 영구 저장, 로그인, AI 이미지 인식, 외부 앱 API)은
 *   완료된 것처럼 표현하지 않고 안내 문구로 명확히 구분합니다.
 */

(function initJiniCookApp() {
  "use strict";

  const dataService = window.JiniCookData;
  const storage = window.JiniCookStorage;

  const PAGE_SIZE = 18;
  const CATEGORY_PREVIEW_COUNT = 10;
  const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
  const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB

  // 배달의민족(우아한형제들) 공식 확인 HTTPS 주소 화이트리스트
  // - 비공식 URL Scheme, 커스텀 프로토콜, Android Intent는 사용하지 않습니다.
  const BAEMIN_OFFICIAL_URLS = Object.freeze({
    web: "https://www.baemin.com/",
    androidStore: "https://play.google.com/store/apps/details?id=com.sampleapp",
    iosStore: "https://apps.apple.com/kr/app/id378084485",
  });

  const state = {
    currentScreen: "home",
    previousScreen: "home",
    filtersExpanded: window.innerWidth >= 768,
    showAllCategories: false,
    query: "",
    filters: {
      cuisines: [],
      categories: [],
      maxCookTime: 180,
      difficulties: [],
      servings: [],
      include: [],
      exclude: [],
    },
    lastResults: [],
    visibleResultCount: PAGE_SIZE,
    searchTotalCount: 0,
    searchHasMore: false,
    searchOffset: 0,
    hasSearched: false,
    isSearching: false,
    isLoadingMore: false,
    searchError: null,
    searchRequestSeq: 0,
    lastSearchKey: "",
    filterMetaError: null,
    currentRecipeCode: null,
    currentDetailEntry: null,
    isLoadingDetail: false,
    detailError: null,
    detailRequestSeq: 0,
    uploadedImageUrl: null,
  };

  // 안전한 DOM 헬퍼
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function showToast(message, isOrange = false) {
    const region = document.getElementById("toast-region");
    const toast = el("div", `toast${isOrange ? " is-orange" : ""}`, message);
    region.appendChild(toast);
    window.setTimeout(() => toast.remove(), 2900);
  }

  function setStatusBanner(message, { isError = false, visible = true } = {}) {
    const banner = document.getElementById("app-status-banner");
    const text = document.getElementById("app-status-text");
    text.textContent = message;
    banner.classList.toggle("is-error", isError);
    banner.classList.toggle("hidden", !visible);
  }

  function attachImageFallback(imgEl) {
    imgEl.addEventListener("error", () => {
      if (imgEl.dataset.fallbackApplied === "1") return;
      imgEl.dataset.fallbackApplied = "1";
      imgEl.src = dataService.DEFAULT_RECIPE_IMAGE;
    });
  }

  // =========================================================================
  // 화면 전환 및 브라우저 해시 라우팅 (#home, #results, #detail/56, #cart)
  // =========================================================================

  let lastAppliedHash = "";

  function updateHash(screen, recipeCode) {
    const targetHash =
      screen === "detail" && recipeCode ? `#detail/${recipeCode}` : `#${screen}`;
    lastAppliedHash = targetHash;
    if (window.location.hash !== targetHash) {
      // file:// 환경에서도 안전하게 동작하도록 location.hash 사용
      window.location.hash = targetHash;
    }
  }

  function switchScreen(target, options = {}) {
    if (state.currentScreen !== target) {
      state.previousScreen = state.currentScreen;
      state.currentScreen = target;
    }

    document.querySelectorAll(".screen").forEach((sec) => {
      sec.classList.toggle("is-active", sec.id === `screen-${target}`);
    });

    document.querySelectorAll(".gnb-item[data-screen-target]").forEach((btn) => {
      const t = btn.getAttribute("data-screen-target");
      btn.classList.toggle("is-active", t === target);
    });

    if (!options.skipHash) {
      updateHash(target, state.currentRecipeCode);
    }

    if (target !== "detail") {
      state.detailRequestSeq += 1;
      state.isLoadingDetail = false;
    }

    if (target === "home") {
      if (!state.filterMetaError) {
        setStatusBanner("", { visible: false });
      }
      renderHomeSections();
    } else if (target === "results") {
      renderResultsScreen(Boolean(options.resetPage));
    } else if (target === "detail") {
      if (!state.filterMetaError) {
        setStatusBanner("", { visible: false });
      }
      renderDetailScreen();
    } else if (target === "cart") {
      if (!state.filterMetaError) {
        setStatusBanner("", { visible: false });
      }
      renderCartScreen();
    }

    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function openRecipeDetail(recipeCode, options = {}) {
    const code = Number(recipeCode);
    state.currentRecipeCode = code;
    state.currentDetailEntry = null;
    state.detailError = null;
    switchScreen("detail", options);
  }

  function syncFromHash() {
    lastAppliedHash = window.location.hash || "#home";
    const raw = lastAppliedHash.replace(/^#/, "");
    if (raw.startsWith("detail/")) {
      const code = Number(raw.split("/")[1]);
      if (Number.isFinite(code) && code > 0) {
        openRecipeDetail(code, { skipHash: true });
        return;
      }
    }
    if (raw === "results" || raw === "cart" || raw === "home") {
      switchScreen(raw, { skipHash: true });
      return;
    }
    switchScreen("home", { skipHash: true });
  }

  function updateCartBadge() {
    const badge = document.getElementById("gnb-cart-badge");
    const count = storage.getCart().items.length;
    badge.textContent = String(count);
    badge.classList.toggle("hidden", count === 0);
  }

  // =========================================================================
  // 공통 레시피 카드 생성
  // =========================================================================

  function createRecipeCard(entry, onFavChanged) {
    const { recipe, ingredients } = entry;
    const card = el("article", "recipe-card");

    const thumbBox = el("div", "recipe-thumb-box");
    const img = el("img", "recipe-thumb");
    img.src = dataService.getRecipeImageUrl(recipe);
    img.alt = `${recipe.name} 대표 이미지`;
    img.loading = "lazy";
    attachImageFallback(img);
    thumbBox.appendChild(img);

    if (recipe.cuisine) {
      thumbBox.appendChild(el("span", "recipe-tag-corner", recipe.cuisine));
    }

    const isFav = storage.isFavorite(recipe.recipe_code);
    const favBtn = el("button", `fav-circle-btn${isFav ? " is-active" : ""}`, isFav ? "★" : "☆");
    favBtn.type = "button";
    favBtn.setAttribute("aria-label", isFav ? "즐겨찾기 해제" : "즐겨찾기 추가");
    favBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const added = storage.toggleFavorite(recipe.recipe_code);
      showToast(
        added
          ? `'${recipe.name}'을(를) 즐겨찾기에 추가했어요.`
          : `'${recipe.name}' 즐겨찾기를 해제했어요.`,
        added
      );
      if (typeof onFavChanged === "function") onFavChanged();
    });
    thumbBox.appendChild(favBtn);
    thumbBox.addEventListener("click", () => openRecipeDetail(recipe.recipe_code));

    const body = el("div", "recipe-card-body");
    body.addEventListener("click", () => openRecipeDetail(recipe.recipe_code));
    body.appendChild(el("h3", "recipe-card-title", recipe.name));

    const mainIngs = ingredients
      .slice(0, 4)
      .map((i) => i.name)
      .join(" · ");
    body.appendChild(el("p", "recipe-card-ingredients", mainIngs || "식재료 정보 확인"));

    const metaRow = el("div", "recipe-meta-row");
    if (recipe.cook_time_min !== null && recipe.cook_time_min !== undefined) {
      metaRow.appendChild(el("span", "meta-badge is-warm", `⏱ ${recipe.cook_time_min}분`));
    }
    if (recipe.difficulty) {
      metaRow.appendChild(el("span", "meta-badge", recipe.difficulty));
    }
    if (recipe.servings !== null && recipe.servings !== undefined) {
      metaRow.appendChild(el("span", "meta-badge", `${recipe.servings}인분`));
    }
    body.appendChild(metaRow);

    card.appendChild(thumbBox);
    card.appendChild(body);
    return card;
  }

  // =========================================================================
  // 화면 1: 메인 페이지 (상세 검색 필터 내장 + 추천/최근/즐겨찾기)
  // =========================================================================

  function updateFilterCountBadge() {
    const meta = dataService.getFilterMeta();
    const maxLimit = meta ? meta.cookTimeMax : 180;
    const f = state.filters;
    const count =
      f.cuisines.length +
      f.categories.length +
      (f.maxCookTime < maxLimit ? 1 : 0) +
      f.difficulties.length +
      f.servings.length +
      f.include.length +
      f.exclude.length;
    document.getElementById("filter-selected-count").textContent = `선택 ${count}개`;
  }

  function renderFilterChips(containerId, items, selectedArray, labelFn) {
    const container = document.getElementById(containerId);
    clearNode(container);

    items.forEach((item) => {
      const val = item.value;
      const isSelected = selectedArray.includes(val);
      const text = labelFn ? labelFn(item) : `${val} (${item.count})`;
      const btn = el("button", `filter-chip${isSelected ? " is-selected" : ""}`, text);
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(isSelected));
      btn.addEventListener("click", () => {
        const idx = selectedArray.indexOf(val);
        if (idx >= 0) {
          selectedArray.splice(idx, 1);
        } else {
          selectedArray.push(val);
        }
        renderAllMainFilters();
      });
      container.appendChild(btn);
    });
  }

  function renderIngredientTags(containerId, list, isExclude) {
    const container = document.getElementById(containerId);
    clearNode(container);
    list.forEach((term) => {
      const pill = el("span", `tag-pill${isExclude ? " is-exclude" : ""}`);
      pill.appendChild(el("span", "", `${isExclude ? "-" : "+"} ${term}`));
      const rmBtn = el("button", "tag-remove", "×");
      rmBtn.type = "button";
      rmBtn.setAttribute("aria-label", `${term} 삭제`);
      rmBtn.addEventListener("click", () => {
        const idx = list.indexOf(term);
        if (idx >= 0) list.splice(idx, 1);
        renderAllMainFilters();
      });
      pill.appendChild(rmBtn);
      container.appendChild(pill);
    });
  }

  function renderAllMainFilters() {
    const meta = dataService.getFilterMeta();
    if (!meta) return;

    renderFilterChips("chips-cuisine", meta.cuisines, state.filters.cuisines);

    const visibleCats = state.showAllCategories
      ? meta.categories
      : meta.categories.slice(0, CATEGORY_PREVIEW_COUNT);
    renderFilterChips("chips-category", visibleCats, state.filters.categories);

    const catToggleBtn = document.getElementById("btn-toggle-all-categories");
    if (meta.categories.length > CATEGORY_PREVIEW_COUNT) {
      catToggleBtn.classList.remove("hidden");
      catToggleBtn.textContent = state.showAllCategories
        ? "카테고리 접기"
        : `카테고리 전체 보기 (${meta.categories.length}개)`;
    } else {
      catToggleBtn.classList.add("hidden");
    }

    renderFilterChips("chips-difficulty", meta.difficulties, state.filters.difficulties);
    renderFilterChips(
      "chips-servings",
      meta.servings,
      state.filters.servings,
      (item) => `${item.value}인분 (${item.count})`
    );

    const slider = document.getElementById("filter-time-slider");
    const badge = document.getElementById("filter-time-badge");
    slider.min = String(meta.cookTimeMin);
    slider.max = String(meta.cookTimeMax);
    slider.value = String(state.filters.maxCookTime);
    badge.textContent =
      state.filters.maxCookTime >= meta.cookTimeMax
        ? "제한 없음"
        : `${state.filters.maxCookTime}분 이하`;
    document.getElementById("filter-time-hint").textContent =
      `실제 레시피 조리 시간 범위: ${meta.cookTimeMin}분 ~ ${meta.cookTimeMax}분`;

    renderIngredientTags("tags-include", state.filters.include, false);
    renderIngredientTags("tags-exclude", state.filters.exclude, true);
    updateFilterCountBadge();
  }

  function applyFilterCollapsibleUI() {
    const body = document.getElementById("filter-collapsible");
    const toggleBtn = document.getElementById("btn-toggle-filters");
    body.classList.toggle("hidden", !state.filtersExpanded);
    toggleBtn.setAttribute("aria-expanded", String(state.filtersExpanded));
    toggleBtn.textContent = state.filtersExpanded ? "필터 접기 ▲" : "필터 펼치기 ▼";
  }

  function renderHomeSections() {
    if (!dataService.isLoaded()) return;

    const meta = dataService.getFilterMeta();
    document.getElementById("home-total-badge").textContent = meta
      ? `공식 레시피 총 ${meta.totalRecipes}개 중 대표 큐레이션`
      : "Supabase 필터 메타데이터 연결 확인 필요";

    // 1) 인기 레시피 (대표 추천 레시피 고정 큐레이션)
    const popularGrid = document.getElementById("home-popular-grid");
    clearNode(popularGrid);
    dataService.getCuratedPopularEntries().forEach((entry) => {
      popularGrid.appendChild(createRecipeCard(entry, renderHomeSections));
    });

    // 2) 최근 본 레시피
    const recentGrid = document.getElementById("home-recent-grid");
    clearNode(recentGrid);
    const recentEntries = storage
      .getRecentViews()
      .map((code) => dataService.getRecipeEntry(code))
      .filter(Boolean)
      .slice(0, 4);

    if (recentEntries.length === 0) {
      recentGrid.appendChild(
        el(
          "div",
          "home-empty-inline",
          "아직 조회한 레시피가 없어요. 위 추천 레시피나 검색 결과에서 요리를 살펴보면 이곳에 기록됩니다."
        )
      );
    } else {
      recentEntries.forEach((entry) => {
        recentGrid.appendChild(createRecipeCard(entry, renderHomeSections));
      });
    }

    // 3) 즐겨찾기 레시피
    const favGrid = document.getElementById("home-favorites-grid");
    clearNode(favGrid);
    const favEntries = storage
      .getFavorites()
      .map((code) => dataService.getRecipeEntry(code))
      .filter(Boolean)
      .slice(0, 8);

    if (favEntries.length === 0) {
      favGrid.appendChild(
        el(
          "div",
          "home-empty-inline",
          "즐겨찾기한 레시피가 아직 없어요. 마음에 드는 레시피 카드의 별표(☆)를 눌러 모아 보세요."
        )
      );
    } else {
      favEntries.forEach((entry) => {
        favGrid.appendChild(createRecipeCard(entry, renderHomeSections));
      });
    }
  }

  // =========================================================================
  // 화면 2: 레시피 검색 결과 페이지 (상세 검색 필터 미중복)
  // =========================================================================

  function resetAllSearchFilters() {
    const meta = dataService.getFilterMeta();
    state.query = "";
    state.filters = {
      cuisines: [],
      categories: [],
      maxCookTime: meta ? meta.cookTimeMax : 180,
      difficulties: [],
      servings: [],
      include: [],
      exclude: [],
    };
    state.lastResults = [];
    state.visibleResultCount = PAGE_SIZE;
    state.searchTotalCount = 0;
    state.searchHasMore = false;
    state.searchOffset = 0;
    state.hasSearched = false;
    state.searchError = null;
    state.lastSearchKey = "";
    document.getElementById("main-search-input").value = "";
    renderAllMainFilters();
  }

  function renderResultsSummaryHeader() {
    const meta = dataService.getFilterMeta();
    const maxLimit = meta ? meta.cookTimeMax : 180;

    document.getElementById("results-query-display").textContent = state.query.trim()
      ? `"${state.query.trim()}"`
      : "전체 레시피 (검색어 미입력)";

    const chipsBox = document.getElementById("results-conditions-chips");
    clearNode(chipsBox);

    const summaryList = [];
    state.filters.cuisines.forEach((v) => summaryList.push(`유형: ${v}`));
    state.filters.categories.forEach((v) => summaryList.push(`카테고리: ${v}`));
    if (state.filters.maxCookTime < maxLimit) {
      summaryList.push(`조리시간: ${state.filters.maxCookTime}분 이하`);
    }
    state.filters.difficulties.forEach((v) => summaryList.push(`난이도: ${v}`));
    state.filters.servings.forEach((v) => summaryList.push(`인분: ${v}인분`));
    state.filters.include.forEach((v) => summaryList.push(`포함: ${v}`));
    state.filters.exclude.forEach((v) => summaryList.push(`제외: ${v}`));

    if (summaryList.length === 0) {
      chipsBox.appendChild(el("span", "summary-chip", "선택된 상세 검색 조건 없음"));
    } else {
      summaryList.forEach((label) => chipsBox.appendChild(el("span", "summary-chip", label)));
    }

    const hasCondition = Boolean(state.query.trim() || summaryList.length > 0);
    document.getElementById("btn-results-reset-go-home").classList.toggle("hidden", !hasCondition);
  }

  function renderResultsBody() {
    const countLabel = document.getElementById("results-count-label");
    const grid = document.getElementById("results-grid");
    const emptyState = document.getElementById("results-empty-state");
    const loadMoreWrap = document.getElementById("results-load-more-wrap");
    const loadMoreBtn = document.getElementById("btn-results-load-more");

    clearNode(countLabel);
    clearNode(grid);

    if (state.isSearching) {
      countLabel.textContent = "Supabase 데이터베이스에서 레시피를 검색하는 중입니다...";
      emptyState.classList.add("hidden");
      loadMoreWrap.classList.add("hidden");
      grid.classList.remove("hidden");
      grid.appendChild(
        el("div", "home-empty-inline", "조건에 맞는 레시피를 불러오고 있어요. 잠시만 기다려 주세요...")
      );
      return;
    }

    if (state.searchError && state.lastResults.length === 0) {
      countLabel.textContent = "레시피 검색 중 오류가 발생했습니다";
      emptyState.classList.add("hidden");
      loadMoreWrap.classList.add("hidden");
      grid.classList.remove("hidden");

      const errCard = el("div", "home-empty-inline");
      errCard.appendChild(el("p", "", `Supabase 검색에 실패했습니다: ${state.searchError}`));
      const retryBtn = el("button", "btn btn-primary", "다시 시도");
      retryBtn.type = "button";
      retryBtn.addEventListener("click", () => {
        renderResultsScreen(true);
      });
      errCard.appendChild(retryBtn);
      grid.appendChild(errCard);
      return;
    }

    const totalCount = state.searchTotalCount;
    const shownCount = state.lastResults.length;

    countLabel.appendChild(document.createTextNode("총 "));
    countLabel.appendChild(el("strong", "", `${totalCount}개`));
    countLabel.appendChild(document.createTextNode("의 레시피를 찾았어요"));
    if (totalCount > shownCount) {
      countLabel.appendChild(document.createTextNode(` (현재 ${shownCount}개 표시 중)`));
    }

    if (totalCount === 0 || shownCount === 0) {
      grid.classList.add("hidden");
      loadMoreWrap.classList.add("hidden");
      emptyState.classList.remove("hidden");
      return;
    }

    emptyState.classList.add("hidden");
    grid.classList.remove("hidden");

    state.lastResults.forEach((entry) => {
      grid.appendChild(createRecipeCard(entry, renderResultsBody));
    });

    if (state.searchHasMore) {
      const remaining = Math.max(0, totalCount - shownCount);
      loadMoreWrap.classList.remove("hidden");
      loadMoreBtn.disabled = state.isLoadingMore;
      loadMoreBtn.textContent = state.isLoadingMore
        ? "레시피를 더 불러오는 중..."
        : remaining > 0
          ? `레시피 더 보기 (${remaining}개 남음)`
          : "레시피 더 보기";
    } else {
      loadMoreBtn.disabled = false;
      loadMoreWrap.classList.add("hidden");
    }
  }

  function buildCurrentSearchKey() {
    return JSON.stringify({
      query: state.query.trim(),
      cuisines: state.filters.cuisines,
      categories: state.filters.categories,
      maxCookTime: state.filters.maxCookTime,
      difficulties: state.filters.difficulties,
      servings: state.filters.servings,
      include: state.filters.include,
      exclude: state.filters.exclude,
    });
  }

  async function renderResultsScreen(resetPage = true, options = {}) {
    renderResultsSummaryHeader();

    const isAppend = Boolean(options.append);
    const currentSearchKey = buildCurrentSearchKey();

    if (isAppend) {
      if (state.isSearching || state.isLoadingMore || !state.searchHasMore) {
        return;
      }
    } else if (
      !resetPage &&
      state.hasSearched &&
      !state.searchError &&
      state.lastSearchKey === currentSearchKey
    ) {
      // 상세 화면에서 뒤로 돌아온 경우 동일 조건이면 기존 조회 페이지를 유지한 채 카드 상태만 갱신합니다.
      renderResultsBody();
      return;
    }

    const requestId = ++state.searchRequestSeq;
    const offset = isAppend ? state.searchOffset : 0;

    if (isAppend) {
      state.isLoadingMore = true;
      const loadMoreBtn = document.getElementById("btn-results-load-more");
      loadMoreBtn.disabled = true;
      loadMoreBtn.textContent = "레시피를 더 불러오는 중...";
    } else {
      state.lastResults = [];
      state.visibleResultCount = PAGE_SIZE;
      state.searchTotalCount = 0;
      state.searchHasMore = false;
      state.searchOffset = 0;
      state.searchError = null;
      state.isSearching = true;
      state.isLoadingMore = false;
      renderResultsBody();
    }

    try {
      const result = await dataService.searchRecipes({
        query: state.query,
        cuisines: state.filters.cuisines,
        categories: state.filters.categories,
        maxCookTime: state.filters.maxCookTime,
        difficulties: state.filters.difficulties,
        servings: state.filters.servings,
        include: state.filters.include,
        exclude: state.filters.exclude,
        limit: PAGE_SIZE,
        offset,
      });

      // 최신 요청이 아니면 이전 비동기 응답은 무시합니다.
      if (requestId !== state.searchRequestSeq) {
        return;
      }

      if (isAppend) {
        state.lastResults = state.lastResults.concat(result.items);
      } else {
        state.lastResults = result.items;
      }

      state.searchTotalCount = result.total_count;
      state.searchHasMore = result.has_more;
      state.searchOffset = result.offset + result.items.length;
      state.visibleResultCount = state.lastResults.length;
      state.hasSearched = true;
      state.lastSearchKey = currentSearchKey;
      state.searchError = null;
      state.isSearching = false;
      state.isLoadingMore = false;

      if (!state.filterMetaError) {
        setStatusBanner("", { visible: false });
      }
      renderResultsBody();
    } catch (err) {
      if (requestId !== state.searchRequestSeq) {
        return;
      }

      const errorMessage =
        err && err.message ? err.message : "Supabase 데이터베이스와 통신하지 못했습니다.";
      state.isSearching = false;
      state.isLoadingMore = false;

      if (isAppend) {
        setStatusBanner(`추가 레시피 조회 오류: ${errorMessage}`, {
          isError: true,
          visible: true,
        });
        showToast("추가 레시피를 불러오지 못했습니다. 다시 시도해 주세요.");
        renderResultsBody();
      } else {
        state.searchError = errorMessage;
        state.hasSearched = false;
        setStatusBanner(`레시피 검색 오류: ${errorMessage}`, {
          isError: true,
          visible: true,
        });
        renderResultsBody();
      }
    }
  }

  // =========================================================================
  // 화면 3: 레시피 상세 페이지
  // =========================================================================

  function ensureDetailStatusCard() {
    let card = document.getElementById("detail-status-card");
    if (!card) {
      card = el("div", "empty-card hidden");
      card.id = "detail-status-card";
      const notFound = document.getElementById("detail-not-found");
      if (notFound && notFound.parentNode) {
        notFound.parentNode.insertBefore(card, notFound);
      }
    }
    return card;
  }

  function showDetailStatusCard({ title, description, showRetry = false }) {
    const card = ensureDetailStatusCard();
    clearNode(card);
    card.appendChild(el("h2", "empty-title", title));
    if (description) {
      card.appendChild(el("p", "empty-desc", description));
    }
    if (showRetry) {
      const retryBtn = el("button", "btn btn-primary", "다시 시도");
      retryBtn.type = "button";
      retryBtn.addEventListener("click", () => {
        renderDetailScreen();
      });
      card.appendChild(retryBtn);
    }
    card.classList.remove("hidden");
  }

  function hideDetailStatusCard() {
    const card = document.getElementById("detail-status-card");
    if (card) {
      card.classList.add("hidden");
    }
  }

  function isSafeHttpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    try {
      const parsed = new URL(rawUrl.trim());
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch (_) {
      return false;
    }
  }

  function renderDetailContent(entry) {
    const { recipe, ingredients, steps } = entry;
    const ownedSet = storage.getOwnedSeqs(recipe.recipe_code);

    const heroImg = document.getElementById("detail-hero-img");
    heroImg.dataset.fallbackApplied = "0";
    heroImg.src = dataService.getRecipeImageUrl(recipe);
    heroImg.alt = `${recipe.name} 대표 음식 이미지`;

    document.getElementById("detail-recipe-title").textContent = recipe.name;
    document.getElementById("detail-recipe-summary").textContent =
      recipe.summary || "등록된 요약 소개가 없습니다.";

    // 즐겨찾기 버튼 상태
    const isFav = storage.isFavorite(recipe.recipe_code);
    const favBtn = document.getElementById("btn-detail-fav");
    favBtn.setAttribute("aria-pressed", String(isFav));
    document.getElementById("detail-fav-icon").textContent = isFav ? "★" : "☆";
    document.getElementById("detail-fav-text").textContent = isFav ? "즐겨찾기됨" : "즐겨찾기";

    // 조리 시간, 난이도, 인분, 음식 분류 (null 값은 임의 생성하지 않고 '미기재' 표기)
    const metaBar = document.getElementById("detail-meta-bar");
    clearNode(metaBar);
    const timeText =
      recipe.cook_time_min !== null && recipe.cook_time_min !== undefined
        ? `${recipe.cook_time_min}분`
        : "미기재";
    const diffText = recipe.difficulty || "미기재";
    const servingsText =
      recipe.servings !== null && recipe.servings !== undefined
        ? `${recipe.servings}인분`
        : "미기재";
    const catText = [recipe.cuisine, recipe.dish_category].filter(Boolean).join(" · ") || "미기재";

    [
      `⏱ ${timeText}`,
      `🌱 ${diffText}`,
      `🍽 ${servingsText}`,
      `🍲 ${catText}`,
    ].forEach((text) => metaBar.appendChild(el("span", "detail-meta-pill", text)));

    // 필요한 식재료 목록 (seq 순서, amount 원본 문자열 보존, 보유 체크박스 + 부족 연한 오렌지 강조)
    const ingList = document.getElementById("detail-ingredients-list");
    clearNode(ingList);

    let missingCount = 0;
    if (ingredients.length === 0) {
      ingList.appendChild(el("div", "home-empty-inline", "등록된 식재료 정보가 없습니다."));
    } else {
      ingredients.forEach((ing) => {
        const isOwned = ownedSet.has(ing.seq);
        if (!isOwned) missingCount += 1;

        const row = el("div", `ingredient-check-item${isOwned ? "" : " is-missing"}`);
        const label = el("label", "ingredient-check-label");

        const cb = el("input");
        cb.type = "checkbox";
        cb.checked = isOwned;
        cb.addEventListener("change", () => {
          storage.setOwnedSeq(recipe.recipe_code, ing.seq, cb.checked);
          renderDetailContent(entry);
        });

        label.appendChild(cb);
        label.appendChild(el("span", "", dataService.getIngredientIcon(ing.name, ing.ingredient_type)));
        label.appendChild(el("span", "ingredient-name", ing.name));
        if (ing.ingredient_type) {
          label.appendChild(el("span", "ing-type-tag", ing.ingredient_type));
        }

        const right = el("div", "ingredient-right");
        const amountLabel =
          ing.amount !== null && ing.amount !== undefined && String(ing.amount) !== ""
            ? String(ing.amount)
            : "표기 없음";
        right.appendChild(el("span", "ingredient-amount", amountLabel));
        right.appendChild(
          el("span", `state-pill${isOwned ? " is-owned" : " is-missing"}`, isOwned ? "보유" : "부족")
        );

        row.appendChild(label);
        row.appendChild(right);
        ingList.appendChild(row);
      });
    }

    document.getElementById("detail-missing-summary").textContent =
      missingCount > 0
        ? `현재 부족한 식재료 ${missingCount}개가 선택되어 있어요.`
        : "모든 식재료를 보유하고 있어요!";

    document.getElementById("btn-add-missing-cart").textContent =
      missingCount > 0
        ? `🛒 부족한 재료 ${missingCount}개 장바구니 담기`
        : "🛒 장바구니로 이동하기";

    // 조리 순서 (step_no 순서, tip은 null이 아닐 때만 표시)
    const stepsList = document.getElementById("detail-steps-list");
    clearNode(stepsList);
    if (steps.length === 0) {
      stepsList.appendChild(el("li", "step-card", "등록된 조리 순서 정보가 없습니다."));
    } else {
      steps.forEach((step) => {
        const li = el("li", "step-card");
        li.appendChild(el("span", "step-badge", `STEP ${step.step_no}`));
        li.appendChild(el("p", "step-text", step.description));
        if (step.tip !== null && step.tip !== undefined && String(step.tip).trim() !== "") {
          li.appendChild(el("p", "step-tip", `💡 조리 팁: ${step.tip}`));
        }
        stepsList.appendChild(li);
      });
    }

    // 관련 요리 영상 (video_url이 안전한 http(s) URL일 때만 링크 표시, 없으면 기본 안내 유지)
    const videoBox = document.getElementById("detail-video-box");
    clearNode(videoBox);
    if (isSafeHttpUrl(recipe.video_url)) {
      const videoLink = el("a", "btn btn-outline", "🎬 관련 요리 영상 보러 가기");
      videoLink.href = recipe.video_url.trim();
      videoLink.target = "_blank";
      videoLink.rel = "noopener noreferrer";
      videoBox.appendChild(videoLink);
    } else {
      videoBox.textContent =
        "현재 공식 레시피 데이터에 등록된 관련 요리 영상이 없습니다. (영상 제공 시 이곳에 표시됩니다)";
    }
  }

  async function renderDetailScreen() {
    const notFound = document.getElementById("detail-not-found");
    const mainContent = document.getElementById("detail-main-content");
    const targetCode = Number(state.currentRecipeCode);
    const requestId = ++state.detailRequestSeq;

    if (!Number.isInteger(targetCode) || targetCode <= 0) {
      state.currentDetailEntry = null;
      state.isLoadingDetail = false;
      state.detailError = null;
      hideDetailStatusCard();
      mainContent.classList.add("hidden");
      notFound.classList.remove("hidden");
      return;
    }

    state.currentDetailEntry = null;
    state.isLoadingDetail = true;
    state.detailError = null;

    mainContent.classList.add("hidden");
    notFound.classList.add("hidden");
    showDetailStatusCard({
      title: "레시피 상세 정보를 불러오는 중입니다...",
      description: "Supabase 데이터베이스에서 기본 정보, 식재료, 조리 순서를 조회하고 있어요.",
      showRetry: false,
    });

    try {
      const entry = await dataService.getRecipeDetail(targetCode);

      // 다른 레시피나 다른 화면으로 이동한 뒤 도착한 이전 응답은 무시합니다.
      if (requestId !== state.detailRequestSeq || state.currentScreen !== "detail") {
        return;
      }

      state.isLoadingDetail = false;

      if (!entry) {
        state.currentDetailEntry = null;
        state.detailError = null;
        hideDetailStatusCard();
        mainContent.classList.add("hidden");
        notFound.classList.remove("hidden");
        return;
      }

      state.currentDetailEntry = entry;
      state.detailError = null;
      storage.recordRecentView(entry.recipe.recipe_code);

      if (!state.filterMetaError) {
        setStatusBanner("", { visible: false });
      }
      hideDetailStatusCard();
      notFound.classList.add("hidden");
      mainContent.classList.remove("hidden");
      renderDetailContent(entry);
    } catch (err) {
      if (requestId !== state.detailRequestSeq || state.currentScreen !== "detail") {
        return;
      }

      const errorMessage =
        err && err.message ? err.message : "Supabase 데이터베이스와 통신하지 못했습니다.";
      state.isLoadingDetail = false;
      state.currentDetailEntry = null;
      state.detailError = errorMessage;

      setStatusBanner(`레시피 상세 조회 오류: ${errorMessage}`, {
        isError: true,
        visible: true,
      });
      mainContent.classList.add("hidden");
      notFound.classList.add("hidden");
      showDetailStatusCard({
        title: "레시피 상세 정보를 불러오지 못했습니다",
        description: `오류 내용: ${errorMessage}`,
        showRetry: true,
      });
    }
  }

  // =========================================================================
  // 화면 4: 장바구니 페이지 ("나의 장보기 목록")
  // =========================================================================

  function isAllowedBaeminUrl(url) {
    if (typeof url !== "string" || !url.startsWith("https://")) return false;
    return Object.values(BAEMIN_OFFICIAL_URLS).includes(url);
  }

  function detectDevicePlatform() {
    const ua = navigator.userAgent || "";
    if (/Android/i.test(ua)) return "android";
    const isIpadDesktopUA =
      navigator.platform === "MacIntel" &&
      typeof navigator.maxTouchPoints === "number" &&
      navigator.maxTouchPoints > 1;
    if (/iPhone|iPad|iPod/i.test(ua) || isIpadDesktopUA) return "ios";
    return "desktop";
  }

  function hideBaeminGuide() {
    const box = document.getElementById("baemin-connect-guide");
    if (box) {
      box.classList.add("hidden");
      clearNode(box);
    }
  }

  function renderBaeminGuide(message, links) {
    const box = document.getElementById("baemin-connect-guide");
    if (!box) return;
    clearNode(box);

    box.appendChild(el("p", "baemin-guide-text", message));

    const safeLinks = Array.isArray(links)
      ? links.filter((item) => item && isAllowedBaeminUrl(item.url))
      : [];

    if (safeLinks.length > 0) {
      const linkRow = el("div", "baemin-guide-links");
      safeLinks.forEach((item) => {
        const anchor = el("a", "btn btn-outline btn-sm baemin-guide-link", item.label);
        anchor.href = item.url;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        linkRow.appendChild(anchor);
      });
      box.appendChild(linkRow);
    }

    box.classList.remove("hidden");
  }

  function openSafeBaeminUrl(url) {
    if (!isAllowedBaeminUrl(url)) return false;
    const opened = window.open(url, "_blank", "noopener,noreferrer");
    return Boolean(opened);
  }

  /**
   * 사용자가 선택한 식재료 일반 텍스트를 안전하게 클립보드에 복사하고 결과를 검증합니다.
   * - HTTPS / localhost 등 안전한 실행 환경에서는 Clipboard API를 우선 사용합니다.
   * - 권한 거부 또는 실패 시 거짓 성공 메시지를 표시하지 않습니다.
   */
  async function copyPlainTextToClipboard(plainText) {
    const text = String(plainText || "");
    if (!text) {
      return { ok: false, reason: "empty" };
    }

    if (
      window.isSecureContext &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      try {
        await navigator.clipboard.writeText(text);

        // 이미 clipboard-read 권한이 허용된 환경에서는 실제 클립보드 값을 재확인합니다.
        // (권한 미허용 시 불필요한 브라우저 권한 팝업을 띄우지 않습니다.)
        if (
          navigator.permissions &&
          typeof navigator.permissions.query === "function" &&
          typeof navigator.clipboard.readText === "function"
        ) {
          try {
            const perm = await navigator.permissions.query({ name: "clipboard-read" });
            if (perm && perm.state === "granted") {
              const actual = await navigator.clipboard.readText();
              if (actual !== text) {
                return { ok: false, reason: "mismatch" };
              }
            }
          } catch (_) {
            // 권한 조회 미지원 브라우저는 writeText 성공 결과를 그대로 신뢰합니다.
          }
        }

        return { ok: true, method: "clipboard-api" };
      } catch (err) {
        if (err && err.name === "NotAllowedError") {
          return { ok: false, reason: "denied" };
        }
      }
    }

    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "readonly");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      ta.style.top = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const copied = document.execCommand("copy") === true;
      ta.remove();
      return { ok: copied, reason: copied ? null : "failed" };
    } catch (_) {
      return { ok: false, reason: "failed" };
    }
  }

  function renderCartScreen() {
    updateCartBadge();
    const cart = storage.getCart();
    const filledView = document.getElementById("cart-filled-view");
    const emptyView = document.getElementById("cart-empty-view");

    if (cart.items.length === 0) {
      hideBaeminGuide();
      filledView.classList.add("hidden");
      emptyView.classList.remove("hidden");
      return;
    }

    emptyView.classList.add("hidden");
    filledView.classList.remove("hidden");

    const recipeBanner = document.getElementById("cart-recipe-banner");
    const recipeEntry = cart.recipeCode ? dataService.getRecipeEntry(cart.recipeCode) : null;
    if (recipeEntry) {
      recipeBanner.classList.remove("hidden");
      document.getElementById("cart-recipe-name").textContent = recipeEntry.recipe.name;
    } else {
      recipeBanner.classList.add("hidden");
    }

    const checkedCount = cart.items.filter((i) => i.checked).length;
    const allChecked = checkedCount === cart.items.length && cart.items.length > 0;
    document.getElementById("cart-check-all").checked = allChecked;
    document.getElementById("cart-check-all-label").textContent =
      `전체 선택 (${checkedCount}/${cart.items.length})`;

    const listEl = document.getElementById("cart-items-list");
    clearNode(listEl);

    cart.items.forEach((item) => {
      const li = el("li", "cart-item");
      const left = el("label", "cart-item-left");

      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = Boolean(item.checked);
      cb.addEventListener("change", () => {
        storage.setCartItemChecked(item.id, cb.checked);
        renderCartScreen();
      });

      left.appendChild(cb);
      left.appendChild(
        el("span", "ing-icon-chip", dataService.getIngredientIcon(item.name, item.ingredientType))
      );

      const info = el("div", "cart-item-info");
      info.appendChild(el("span", "cart-item-name", item.name));
      info.appendChild(
        el(
          "span",
          "cart-item-qty",
          item.amount !== null && item.amount !== undefined && String(item.amount) !== ""
            ? String(item.amount)
            : "표기 없음"
        )
      );
      left.appendChild(info);

      const delBtn = el("button", "btn btn-danger-ghost", "삭제");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => {
        storage.deleteCartItem(item.id);
        renderCartScreen();
        showToast(`'${item.name}'을(를) 목록에서 삭제했어요.`);
      });

      li.appendChild(left);
      li.appendChild(delBtn);
      listEl.appendChild(li);
    });

    const copyNames = cart.items
      .filter((i) => i.checked)
      .map((i) => i.name)
      .join(", ");
    document.getElementById("cart-copy-preview").textContent =
      copyNames || "복사할 재료를 체크박스로 선택해 주세요.";
  }

  // =========================================================================
  // 이벤트 바인딩
  // =========================================================================

  function bindEvents() {
    attachImageFallback(document.getElementById("detail-hero-img"));

    window.addEventListener("hashchange", () => {
      if (window.location.hash === lastAppliedHash) {
        return;
      }
      syncFromHash();
    });

    // 공통 화면 이동 버튼
    document.querySelectorAll("[data-screen-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.getAttribute("data-screen-target");
        switchScreen(target, { resetPage: target === "results" });
      });
    });

    document.getElementById("gnb-favorites-jump").addEventListener("click", () => {
      switchScreen("home");
      window.setTimeout(() => {
        const favSec = document.getElementById("home-favorites-section");
        if (favSec) favSec.scrollIntoView({ behavior: "smooth" });
      }, 60);
    });

    document.getElementById("gnb-login-placeholder").addEventListener("click", () => {
      showToast("로그인 기능은 다음 개발 단계에서 연동될 예정입니다.");
    });

    // 메인 텍스트 검색
    document.getElementById("main-search-form").addEventListener("submit", (e) => {
      e.preventDefault();
      state.query = document.getElementById("main-search-input").value.trim();
      switchScreen("results", { resetPage: true });
    });

    // 메인 이미지 업로드 미리보기 (파일 형식·용량 검증, AI 미연동 명시)
    const imgInput = document.getElementById("home-image-input");
    document.getElementById("btn-home-image-upload").addEventListener("click", () => imgInput.click());
    imgInput.addEventListener("change", () => {
      const file = imgInput.files && imgInput.files[0];
      if (!file) return;
      if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
        showToast("JPG, PNG, WEBP 형식의 이미지 파일만 선택할 수 있어요.");
        imgInput.value = "";
        return;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        showToast("이미지 파일 크기는 최대 10MB까지 선택할 수 있어요.");
        imgInput.value = "";
        return;
      }
      if (state.uploadedImageUrl) URL.revokeObjectURL(state.uploadedImageUrl);
      state.uploadedImageUrl = URL.createObjectURL(file);
      document.getElementById("home-image-thumb").src = state.uploadedImageUrl;
      document.getElementById("home-image-name").textContent = file.name;
      document.getElementById("home-image-preview").classList.remove("hidden");
      showToast("이미지 미리보기를 불러왔어요. (AI 인식 기능은 추후 연동 예정)");
    });

    document.getElementById("btn-home-image-clear").addEventListener("click", () => {
      if (state.uploadedImageUrl) URL.revokeObjectURL(state.uploadedImageUrl);
      state.uploadedImageUrl = null;
      imgInput.value = "";
      document.getElementById("home-image-preview").classList.add("hidden");
      showToast("선택한 이미지를 삭제했어요.");
    });

    // 메인 상세 검색 필터 접기/펼치기 & 카테고리 더보기
    document.getElementById("btn-toggle-filters").addEventListener("click", () => {
      state.filtersExpanded = !state.filtersExpanded;
      applyFilterCollapsibleUI();
    });

    document.getElementById("btn-toggle-all-categories").addEventListener("click", () => {
      state.showAllCategories = !state.showAllCategories;
      renderAllMainFilters();
    });

    // 조리 시간 슬라이더
    document.getElementById("filter-time-slider").addEventListener("input", (e) => {
      state.filters.maxCookTime = Number(e.target.value);
      renderAllMainFilters();
    });

    // 포함 / 제외 식재료 추가
    const addIngredientFilter = (inputId, targetList) => {
      const input = document.getElementById(inputId);
      const val = input.value.trim();
      if (!val) return;
      if (!targetList.includes(val)) targetList.push(val);
      input.value = "";
      renderAllMainFilters();
    };

    document.getElementById("btn-add-include").addEventListener("click", () => {
      addIngredientFilter("input-include-ing", state.filters.include);
    });
    document.getElementById("btn-add-exclude").addEventListener("click", () => {
      addIngredientFilter("input-exclude-ing", state.filters.exclude);
    });
    document.getElementById("input-include-ing").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        addIngredientFilter("input-include-ing", state.filters.include);
      }
    });
    document.getElementById("input-exclude-ing").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        addIngredientFilter("input-exclude-ing", state.filters.exclude);
      }
    });

    // 상세 필터 초기화 / 검색 적용
    document.getElementById("btn-filter-reset").addEventListener("click", () => {
      const preservedQ = document.getElementById("main-search-input").value;
      resetAllSearchFilters();
      state.query = preservedQ;
      document.getElementById("main-search-input").value = preservedQ;
      showToast("상세 검색 조건을 초기화했어요.");
    });

    document.getElementById("btn-filter-apply").addEventListener("click", () => {
      state.query = document.getElementById("main-search-input").value.trim();
      switchScreen("results", { resetPage: true });
    });

    // 화면 2: 더 보기 & 조건 초기화 후 메인 이동
    document.getElementById("btn-results-load-more").addEventListener("click", () => {
      renderResultsScreen(false, { append: true });
    });

    document.getElementById("btn-results-reset-go-home").addEventListener("click", () => {
      resetAllSearchFilters();
      switchScreen("home");
      showToast("검색 조건을 초기화했어요.");
    });

    // 화면 3: 상세 뒤로가기 / 즐겨찾기 / 부족한 재료 장바구니 담기
    document.getElementById("btn-detail-back").addEventListener("click", () => {
      const back = state.previousScreen && state.previousScreen !== "detail" ? state.previousScreen : "home";
      switchScreen(back, { resetPage: false });
    });

    document.getElementById("btn-detail-fav").addEventListener("click", () => {
      const entry = state.currentDetailEntry;
      if (!entry || entry.recipe.recipe_code !== Number(state.currentRecipeCode)) return;
      const added = storage.toggleFavorite(entry.recipe.recipe_code);
      showToast(
        added
          ? `'${entry.recipe.name}'을(를) 즐겨찾기에 추가했어요.`
          : `'${entry.recipe.name}' 즐겨찾기를 해제했어요.`,
        added
      );
      renderDetailContent(entry);
    });

    document.getElementById("btn-add-missing-cart").addEventListener("click", () => {
      const entry = state.currentDetailEntry;
      if (!entry || entry.recipe.recipe_code !== Number(state.currentRecipeCode)) return;
      const ownedSet = storage.getOwnedSeqs(entry.recipe.recipe_code);
      const missing = entry.ingredients.filter((ing) => !ownedSet.has(ing.seq));
      const ownedNames = entry.ingredients
        .filter((ing) => ownedSet.has(ing.seq))
        .map((ing) => ing.name);

      const res = storage.addCartItems(
        entry.recipe.recipe_code,
        missing.map((ing) => ({
          name: ing.name,
          amount: ing.amount,
          ingredientType: ing.ingredient_type,
        })),
        ownedNames
      );

      if (res.removedOtherRecipeCount > 0 && res.addedCount > 0) {
        showToast(
          `이전 레시피 재료를 정리하고 부족한 식재료 ${res.addedCount}개를 장바구니에 담았어요!`,
          true
        );
      } else if (res.removedOtherRecipeCount > 0) {
        showToast("이전 레시피 재료를 정리하고 현재 레시피의 부족한 재료만 유지했어요.", true);
      } else if (res.addedCount > 0 && res.removedOwnedCount > 0) {
        showToast(
          `부족한 재료 ${res.addedCount}개 추가, 보유 재료 ${res.removedOwnedCount}개를 제외했어요.`,
          true
        );
      } else if (res.addedCount > 0 && res.skippedCount > 0) {
        showToast(
          `부족한 재료 ${res.addedCount}개 추가 (이미 담긴 ${res.skippedCount}개는 중복 방지됨)`,
          true
        );
      } else if (res.addedCount > 0) {
        showToast(`부족한 식재료 ${res.addedCount}개를 장바구니에 담았어요!`, true);
      } else if (res.removedOwnedCount > 0) {
        showToast(`보유 상태로 변경한 ${res.removedOwnedCount}개 재료를 장바구니에서 제외했어요.`, true);
      } else if (missing.length === 0) {
        showToast("모든 식재료를 보유 중이어서 장바구니 화면으로 이동합니다.");
      } else {
        showToast("선택한 부족 재료가 이미 장바구니에 모두 담겨 있어요.");
      }
      switchScreen("cart");
    });

    // 화면 4: 장바구니 전체 선택 / 선택 삭제 / 복사 / 외부 앱 연결
    document.getElementById("btn-cart-open-recipe").addEventListener("click", () => {
      const cart = storage.getCart();
      if (cart.recipeCode) {
        openRecipeDetail(cart.recipeCode);
      }
    });

    document.getElementById("cart-check-all").addEventListener("change", (e) => {
      storage.setAllCartItemsChecked(e.target.checked);
      renderCartScreen();
    });

    document.getElementById("btn-cart-delete-selected").addEventListener("click", () => {
      const removed = storage.deleteSelectedCartItems();
      renderCartScreen();
      if (removed > 0) {
        showToast(`선택한 ${removed}개 항목을 삭제했어요.`);
      } else {
        showToast("삭제할 항목을 먼저 체크해 주세요.");
      }
    });

    document.getElementById("btn-cart-copy").addEventListener("click", async () => {
      const cart = storage.getCart();
      const selectedNames = cart.items
        .filter((i) => i.checked)
        .map((i) => String(i.name || "").trim())
        .filter(Boolean);

      if (selectedNames.length === 0) {
        showToast("먼저 식재료를 선택해 주세요.");
        return;
      }

      const plainText = selectedNames.join(", ");
      const copyResult = await copyPlainTextToClipboard(plainText);

      if (copyResult.ok) {
        showToast("선택한 식재료가 복사되었습니다.", true);
      } else if (copyResult.reason === "denied") {
        showToast(
          "클립보드 접근 권한이 거부되어 복사에 실패했습니다. 브라우저 권한을 확인하거나 직접 복사해 주세요."
        );
      } else if (!window.isSecureContext) {
        showToast(
          "클립보드 복사에 실패했습니다. HTTPS 또는 localhost 환경에서 다시 시도하거나 직접 복사해 주세요."
        );
      } else {
        showToast("클립보드 복사에 실패했습니다. 화면의 식재료 목록을 직접 복사해 주세요.");
      }
    });

    const baeminBtn = document.getElementById("btn-connect-baemin");
    if (baeminBtn) {
      baeminBtn.addEventListener("click", () => {
        const platform = detectDevicePlatform();

        if (platform === "android") {
          const opened = openSafeBaeminUrl(BAEMIN_OFFICIAL_URLS.web);
          renderBaeminGuide(
            opened
              ? "배달의민족 공식 페이지를 새 창으로 열었습니다. 휴대전화 설정에 따라 앱으로 자동 연결되지 않거나 앱이 설치되어 있지 않다면 아래 Google Play 공식 페이지에서 배달의민족 앱을 열거나 설치해 주세요."
              : "브라우저에서 새 창 열기가 차단되었습니다. 아래 공식 링크를 눌러 배달의민족 웹사이트 또는 Google Play 공식 페이지로 이동해 주세요.",
            [
              {
                label: "Google Play에서 배달의민족 열기 / 설치",
                url: BAEMIN_OFFICIAL_URLS.androidStore,
              },
              {
                label: "배달의민족 공식 웹사이트 열기",
                url: BAEMIN_OFFICIAL_URLS.web,
              },
            ]
          );
          return;
        }

        if (platform === "ios") {
          const opened = openSafeBaeminUrl(BAEMIN_OFFICIAL_URLS.web);
          renderBaeminGuide(
            opened
              ? "배달의민족 공식 페이지를 새 창으로 열었습니다. iPhone 설정에 따라 앱으로 자동 연결되지 않거나 앱이 설치되어 있지 않다면 아래 App Store 공식 페이지에서 배달의민족 앱을 열거나 설치해 주세요."
              : "브라우저에서 새 창 열기가 차단되었습니다. 아래 공식 링크를 눌러 배달의민족 웹사이트 또는 App Store 공식 페이지로 이동해 주세요.",
            [
              {
                label: "App Store에서 배달의민족 열기 / 설치",
                url: BAEMIN_OFFICIAL_URLS.iosStore,
              },
              {
                label: "배달의민족 공식 웹사이트 열기",
                url: BAEMIN_OFFICIAL_URLS.web,
              },
            ]
          );
          return;
        }

        // PC 환경에서는 휴대전화 앱 실행이 불가능하므로 안내와 공식 HTTPS 링크를 표시합니다.
        showToast("PC에서는 휴대전화 배달의민족 앱을 직접 실행할 수 없습니다.");
        renderBaeminGuide(
          "PC에서는 휴대전화 배달의민족 앱을 직접 실행할 수 없습니다. 휴대전화에서 지니쿡에 접속해 이용하거나, 아래 배달의민족 공식 웹사이트 및 앱 스토어 페이지를 확인해 주세요.",
          [
            {
              label: "배달의민족 공식 웹사이트 열기",
              url: BAEMIN_OFFICIAL_URLS.web,
            },
            {
              label: "Google Play (Android)",
              url: BAEMIN_OFFICIAL_URLS.androidStore,
            },
            {
              label: "App Store (iPhone)",
              url: BAEMIN_OFFICIAL_URLS.iosStore,
            },
          ]
        );
      });
    }
  }

  async function bootstrap() {
    bindEvents();
    applyFilterCollapsibleUI();
    updateCartBadge();

    try {
      const loaded = await dataService.loadAllData();
      state.filterMetaError = null;
      state.filters.maxCookTime = loaded.filterMeta.cookTimeMax;
      setStatusBanner("", { visible: false });
      renderAllMainFilters();
      syncFromHash();
    } catch (err) {
      const errMessage = err && err.message ? err.message : "알 수 없는 오류";
      state.filterMetaError = errMessage;
      setStatusBanner(
        `Supabase 필터 정보를 불러오지 못했습니다. 연결 상태를 확인해 주세요: ${errMessage}`,
        { isError: true, visible: true }
      );
      if (dataService.isLoaded()) {
        syncFromHash();
      }
    }
  }

  document.addEventListener("DOMContentLoaded", bootstrap);
})();
