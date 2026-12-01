(function () {
  const config = window.JINICOOK_SUPABASE_CONFIG;

  if (!window.supabase || !config || !config.url || !config.anonKey) {
    console.error("지니쿡 Supabase 설정을 확인해 주세요.");
    return;
  }

  window.jiniCookSupabase = window.supabase.createClient(
    config.url,
    config.anonKey
  );

  console.log("지니쿡 Supabase 클라이언트 초기화 완료");
})();
