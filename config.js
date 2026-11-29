// Supabase connection for sync and sign-in.
// Fill these from Supabase -> Project Settings -> API (Project URL and the "anon public" key).
// The anon key is designed to be public: your data is protected by the rules in supabase/setup.sql,
// which only let signed-in members of a household read or change that household's data.
// Leave both empty to use the app on one phone only, without an account.
window.LEDGER_CONFIG = {
  supabaseUrl: "",
  supabaseAnonKey: ""
};
