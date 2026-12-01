"""
지니쿡(JiniCook) 공식 JSON 3종 → Supabase(PostgreSQL) 안전 배치 이전 스크립트.

보안 및 무결성 원칙:
- 접속 URL과 Service Role Key는 반드시 프로젝트 루트의 .env 에서만 읽으며,
  코드에 하드코딩하거나 로그·콘솔에 출력하지 않는다.
- 적재 전 로컬 JSON 3종의 건수(537 / 5,933 / 2,870), PK 중복, 외래키 무결성을 먼저 검증한다.
- 외래키 순서에 따라 recipes(200건씩) → recipe_ingredients(500건씩) → recipe_steps(500건씩)
  순으로 멱등 UPSERT 배치 삽입한다.
- 이전 완료 후 Supabase 각 테이블의 실제 행 수를 조회해 로컬 원본 건수와 대조 검증한다.

사용 방법:
  1) 드라이런(실제 DB 전송 없이 로컬 무결성·배치 분할만 검증):
     python supabase/seed_to_supabase.py --dry-run
  2) 실제 Supabase 적재 (.env 설정 및 01~03 SQL 실행 완료 후):
     python supabase/seed_to_supabase.py
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
from typing import Any

from dotenv import load_dotenv
import httpx

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "frontend" / "data"

RECIPES_BATCH_SIZE = 200
INGREDIENTS_BATCH_SIZE = 500
STEPS_BATCH_SIZE = 500

# 공식 JSON 3종 기대 건수 (이전 전 고정 검증 기준)
EXPECTED_RECIPES_COUNT = 537
EXPECTED_INGREDIENTS_COUNT = 5933
EXPECTED_STEPS_COUNT = 2870

# 공식 JSON 3종 기대 필드 집합 (명시적 null과 키 누락을 구분하기 위해 전체 키 존재 여부 검사)
EXPECTED_RECIPE_KEYS = {
    "recipe_code",
    "name",
    "summary",
    "cuisine",
    "dish_category",
    "cook_time_min",
    "servings",
    "difficulty",
    "image_file",
}
EXPECTED_INGREDIENT_KEYS = {
    "recipe_code",
    "seq",
    "name",
    "amount",
    "ingredient_type",
}
EXPECTED_STEP_KEYS = {
    "recipe_code",
    "step_no",
    "description",
    "tip",
}


def _validate_exact_keys(
    row: dict[str, Any],
    expected_keys: set[str],
    context: str,
) -> None:
    """선택적 필드(null 허용)라도 키 자체가 반드시 존재하는지 검사해 누락과 명시적 null을 구분한다."""
    actual_keys = set(row.keys())
    missing = sorted(expected_keys - actual_keys)
    if missing:
        raise ValueError(f"{context} 필수 키 누락(명시적 null도 없음): {missing}")
    unexpected = sorted(actual_keys - expected_keys)
    if unexpected:
        raise ValueError(f"{context} 정의되지 않은 필드 발견: {unexpected}")


def compute_canonical_jsonb_md5(rows_as_arrays: list[list[Any]]) -> str:
    """
    PostgreSQL `md5(jsonb_agg(jsonb_build_array(...) ORDER BY ...)::TEXT)`와
    동일한 직렬화 규칙(RFC 8259 JSON 배열, 구분자 ', ', UTF-8 원문 유지)으로 MD5를 계산한다.
    """
    serialized = json.dumps(rows_as_arrays, ensure_ascii=False, separators=(", ", ": "))
    return hashlib.md5(serialized.encode("utf-8")).hexdigest()


def _is_positive_int(value: Any) -> bool:
    """bool(True/False)을 제외한 양의 정수인지 검증한다."""
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _is_non_empty_str(value: Any) -> bool:
    """공백이 아닌 필수 문자열인지 검증한다."""
    return isinstance(value, str) and bool(value.strip())


def _is_optional_str(value: Any) -> bool:
    """NULL(None) 또는 문자열인지 검증한다."""
    return value is None or isinstance(value, str)


def load_json_array(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        raise FileNotFoundError(f"JSON 파일을 찾을 수 없습니다: {path}")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, list):
        raise ValueError(f"JSON 최상위 구조가 배열이 아닙니다: {path.name}")
    return data


def validate_local_datasets(
    recipes: list[dict[str, Any]],
    ingredients: list[dict[str, Any]],
    steps: list[dict[str, Any]],
) -> None:
    """이전 전 고정 건수, 필수 필드 누락, 자료형, PK 중복, 외래키 참조 무결성을 검증한다."""
    # 1) 공식 JSON 3종 고정 건수 검증
    if len(recipes) != EXPECTED_RECIPES_COUNT:
        raise ValueError(
            f"recipe.json 건수 불일치: 기대={EXPECTED_RECIPES_COUNT}건, 실제={len(recipes)}건"
        )
    if len(ingredients) != EXPECTED_INGREDIENTS_COUNT:
        raise ValueError(
            f"recipe_ingredient.json 건수 불일치: 기대={EXPECTED_INGREDIENTS_COUNT}건, 실제={len(ingredients)}건"
        )
    if len(steps) != EXPECTED_STEPS_COUNT:
        raise ValueError(
            f"recipe_step.json 건수 불일치: 기대={EXPECTED_STEPS_COUNT}건, 실제={len(steps)}건"
        )

    # 2) recipes 키 존재 여부·필수 필드·자료형·PK 중복 검증
    recipe_codes: set[int] = set()
    for idx, row in enumerate(recipes):
        if not isinstance(row, dict):
            raise ValueError(f"recipe.json[{idx}] 항목이 객체가 아닙니다.")
        _validate_exact_keys(row, EXPECTED_RECIPE_KEYS, f"recipe.json[{idx}]")
        code = row["recipe_code"]
        if not _is_positive_int(code):
            raise ValueError(f"유효하지 않은 recipe_code (idx={idx}): {code!r}")
        if code in recipe_codes:
            raise ValueError(f"중복된 recipe_code 발견: {code}")
        for req_str in ("name", "cuisine", "dish_category", "difficulty"):
            if not _is_non_empty_str(row[req_str]):
                raise ValueError(f"recipes 필수 문자열 누락/형식 오류: recipe_code={code}, field={req_str}")
        if not _is_positive_int(row["cook_time_min"]):
            raise ValueError(
                f"recipes.cook_time_min 자료형/범위 오류: recipe_code={code}, value={row['cook_time_min']!r}"
            )
        servings = row["servings"]
        if servings is not None and not _is_positive_int(servings):
            raise ValueError(
                f"recipes.servings 자료형/범위 오류: recipe_code={code}, value={servings!r}"
            )
        if not _is_optional_str(row["summary"]):
            raise ValueError(f"recipes.summary 자료형 오류: recipe_code={code}")
        if not _is_optional_str(row["image_file"]):
            raise ValueError(f"recipes.image_file 자료형 오류: recipe_code={code}")
        recipe_codes.add(code)

    # 3) recipe_ingredients 키 존재 여부·필수 필드·자료형·복합 PK·외래키 검증
    ing_pks: set[tuple[int, int]] = set()
    for idx, row in enumerate(ingredients):
        if not isinstance(row, dict):
            raise ValueError(f"recipe_ingredient.json[{idx}] 항목이 객체가 아닙니다.")
        _validate_exact_keys(row, EXPECTED_INGREDIENT_KEYS, f"recipe_ingredient.json[{idx}]")
        code = row["recipe_code"]
        seq = row["seq"]
        if not _is_positive_int(code) or code not in recipe_codes:
            raise ValueError(f"recipes에 존재하지 않는 재료 참조 (idx={idx}): recipe_code={code!r}")
        if not _is_positive_int(seq):
            raise ValueError(f"유효하지 않은 seq: recipe_code={code}, seq={seq!r}")
        pk = (code, seq)
        if pk in ing_pks:
            raise ValueError(f"중복된 재료 PK: {pk}")
        if not _is_non_empty_str(row["name"]):
            raise ValueError(f"recipe_ingredients.name 누락/형식 오류: pk={pk}")
        if not _is_optional_str(row["amount"]):
            raise ValueError(
                f"recipe_ingredients.amount 자료형 오류(TEXT/NULL만 허용): pk={pk}, value={row['amount']!r}"
            )
        if not _is_non_empty_str(row["ingredient_type"]):
            raise ValueError(f"recipe_ingredients.ingredient_type 누락/형식 오류: pk={pk}")
        ing_pks.add(pk)

    # 4) recipe_steps 키 존재 여부·필수 필드·자료형·복합 PK·외래키 검증
    step_pks: set[tuple[int, int]] = set()
    for idx, row in enumerate(steps):
        if not isinstance(row, dict):
            raise ValueError(f"recipe_step.json[{idx}] 항목이 객체가 아닙니다.")
        _validate_exact_keys(row, EXPECTED_STEP_KEYS, f"recipe_step.json[{idx}]")
        code = row["recipe_code"]
        step_no = row["step_no"]
        if not _is_positive_int(code) or code not in recipe_codes:
            raise ValueError(f"recipes에 존재하지 않는 조리단계 참조 (idx={idx}): recipe_code={code!r}")
        if not _is_positive_int(step_no):
            raise ValueError(f"유효하지 않은 step_no: recipe_code={code}, step_no={step_no!r}")
        pk = (code, step_no)
        if pk in step_pks:
            raise ValueError(f"중복된 조리단계 PK: {pk}")
        if not _is_non_empty_str(row["description"]):
            raise ValueError(f"recipe_steps.description 누락/형식 오류: pk={pk}")
        if not _is_optional_str(row["tip"]):
            raise ValueError(f"recipe_steps.tip 자료형 오류: pk={pk}")
        step_pks.add(pk)


def chunked(rows: list[dict[str, Any]], size: int) -> list[list[dict[str, Any]]]:
    return [rows[idx : idx + size] for idx in range(0, len(rows), size)]


def upsert_batches(
    client: httpx.Client,
    rest_base: str,
    table: str,
    on_conflict: str,
    rows: list[dict[str, Any]],
    batch_size: int,
) -> None:
    """Supabase PostgREST API로 배치 단위 멱등 UPSERT를 수행한다."""
    batches = chunked(rows, batch_size)
    url = f"{rest_base}/{table}"
    for idx, batch in enumerate(batches, start=1):
        res = client.post(
            url,
            params={"on_conflict": on_conflict},
            headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
            json=batch,
        )
        if res.status_code not in (200, 201, 204):
            # 비밀 키가 노출되지 않도록 상태 코드와 본문 일부만 간결히 보고
            raise RuntimeError(
                f"{table} 배치 {idx}/{len(batches)} 적재 실패 "
                f"(HTTP {res.status_code}): {res.text[:200]}"
            )
        print(f"  - {table}: 배치 {idx}/{len(batches)} 완료 ({len(batch)}건)")


def fetch_exact_count(client: httpx.Client, rest_base: str, table: str) -> int:
    """Supabase 테이블의 정확한 전체 행 수를 조회한다 (1,000행 제한과 무관하게 exact count 반환)."""
    res = client.get(
        f"{rest_base}/{table}",
        params={"select": "*", "limit": "1"},
        headers={"Prefer": "count=exact"},
    )
    if res.status_code not in (200, 206):
        raise RuntimeError(f"{table} 건수 검증 요청 실패 (HTTP {res.status_code})")
    content_range = res.headers.get("content-range", "")
    if "/" not in content_range:
        raise RuntimeError(f"{table} 건수 헤더를 해석할 수 없습니다: {content_range!r}")
    return int(content_range.split("/")[-1])


def run(dry_run: bool) -> None:
    recipes_raw = load_json_array(DATA_DIR / "recipe.json")
    ingredients_raw = load_json_array(DATA_DIR / "recipe_ingredient.json")
    steps_raw = load_json_array(DATA_DIR / "recipe_step.json")
    validate_local_datasets(recipes_raw, ingredients_raw, steps_raw)

    # 원본 필드만 정확히 매핑 (NULL과 원본 문자열 그대로 보존)
    recipes_rows = [
        {
            "recipe_code": r["recipe_code"],
            "name": r["name"],
            "summary": r.get("summary"),
            "cuisine": r["cuisine"],
            "dish_category": r["dish_category"],
            "cook_time_min": r["cook_time_min"],
            "servings": r.get("servings"),
            "difficulty": r["difficulty"],
            "image_file": r.get("image_file"),
        }
        for r in recipes_raw
    ]
    ingredient_rows = [
        {
            "recipe_code": i["recipe_code"],
            "seq": i["seq"],
            "name": i["name"],
            "amount": i.get("amount"),
            "ingredient_type": i["ingredient_type"],
        }
        for i in ingredients_raw
    ]
    step_rows = [
        {
            "recipe_code": s["recipe_code"],
            "step_no": s["step_no"],
            "description": s["description"],
            "tip": s.get("tip"),
        }
        for s in steps_raw
    ]

    recipes_md5 = compute_canonical_jsonb_md5(
        [
            [
                r["recipe_code"],
                r["name"],
                r["summary"],
                r["cuisine"],
                r["dish_category"],
                r["cook_time_min"],
                r["servings"],
                r["difficulty"],
                r["image_file"],
            ]
            for r in sorted(recipes_rows, key=lambda x: x["recipe_code"])
        ]
    )
    ings_md5 = compute_canonical_jsonb_md5(
        [
            [i["recipe_code"], i["seq"], i["name"], i["amount"], i["ingredient_type"]]
            for i in sorted(ingredient_rows, key=lambda x: (x["recipe_code"], x["seq"]))
        ]
    )
    steps_md5 = compute_canonical_jsonb_md5(
        [
            [s["recipe_code"], s["step_no"], s["description"], s["tip"]]
            for s in sorted(step_rows, key=lambda x: (x["recipe_code"], x["step_no"]))
        ]
    )

    print(
        f"[로컬 무결성 검증 통과] recipes={len(recipes_rows)}건 "
        f"({len(chunked(recipes_rows, RECIPES_BATCH_SIZE))}배치), "
        f"recipe_ingredients={len(ingredient_rows)}건 "
        f"({len(chunked(ingredient_rows, INGREDIENTS_BATCH_SIZE))}배치), "
        f"recipe_steps={len(step_rows)}건 "
        f"({len(chunked(step_rows, STEPS_BATCH_SIZE))}배치)"
    )
    print(
        f"[JSONB 기준 MD5] recipes={recipes_md5}, "
        f"recipe_ingredients={ings_md5}, recipe_steps={steps_md5}"
    )

    if dry_run:
        print("[드라이런 완료] 실제 Supabase 전송 없이 로컬 검증만 수행했습니다.")
        return

    load_dotenv(BASE_DIR / ".env")
    supabase_url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
    service_role_key = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip()

    if (
        not supabase_url
        or not service_role_key
        or "YOUR_PROJECT_ID" in supabase_url
        or service_role_key.startswith("CHANGE_ME")
    ):
        raise RuntimeError(
            ".env 파일에 실제 SUPABASE_URL과 SUPABASE_SERVICE_ROLE_KEY를 설정한 뒤 다시 실행해 주세요."
        )

    rest_base = f"{supabase_url}/rest/v1"
    headers = {
        "apikey": service_role_key,
        "Authorization": f"Bearer {service_role_key}",
        "Content-Type": "application/json",
    }

    with httpx.Client(headers=headers, timeout=30.0) as client:
        print("[1/3] recipes 배치 적재 시작...")
        upsert_batches(client, rest_base, "recipes", "recipe_code", recipes_rows, RECIPES_BATCH_SIZE)

        print("[2/3] recipe_ingredients 배치 적재 시작...")
        upsert_batches(
            client,
            rest_base,
            "recipe_ingredients",
            "recipe_code,seq",
            ingredient_rows,
            INGREDIENTS_BATCH_SIZE,
        )

        print("[3/3] recipe_steps 배치 적재 시작...")
        upsert_batches(
            client,
            rest_base,
            "recipe_steps",
            "recipe_code,step_no",
            step_rows,
            STEPS_BATCH_SIZE,
        )

        print("[검증] Supabase 테이블 실제 건수 확인 중...")
        cnt_recipes = fetch_exact_count(client, rest_base, "recipes")
        cnt_ings = fetch_exact_count(client, rest_base, "recipe_ingredients")
        cnt_steps = fetch_exact_count(client, rest_base, "recipe_steps")

    print(
        f"[이전 완료] recipes={cnt_recipes}/{len(recipes_rows)}, "
        f"recipe_ingredients={cnt_ings}/{len(ingredient_rows)}, "
        f"recipe_steps={cnt_steps}/{len(step_rows)}"
    )
    if (cnt_recipes, cnt_ings, cnt_steps) != (
        len(recipes_rows),
        len(ingredient_rows),
        len(step_rows),
    ):
        raise RuntimeError("적재 후 Supabase 테이블 건수가 로컬 원본 건수와 일치하지 않습니다!")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="지니쿡 공식 JSON → Supabase 배치 이전")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="실제 DB에 전송하지 않고 로컬 JSON 무결성 및 배치 구성만 검증합니다.",
    )
    args = parser.parse_args()
    try:
        run(dry_run=args.dry_run)
    except Exception as exc:
        print(f"[오류] {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
