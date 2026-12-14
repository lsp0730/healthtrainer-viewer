// 공개해도 되는 값만 둔다: 프로젝트 URL + anon(공개) 키.
// 데이터 접근은 Supabase RLS가 막고, 읽기 전용 viewer 계정으로 로그인해야만 보인다.
window.HT_CONFIG = {
  supabaseUrl: 'https://exntklfczxflchoqjcka.supabase.co',
  supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImV4bnRrbGZjenhmbGNob3FqY2thIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcyNDI1NDQsImV4cCI6MjExMjgxODU0NH0.TsjhoAAfE0I0_hwsl8ZMI_1VC8oyzrAHMxVoLBvLVWU',
};
