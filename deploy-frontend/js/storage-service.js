/**
 * 지니쿡(JiniCook) 임시 상태 저장소 모듈 (브라우저 localStorage 기반)
 *
 * 역할:
 * - 실제 데이터베이스(MySQL) 연동 전 단계에서 즐겨찾기, 최근 본 레시피,
 *   식재료 보유 체크 상태, 장바구니(나의 장보기 목록)를 브라우저에 임시 저장합니다.
 * - 추후 3단계 데이터베이스 연동 시 이 모듈의 함수 내부만 백엔드 API 호출로
 *   교체하면 화면 코드 수정 없이 영구 저장으로 전환할 수 있습니다.
 */

(function attachStorageService(global) {
  "use strict";

  const STORAGE_KEY = "jinicook_frontend_state_v1";

  // 브라우저 보안 설정으로 localStorage 사용이 불가할 때를 대비한 메모리 폴백
  let memoryFallback = null;

  function createInitialData() {
    return {
      favorites: [],
      recentViews: [],
      ownedByRecipe: {},
      cart: {
        recipeCode: null,
        items: [],
        nextId: 1,
      },
    };
  }

  function normalizeIngredientKey(name) {
    return String(name || "")
      .replace(/\[[^\]]*\]/g, " ")
      .replace(/\s+/g, "")
      .toLowerCase();
  }

  function readState() {
    if (memoryFallback) return memoryFallback;
    try {
      const raw = global.localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        const init = createInitialData();
        writeState(init);
        return init;
      }
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !parsed.cart) {
        return createInitialData();
      }
      return parsed;
    } catch (_) {
      memoryFallback = createInitialData();
      return memoryFallback;
    }
  }

  function writeState(next) {
    if (memoryFallback) {
      memoryFallback = next;
      return;
    }
    try {
      global.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch (_) {
      memoryFallback = next;
    }
  }

  const JiniCookStorage = {
    /* ---------- 즐겨찾기 ---------- */
    getFavorites() {
      return readState().favorites.slice();
    },

    isFavorite(recipeCode) {
      return readState().favorites.includes(Number(recipeCode));
    },

    toggleFavorite(recipeCode) {
      const code = Number(recipeCode);
      const state = readState();
      const idx = state.favorites.indexOf(code);
      let added = false;
      if (idx >= 0) {
        state.favorites.splice(idx, 1);
      } else {
        state.favorites.unshift(code);
        added = true;
      }
      writeState(state);
      return added;
    },

    /* ---------- 최근 본 레시피 ---------- */
    getRecentViews() {
      return readState().recentViews.slice();
    },

    recordRecentView(recipeCode) {
      const code = Number(recipeCode);
      const state = readState();
      state.recentViews = [code, ...state.recentViews.filter((c) => c !== code)].slice(0, 20);
      writeState(state);
    },

    /* ---------- 레시피별 보유 식재료 체크 ---------- */
    getOwnedSeqs(recipeCode) {
      const state = readState();
      const list = state.ownedByRecipe[String(recipeCode)];
      return new Set(Array.isArray(list) ? list : []);
    },

    setOwnedSeq(recipeCode, seq, isOwned) {
      const key = String(recipeCode);
      const state = readState();
      const current = new Set(Array.isArray(state.ownedByRecipe[key]) ? state.ownedByRecipe[key] : []);
      if (isOwned) {
        current.add(Number(seq));
      } else {
        current.delete(Number(seq));
      }
      state.ownedByRecipe[key] = Array.from(current);
      writeState(state);
    },

    /* ---------- 장바구니 (나의 장보기 목록) ---------- */
    getCart() {
      const cart = readState().cart;
      return {
        recipeCode: cart.recipeCode,
        items: cart.items.map((item) => Object.assign({}, item)),
      };
    },

    addCartItems(recipeCode, newItems, ownedNames = []) {
      const state = readState();
      const cart = state.cart;
      const targetCode = recipeCode ? Number(recipeCode) : null;

      // 다른 레시피에서 담겨 있던 이전 재료가 현재 레시피와 섞이지 않도록 정리합니다.
      let removedOtherRecipeCount = 0;
      if (targetCode !== null && newItems.length > 0) {
        const beforeOtherLen = cart.items.length;
        cart.items = cart.items.filter(
          (item) =>
            item.recipeCode === targetCode ||
            (item.recipeCode === undefined && cart.recipeCode === targetCode)
        );
        removedOtherRecipeCount = beforeOtherLen - cart.items.length;
      }

      let removedOwnedCount = 0;
      if (targetCode !== null && Array.isArray(ownedNames) && ownedNames.length > 0) {
        const ownedKeys = new Set(ownedNames.map((name) => normalizeIngredientKey(name)).filter(Boolean));
        const beforeLen = cart.items.length;
        cart.items = cart.items.filter((item) => {
          const fromSameRecipe =
            item.recipeCode === targetCode ||
            (item.recipeCode === undefined && cart.recipeCode === targetCode);
          if (fromSameRecipe && ownedKeys.has(normalizeIngredientKey(item.name))) {
            return false;
          }
          return true;
        });
        removedOwnedCount = beforeLen - cart.items.length;
      }

      const existingKeys = new Set(cart.items.map((i) => normalizeIngredientKey(i.name)));

      let addedCount = 0;
      let skippedCount = 0;

      if (targetCode !== null && newItems.length > 0) {
        cart.recipeCode = targetCode;
      }

      newItems.forEach((item) => {
        const key = normalizeIngredientKey(item.name);
        if (!key) return;
        if (existingKeys.has(key)) {
          skippedCount += 1;
          return;
        }
        existingKeys.add(key);
        cart.items.push({
          id: cart.nextId++,
          recipeCode: targetCode,
          name: item.name,
          amount: item.amount ?? null,
          ingredientType: item.ingredientType || "",
          checked: true,
        });
        addedCount += 1;
      });

      if (cart.items.length === 0) {
        cart.recipeCode = null;
      }

      writeState(state);
      return {
        addedCount,
        skippedCount,
        removedOwnedCount,
        removedOtherRecipeCount,
        total: cart.items.length,
      };
    },

    setCartItemChecked(itemId, checked) {
      const state = readState();
      const target = state.cart.items.find((i) => i.id === Number(itemId));
      if (target) {
        target.checked = Boolean(checked);
        writeState(state);
      }
    },

    setAllCartItemsChecked(checked) {
      const state = readState();
      state.cart.items.forEach((i) => {
        i.checked = Boolean(checked);
      });
      writeState(state);
    },

    deleteCartItem(itemId) {
      const state = readState();
      state.cart.items = state.cart.items.filter((i) => i.id !== Number(itemId));
      if (state.cart.items.length === 0) {
        state.cart.recipeCode = null;
      }
      writeState(state);
    },

    deleteSelectedCartItems() {
      const state = readState();
      const before = state.cart.items.length;
      state.cart.items = state.cart.items.filter((i) => !i.checked);
      if (state.cart.items.length === 0) {
        state.cart.recipeCode = null;
      }
      writeState(state);
      return before - state.cart.items.length;
    },
  };

  global.JiniCookStorage = JiniCookStorage;
})(window);
